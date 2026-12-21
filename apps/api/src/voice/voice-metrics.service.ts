import { Injectable, Logger, OnModuleInit } from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { Repository } from 'typeorm';
import { VoiceAgentEvent, VoiceQueueEntry } from '../entities/index.js';
import type { QueueOutcome } from '../entities/voice-metrics.entity.js';
import { AcdStore } from './acd.store.js';
import { AriClient } from './ari.client.js';

/** Estatística de RTP que o Asterisk devolve (tempos em segundos; perdas e pacotes acumulados). */
interface RtpStats {
  rtt?: number; rxjitter?: number; txjitter?: number;
  rxploss?: number; rxcount?: number; txploss?: number; txcount?: number;
}
export interface Quality { rtt: number; jitter: number; loss: number; mos: number }

/**
 * Nota de qualidade estimada (MOS de 1 a 4,5) pelo modelo E simplificado (ITU-T G.107): atraso e variação
 * atrapalham a conversa, perda de pacotes atrapalha o som. 4 ou mais é bom; abaixo de 3,5 o cliente reclama.
 */
export function mosFrom(rttMs: number, jitterMs: number, lossPct: number): number {
  const latency = rttMs / 2 + 2 * jitterMs + 10;
  const delay = latency < 160 ? latency / 40 : (latency - 120) / 10;
  const r = Math.max(0, Math.min(100, 93.2 - delay - 2.5 * lossPct));
  const mos = 1 + 0.035 * r + r * (r - 60) * (100 - r) * 0.000007;
  return Math.round(Math.max(1, Math.min(4.5, mos)) * 100) / 100;
}

export function quality(s: RtpStats): Quality | null {
  if (!s || !(s.rxcount || s.txcount)) return null;
  const pct = (lost = 0, got = 0) => (lost > 0 ? (lost / (lost + got)) * 100 : 0);
  const round = (n: number) => Math.round(n * 100) / 100;
  const rtt = round(Math.max(0, s.rtt ?? 0) * 1000);
  const jitter = round(Math.max(0, s.rxjitter ?? 0, s.txjitter ?? 0) * 1000);
  const loss = round(Math.min(100, Math.max(pct(s.rxploss, s.rxcount), pct(s.txploss, s.txcount))));
  return { rtt, jitter, loss, mos: mosFrom(rtt, jitter, loss) };
}

/** Registra o que os relatórios precisam: passagens pelas filas, estados dos atendentes e qualidade do áudio. */
@Injectable()
export class VoiceMetricsService implements OnModuleInit {
  private readonly logger = new Logger(VoiceMetricsService.name);

  constructor(
    private readonly store: AcdStore,
    private readonly ari: AriClient,
    @InjectRepository(VoiceQueueEntry) private readonly entries: Repository<VoiceQueueEntry>,
    @InjectRepository(VoiceAgentEvent) private readonly events: Repository<VoiceAgentEvent>,
  ) {}

  onModuleInit() {
    this.store.onAgentStatus = (tenantId, userId, status, reason) => {
      void this.events.insert({ tenantId, userId, status, reason: reason.slice(0, 60), at: new Date() })
        .catch((err) => this.logger.warn(`Estado do atendente não registrado: ${(err as Error).message}`));
    };
  }

  /** A chamada entrou numa fila (fecha a passagem anterior, se ficou aberta). */
  async enterQueue(tenantId: string, callId: string, queueId: string) {
    await this.leaveQueue(callId, 'transfer');
    await this.entries.insert({ tenantId, callId, queueId, enteredAt: new Date() });
  }

  async leaveQueue(callId: string, outcome: QueueOutcome, agentUserId?: string) {
    await this.entries.query(
      `UPDATE voice_queue_entries SET "leftAt" = $2, outcome = $3, "agentUserId" = $4,
        "waitSeconds" = GREATEST(0, round(extract(epoch FROM $2::timestamptz - "enteredAt")))::int
       WHERE "callId" = $1 AND "leftAt" IS NULL`,
      [callId, new Date(), outcome, agentUserId || null],
    );
  }

  /** Atendidas, abandonadas e dentro da meta de cada fila desde a meia-noite (no fuso da empresa). */
  async todayByQueue(tenantId: string, tz: string, defaultSla: number) {
    const rows: { queueId: string; answered: number; abandoned: number; inSla: number; late: number }[] = await this.entries.query(
      `SELECT e."queueId" AS "queueId",
         count(*) FILTER (WHERE e.outcome = 'answered')::int AS answered,
         count(*) FILTER (WHERE e.outcome = 'abandoned')::int AS abandoned,
         count(*) FILTER (WHERE e.outcome = 'answered' AND e."waitSeconds" <= coalesce(q."slaSeconds", $2::int))::int AS "inSla",
         count(*) FILTER (WHERE e.outcome = 'abandoned' AND e."waitSeconds" > 5)::int AS late
       FROM voice_queue_entries e LEFT JOIN voice_queues q ON q.id = e."queueId"
       WHERE e."tenantId" = $1 AND e."enteredAt" >= (date_trunc('day', now() AT TIME ZONE $3) AT TIME ZONE $3)
       GROUP BY 1`,
      [tenantId, defaultSla, tz],
    );
    return new Map(rows.map((r) => {
      const base = r.answered + r.late;
      return [r.queueId, { answered: r.answered, abandoned: r.abandoned, serviceLevel: base ? Math.round((r.inSla / base) * 100) : null }];
    }));
  }

  /** Amostra da qualidade no trecho com a operadora; null se o Asterisk não tiver dados. */
  async sample(node: number, channel: string): Promise<Quality | null> {
    try {
      return quality(await this.ari.request<RtpStats>(node, 'GET', `/channels/${channel}/rtp_statistics`));
    } catch {
      return null;
    }
  }
}
