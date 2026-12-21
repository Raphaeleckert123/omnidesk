import { Injectable } from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { Repository } from 'typeorm';
import { Channel, User, VoiceCall, VoiceQueue } from '../entities/index.js';

type Raw = Record<string, string | number | null>;

export interface Period {
  tenantId: string;
  from: string;
  to: string;
  tz: string;
  /** Meta de atendimento do canal, em segundos (usada nas filas sem meta própria). */
  slaSeconds: number;
}

/** Faixas de espera (segundos) dos relatórios de abandono e atendimento. */
export const WAIT_BANDS = [0, 5, 10, 20, 30, 60, 120, 300];
/** Códigos Q.850 em que a rede entregou a chamada (conectou, ocupado, não atendeu, recusou). */
const NETWORK_OK = [16, 17, 18, 19, 21];

const num = (v: unknown) => Number(v ?? 0);
const pct = (part: number, total: number) => (total ? Math.round((part / total) * 100) : null);

/**
 * Indicadores de call center do período: filas, faixas de espera, tempo dos atendentes, qualidade, troncos,
 * reincidência e mapa de calor. Tudo agregado no banco (um ano de chamadas não cabe em memória).
 */
@Injectable()
export class VoiceAnalyticsService {
  constructor(
    @InjectRepository(Channel) private readonly channels: Repository<Channel>,
    @InjectRepository(User) private readonly users: Repository<User>,
    @InjectRepository(VoiceCall) private readonly calls: Repository<VoiceCall>,
    @InjectRepository(VoiceQueue) private readonly queues: Repository<VoiceQueue>,
  ) {}

  private range(column: string) {
    return `${column} >= ($2::date::timestamp AT TIME ZONE $4) AND ${column} < (($3::date + 1)::timestamp AT TIME ZONE $4)`;
  }

  private sql(p: Period, sql: string, extra: unknown[] = []): Promise<Raw[]> {
    return this.calls.query(sql, [p.tenantId, p.from, p.to, p.tz, ...extra]);
  }

  async build(p: Period) {
    const [queues, bands, agents, heatmap, repeat, quality, trunks, causes, areas, ratings, users] = await Promise.all([
      this.byQueue(p), this.waitBands(p), this.agentTime(p), this.heatmap(p), this.repeat(p),
      this.quality(p), this.trunks(p), this.causes(p), this.areas(p), this.ratings(p),
      this.users.find({ where: { tenantId: p.tenantId }, select: { id: true, name: true } }),
    ]);
    const names = new Map(users.map((u) => [u.id, u.name]));
    const name = (id: unknown) => names.get(String(id)) ?? 'Usuário removido';
    return {
      byQueue: queues,
      waitBands: bands,
      agentTime: agents.byAgent.map((a) => ({ ...a, name: name(a.userId) })).sort((a, b) => a.name.localeCompare(b.name)),
      pauses: agents.pauses,
      heatmap, repeat, quality, trunks, causes, areas,
      rating: { ...ratings.total, byAgent: ratings.byAgent.map((r) => ({ userId: String(r.userId), name: name(r.userId), count: num(r.count), average: Number(r.average) })) },
    };
  }

