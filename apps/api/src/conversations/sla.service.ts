import { Injectable, Logger, type OnModuleDestroy, type OnModuleInit } from '@nestjs/common';
import { InjectDataSource } from '@nestjs/typeorm';
import { DataSource } from 'typeorm';
import { RealtimeService, rooms } from '../realtime/realtime.service.js';
import { announceConversationEvent } from './conversation-events.js';
import { protocolOf } from './conversation-view.js';

const TICK_MS = Math.max(200, Number(process.env.SLA_TICK_MS) || 60_000);

/** Vigia os atendimentos: cliente esperando resposta além do limite do setor e prazos de SLA estourados. Cada situação avisa uma vez. */
@Injectable()
export class SlaService implements OnModuleInit, OnModuleDestroy {
  private readonly logger = new Logger(SlaService.name);
  private timer?: NodeJS.Timeout;
  private busy = false;

  constructor(@InjectDataSource() private readonly ds: DataSource, private readonly realtime: RealtimeService) {}

  onModuleInit() {
    this.timer = setInterval(() => void this.tick(), TICK_MS);
  }

  onModuleDestroy() { clearInterval(this.timer); }

  async tick() {
    if (this.busy) return;
    this.busy = true;
    try {
      await this.stalled();
      await this.breached();
    } catch (err) {
      this.logger.error(`Vigia de atendimentos: ${(err as Error).message}`);
    } finally {
      this.busy = false;
    }
  }

  /** Cliente falou por último e o atendente não respondeu dentro do limite do setor. */
  private async stalled() {
    const rows = await this.ds.query(`
      UPDATE conversations c SET "stalledAlertedAt" = now()
      FROM departments d, contacts ct
      WHERE d.id = c."departmentId" AND ct.id = c."contactId"
        AND c.status = 'open' AND d."stalledMin" IS NOT NULL
        AND c."lastInboundAt" IS NOT NULL AND c."lastInboundAt" = c."lastMessageAt"
        AND c."lastInboundAt" < now() - d."stalledMin" * interval '1 minute'
        AND (c."stalledAlertedAt" IS NULL OR c."stalledAlertedAt" < c."lastInboundAt")
      RETURNING c.id, c."tenantId", c.number, c."createdAt", c."assignedUserId", ct.name AS "contactName", d."stalledMin" AS minutes`);
    for (const r of Array.isArray(rows[0]) ? rows[0] : rows) await this.alert('stalled', r);
  }

  /** Primeira resposta ou resolução além da meta do setor. */
  private async breached() {
    const rows = await this.ds.query(`
      UPDATE conversations c SET "slaAlertedAt" = now()
      FROM departments d, contacts ct
      WHERE d.id = c."departmentId" AND ct.id = c."contactId"
        AND c.status IN ('queued','open') AND c."slaAlertedAt" IS NULL
        AND ((d."slaFirstResponseMin" IS NOT NULL AND c."firstResponseAt" IS NULL AND c."createdAt" + d."slaFirstResponseMin" * interval '1 minute' < now())
          OR (d."slaResolutionMin" IS NOT NULL AND c."createdAt" + d."slaResolutionMin" * interval '1 minute' < now()))
      RETURNING c.id, c."tenantId", c.number, c."createdAt", c."assignedUserId", ct.name AS "contactName",
        (c."firstResponseAt" IS NULL AND d."slaFirstResponseMin" IS NOT NULL AND c."createdAt" + d."slaFirstResponseMin" * interval '1 minute' < now()) AS "firstResponse"`);
    for (const r of Array.isArray(rows[0]) ? rows[0] : rows) await this.alert('sla', r);
  }

  private async alert(kind: 'stalled' | 'sla', r: any) {
    const payload = { kind, conversationId: r.id, protocol: protocolOf({ number: r.number, createdAt: new Date(r.createdAt) }), contactName: r.contactName, minutes: r.minutes ?? null, firstResponse: r.firstResponse ?? null };
    const targets = [rooms.supervisors(r.tenantId), ...(r.assignedUserId ? [rooms.user(r.assignedUserId)] : [])];
    this.realtime.toAgents(targets, 'alert', payload);
    await this.ds.query(`INSERT INTO conversation_events ("tenantId", "conversationId", type, detail) VALUES ($1, $2, $3, $4)`,
      [r.tenantId, r.id, kind === 'sla' ? 'sla_breached' : 'stalled', JSON.stringify({ minutes: r.minutes ?? null, firstResponse: r.firstResponse ?? null })]);
    announceConversationEvent({ type: kind === 'sla' ? 'sla_breached' : 'stalled', tenantId: r.tenantId, conversationId: r.id, detail: { minutes: r.minutes ?? null, firstResponse: r.firstResponse ?? null } });
  }
}