  private async byQueue(p: Period) {
    const [rows, defs] = await Promise.all([
      this.sql(p, `
        SELECT e."queueId" AS "queueId",
          count(*)::int AS entries,
          count(*) FILTER (WHERE e.outcome = 'answered')::int AS answered,
          count(*) FILTER (WHERE e.outcome = 'abandoned')::int AS abandoned,
          count(*) FILTER (WHERE e.outcome = 'timeout')::int AS timeout,
          count(*) FILTER (WHERE e.outcome = 'full')::int AS full,
          count(*) FILTER (WHERE e.outcome = 'empty')::int AS empty,
          count(*) FILTER (WHERE e.outcome = 'closed')::int AS closed,
          count(*) FILTER (WHERE e.outcome = 'callback')::int AS callback,
          count(*) FILTER (WHERE e.outcome = 'transfer')::int AS transfer,
          count(*) FILTER (WHERE e.outcome = 'answered' AND e."waitSeconds" <= coalesce(q."slaSeconds", $5::int))::int AS "inSla",
          count(*) FILTER (WHERE e.outcome = 'abandoned' AND e."waitSeconds" > 5)::int AS "lateAbandoned",
          coalesce(round(avg(e."waitSeconds") FILTER (WHERE e.outcome = 'answered')), 0)::int AS "averageWaitSeconds",
          coalesce(round(avg(e."waitSeconds") FILTER (WHERE e.outcome = 'abandoned')), 0)::int AS "averageAbandonSeconds",
          coalesce(max(e."waitSeconds"), 0)::int AS "longestWaitSeconds"
        FROM voice_queue_entries e LEFT JOIN voice_queues q ON q.id = e."queueId"
        WHERE e."tenantId" = $1 AND ${this.range('e."enteredAt"')}
        GROUP BY 1`, [p.slaSeconds]),
      this.queues.find({ where: { tenantId: p.tenantId }, select: { id: true, name: true, slaSeconds: true, slaTarget: true } }),
    ]);
    const byId = new Map(defs.map((q) => [q.id, q]));
    return rows.map((r) => {
      const q = byId.get(String(r.queueId));
      const level = pct(num(r.inSla), num(r.answered) + num(r.lateAbandoned));
      const target = q?.slaTarget ?? 80;
      return {
        ...r,
        name: q?.name ?? 'Fila removida',
        slaSeconds: q?.slaSeconds ?? p.slaSeconds,
        slaTarget: target,
        serviceLevel: level,
        metTarget: level == null ? null : level >= target,
        abandonRate: pct(num(r.abandoned), num(r.entries)),
      };
    }).sort((a, b) => a.name.localeCompare(b.name));
  }

  private async waitBands(p: Period) {
    const rows = await this.sql(p, `
      SELECT width_bucket("waitSeconds", $5::int[]) AS band,
        count(*) FILTER (WHERE outcome = 'answered')::int AS answered,
        count(*) FILTER (WHERE outcome = 'abandoned')::int AS abandoned
      FROM voice_queue_entries
      WHERE "tenantId" = $1 AND ${this.range('"enteredAt"')} AND outcome IN ('answered', 'abandoned')
      GROUP BY 1`, [WAIT_BANDS]);
    const byBand = new Map(rows.map((r) => [num(r.band), r]));
    return WAIT_BANDS.map((from, i) => ({
      from, to: WAIT_BANDS[i + 1] ?? null,
      answered: num(byBand.get(i + 1)?.answered), abandoned: num(byBand.get(i + 1)?.abandoned),
    }));
  }

  /**
   * Tempo de cada atendente em cada estado. Cada mudança vale até a próxima; um estado "esquecido" (queda do
   * servidor, navegador fechado) conta no máximo 12 horas.
   */
  private async agentTime(p: Period) {
    const rows = await this.sql(p, `
      WITH bounds AS (
        SELECT ($2::date::timestamp AT TIME ZONE $4) AS a, LEAST((($3::date + 1)::timestamp AT TIME ZONE $4), now()) AS b
      ), ev AS (
        SELECT "userId", status, reason, at, lag(status) OVER w AS previous,
          LEAST(coalesce(lead(at) OVER w, now()), at + interval '12 hours') AS until
        FROM voice_agent_events, bounds
        WHERE "tenantId" = $1 AND at >= bounds.a - interval '12 hours' AND at < bounds.b
        WINDOW w AS (PARTITION BY "userId" ORDER BY at)
      )
      SELECT "userId" AS "userId", status, CASE WHEN status = 'paused' THEN reason ELSE '' END AS reason,
        coalesce(sum(GREATEST(0, extract(epoch FROM LEAST(until, bounds.b) - GREATEST(at, bounds.a)))), 0)::float AS seconds,
        count(*) FILTER (WHERE at >= bounds.a AND status IS DISTINCT FROM previous)::int AS times
      FROM ev, bounds
      WHERE status <> 'offline'
      GROUP BY 1, 2, 3`);
    const agents = new Map<string, { available: number; ringing: number; oncall: number; wrapup: number; paused: number; pauses: number; missed: number; wrapups: number }>();
    const pauses = new Map<string, { seconds: number; times: number }>();
    for (const r of rows) {
      const id = String(r.userId);
      const a = agents.get(id) ?? { available: 0, ringing: 0, oncall: 0, wrapup: 0, paused: 0, pauses: 0, missed: 0, wrapups: 0 };
      const status = String(r.status) as 'available' | 'ringing' | 'oncall' | 'wrapup' | 'paused';
      const seconds = num(r.seconds);
      if (status in a) a[status] += seconds;
      if (status === 'wrapup') a.wrapups += num(r.times);
      if (status === 'paused') {
        // Pausa automática por não atender/recusar conta como ligação perdida do atendente.
        const reason = String(r.reason || 'Pausa').replace(/^Pausado por .*/, 'Pausado pela supervisão');
        if (reason === 'Não atendeu' || reason === 'Recusou chamada') a.missed += num(r.times);
        a.pauses += num(r.times);
        const total = pauses.get(reason) ?? { seconds: 0, times: 0 };
        total.seconds += seconds;
        total.times += num(r.times);
        pauses.set(reason, total);
      }
      agents.set(id, a);
    }
    const byAgent = [...agents].map(([userId, a]) => {
      const busy = a.oncall + a.wrapup;
      const logged = busy + a.available + a.ringing + a.paused;
      return {
        userId,
        loggedSeconds: Math.round(logged), availableSeconds: Math.round(a.available), ringingSeconds: Math.round(a.ringing),
        oncallSeconds: Math.round(a.oncall), wrapupSeconds: Math.round(a.wrapup), pausedSeconds: Math.round(a.paused),
        pauses: a.pauses, missed: a.missed, wrapups: a.wrapups,
        /** Ocupação: do tempo disponível para atender, quanto passou atendendo (ligação + pós-atendimento). */
        occupancy: pct(busy, busy + a.available + a.ringing),
        /** Utilização: do tempo conectado, quanto passou atendendo. */
        utilization: pct(busy, logged),
      };
    });
    return {
      byAgent,
      pauses: [...pauses].map(([reason, v]) => ({ reason, seconds: Math.round(v.seconds), times: v.times })).sort((a, b) => b.seconds - a.seconds),
    };
  }

  private async heatmap(p: Period) {
    const rows = await this.sql(p, `
      SELECT extract(dow FROM "startedAt" AT TIME ZONE $4)::int AS day, extract(hour FROM "startedAt" AT TIME ZONE $4)::int AS hour, count(*)::int AS calls
      FROM voice_calls WHERE "tenantId" = $1 AND direction = 'in' AND ${this.range('"startedAt"')}
      GROUP BY 1, 2`);
    return rows.map((r) => ({ day: num(r.day), hour: num(r.hour), calls: num(r.calls) }));
  }

  /** Quantas ligaram de novo: indica problema não resolvido no primeiro contato. */
  private async repeat(p: Period) {
    const [r] = await this.sql(p, `
      WITH c AS (
        SELECT "startedAt", "answeredAt", "fromNumber",
          lag("startedAt") OVER w AS previous, lead("startedAt") OVER w AS next
        FROM voice_calls
        WHERE "tenantId" = $1 AND direction = 'in' AND length("fromNumber") >= 8
          AND "startedAt" >= ($2::date::timestamp AT TIME ZONE $4) - interval '7 days'
          AND "startedAt" < (($3::date + 8)::timestamp AT TIME ZONE $4)
        WINDOW w AS (PARTITION BY "fromNumber" ORDER BY "startedAt")
      )
      SELECT count(*)::int AS calls,
        count(*) FILTER (WHERE previous > "startedAt" - interval '24 hours')::int AS "within24h",
        count(*) FILTER (WHERE previous > "startedAt" - interval '7 days')::int AS "within7d",
        count(*) FILTER (WHERE "answeredAt" IS NOT NULL)::int AS answered,
        count(*) FILTER (WHERE "answeredAt" IS NOT NULL AND (next IS NULL OR next > "startedAt" + interval '24 hours'))::int AS resolved
      FROM c WHERE ${this.range('"startedAt"')}`);
    return {
      calls: num(r?.calls), within24h: num(r?.within24h), within7d: num(r?.within7d),
      /** Atendidas sem nova ligação do mesmo número nas 24 h seguintes. */
      firstCallResolution: pct(num(r?.resolved), num(r?.answered)),
    };
  }

  private async quality(p: Period) {
    const [r] = await this.sql(p, `
      SELECT count(mos)::int AS measured, count(*) FILTER (WHERE mos < 3.5)::int AS poor,
        round(avg(mos)::numeric, 2)::float AS mos, round(avg(rtt)::numeric, 0)::float AS rtt,
        round(avg(jitter)::numeric, 1)::float AS jitter, round(avg(loss)::numeric, 2)::float AS loss
      FROM voice_calls WHERE "tenantId" = $1 AND ${this.range('"startedAt"')}`);
    return {
      measured: num(r?.measured), poor: num(r?.poor), mos: r?.mos == null ? null : num(r.mos),
      rttMs: r?.rtt == null ? null : num(r.rtt), jitterMs: r?.jitter == null ? null : num(r.jitter), lossPct: r?.loss == null ? null : num(r.loss),
    };
  }

  /** Por linha (tronco): volume, aproveitamento das chamadas feitas (ASR/NER), pico de chamadas e qualidade. */
  private async trunks(p: Period) {
    const [rows, peaks, channels] = await Promise.all([
      this.sql(p, `
        SELECT "channelId" AS "channelId",
          count(*) FILTER (WHERE direction = 'in')::int AS received,
          count(*) FILTER (WHERE direction = 'out')::int AS attempts,
          count(*) FILTER (WHERE direction = 'out' AND "answeredAt" IS NOT NULL)::int AS connected,
          count(*) FILTER (WHERE direction = 'out' AND ("answeredAt" IS NOT NULL OR "causeCode" = ANY($5::int[])))::int AS delivered,
          count(*) FILTER (WHERE direction = 'out' AND ("answeredAt" IS NOT NULL OR "causeCode" IS NOT NULL))::int AS "withResult",
          round(avg(mos)::numeric, 2)::float AS mos, round(avg(loss)::numeric, 2)::float AS loss
        FROM voice_calls WHERE "tenantId" = $1 AND ${this.range('"startedAt"')}
        GROUP BY 1`, [NETWORK_OK]),
      // Pico de chamadas ao mesmo tempo e de chamadas novas no mesmo segundo (CAPS).
      this.sql(p, `
        WITH c AS (
          SELECT "channelId", "startedAt" AS a, GREATEST("endedAt", "startedAt" + interval '1 second') AS b
          FROM voice_calls WHERE "tenantId" = $1 AND ${this.range('"startedAt"')}
        ), steps AS (
          SELECT "channelId", a AS at, 1 AS step FROM c UNION ALL SELECT "channelId", b, -1 FROM c
        ), running AS (
          SELECT "channelId", sum(step) OVER (PARTITION BY "channelId" ORDER BY at, step ROWS UNBOUNDED PRECEDING) AS n FROM steps
        ), per_second AS (
          SELECT "channelId", count(*) AS n FROM c GROUP BY "channelId", date_trunc('second', a)
        )
        SELECT r."channelId" AS "channelId", max(r.n)::int AS concurrent,
          (SELECT max(s.n)::int FROM per_second s WHERE s."channelId" = r."channelId") AS "perSecond"
        FROM running r GROUP BY r."channelId"`),
      this.channels.find({ where: { tenantId: p.tenantId }, select: { id: true, name: true } }),
    ]);
    const names = new Map(channels.map((c) => [c.id, c.name]));
    const peak = new Map(peaks.map((r) => [String(r.channelId), r]));
    return rows.map((r) => ({
      channelId: String(r.channelId), name: names.get(String(r.channelId)) ?? 'Canal removido',
      received: num(r.received), attempts: num(r.attempts), connected: num(r.connected),
      // NER só conta o que a operadora respondeu (desistência do atendente não é falha da rede).
      asr: pct(num(r.connected), num(r.attempts)), ner: pct(num(r.delivered), num(r.withResult)),
      peakConcurrent: num(peak.get(String(r.channelId))?.concurrent), peakPerSecond: num(peak.get(String(r.channelId))?.perSecond),
      mos: r.mos == null ? null : num(r.mos), lossPct: r.loss == null ? null : num(r.loss),
    }));
  }

  private async causes(p: Period) {
    const rows = await this.sql(p, `
      SELECT CASE
          WHEN "hangupCause" IN ('StasisEnd', 'ChannelDestroyed', 'Normal Clearing') THEN 'cliente desligou'
          WHEN "hangupCause" LIKE 'desligada por %' THEN 'desligada por atendente/supervisão'
          WHEN "hangupCause" LIKE 'atendente desligou%' THEN 'atendente desligou'
          ELSE coalesce(nullif("hangupCause", ''), 'não informado') END AS cause, count(*)::int AS calls
      FROM voice_calls WHERE "tenantId" = $1 AND "endedAt" IS NOT NULL AND ${this.range('"startedAt"')}
      GROUP BY 1 ORDER BY 2 DESC LIMIT 15`);
    return rows.map((r) => ({ cause: String(r.cause), calls: num(r.calls) }));
  }

  /** Origem/destino por DDD (a operadora não dá para saber pelo número, por causa da portabilidade). */
  private async areas(p: Period) {
    const rows = await this.sql(p, `
      WITH n AS (
        SELECT direction, "answeredAt", regexp_replace(CASE WHEN direction = 'in' THEN "fromNumber" ELSE "toNumber" END, '\\D', '', 'g') AS d
        FROM voice_calls WHERE "tenantId" = $1 AND ${this.range('"startedAt"')}
      )
      SELECT CASE
          WHEN length(d) IN (12, 13) AND d LIKE '55%' THEN substr(d, 3, 2)
          WHEN length(d) IN (10, 11) AND left(d, 1) <> '0' THEN left(d, 2)
          ELSE 'outros' END AS area,
        count(*) FILTER (WHERE direction = 'in')::int AS received,
        count(*) FILTER (WHERE direction = 'out')::int AS outbound,
        count(*) FILTER (WHERE "answeredAt" IS NOT NULL)::int AS answered
      FROM n GROUP BY 1 ORDER BY count(*) DESC LIMIT 30`);
    return rows.map((r) => ({ area: String(r.area), received: num(r.received), outbound: num(r.outbound), answered: num(r.answered) }));
  }

  private async ratings(p: Period) {
    const where = `"tenantId" = $1 AND rating IS NOT NULL AND ${this.range('"startedAt"')}`;
    const [[total], scores, byAgent] = await Promise.all([
      this.sql(p, `SELECT count(*)::int AS count, round(avg(rating), 2)::float AS average,
        count(*) FILTER (WHERE rating >= 4)::int AS satisfied FROM voice_calls WHERE ${where}`),
      this.sql(p, `SELECT rating, count(*)::int AS calls FROM voice_calls WHERE ${where} GROUP BY 1`),
      this.sql(p, `SELECT "agentUserId" AS "userId", count(*)::int AS count, round(avg(rating), 2)::float AS average
        FROM voice_calls WHERE ${where} AND "agentUserId" IS NOT NULL GROUP BY 1 ORDER BY 3 DESC`),
    ]);
    const byScore = new Map(scores.map((r) => [num(r.rating), num(r.calls)]));
    return {
      total: {
        count: num(total?.count), average: total?.average == null ? null : num(total.average),
        satisfiedRate: pct(num(total?.satisfied), num(total?.count)),
        distribution: [1, 2, 3, 4, 5].map((score) => ({ score, calls: byScore.get(score) ?? 0 })),
      },
      byAgent,
    };
  }
}
