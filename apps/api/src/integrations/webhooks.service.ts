import { Injectable, Logger, type OnModuleDestroy, type OnModuleInit } from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { createHmac, randomBytes, randomUUID } from 'node:crypto';
import { In, Repository } from 'typeorm';
import { AuditService } from '../audit/audit.service.js';
import { RedisService } from '../common/redis.service.js';
import { hostsFromEnv, safeFetch } from '../common/safe-fetch.js';
import type { ConversationView } from '../conversations/conversation-view.js';
import type { MessageView } from '../conversations/messaging.service.js';
import { Webhook, WebhookDelivery } from '../entities/index.js';
import type { WebhookEvent } from '../entities/integration.entity.js';
import { publicConversation, publicMessage } from './public-view.js';

const TICK_MS = Math.max(200, Number(process.env.WEBHOOK_TICK_MS) || 2_000);
/** Espera antes de cada nova tentativa (ms). WEBHOOK_RETRY_MS="200,200" encurta nos testes. */
const RETRY_MS = (process.env.WEBHOOK_RETRY_MS ?? '').split(',').map(Number).filter((n) => n > 0).length
  ? (process.env.WEBHOOK_RETRY_MS ?? '').split(',').map(Number).filter((n) => n > 0)
  : [10_000, 60_000, 5 * 60_000, 30 * 60_000, 2 * 3_600_000];
const MAX_ATTEMPTS = RETRY_MS.length + 1;
/** Falhas seguidas que desligam o webhook. */
const DISABLE_AFTER = 50;
const STATE_TTL = 30 * 86_400;

export const newWebhookSecret = () => `whsec_${randomBytes(24).toString('base64url')}`;
/** Assinatura: HMAC-SHA256 de "<timestamp>.<corpo>" com o segredo do webhook. */
export const signWebhook = (secret: string, ts: number, body: string) => createHmac('sha256', secret).update(`${ts}.${body}`).digest('hex');

/** URL aceita: https, ou http só para hosts internos liberados (FLOW_HTTP_ALLOWED_HOSTS). */
export function webhookUrlError(raw: string): string | null {
  let u: URL;
  try { u = new URL(raw); } catch { return 'URL inválida'; }
  if (u.username || u.password) return 'Não coloque usuário e senha na URL';
  if (u.protocol === 'https:') return null;
  if (u.protocol === 'http:' && hostsFromEnv('FLOW_HTTP_ALLOWED_HOSTS').has(u.hostname.toLowerCase())) return null;
  return 'Use https:// (http só para hosts internos liberados em FLOW_HTTP_ALLOWED_HOSTS)';
}

/** Webhooks de saída: gera os eventos, guarda na fila e entrega com assinatura e novas tentativas. */
@Injectable()
export class WebhooksService implements OnModuleInit, OnModuleDestroy {
  private readonly logger = new Logger('Webhooks');
  private timer: NodeJS.Timeout | null = null;
  private cleanup: NodeJS.Timeout | null = null;
  private busy = false;
  private readonly hooksCache = new Map<string, { at: number; hooks: Webhook[] }>();

  constructor(
    private readonly audit: AuditService,
    private readonly redis: RedisService,
    @InjectRepository(Webhook) private readonly hooks: Repository<Webhook>,
    @InjectRepository(WebhookDelivery) private readonly deliveries: Repository<WebhookDelivery>,
  ) {}

  onModuleInit() {
    this.timer = setInterval(() => void this.tick(), TICK_MS);
    this.timer.unref();
    this.cleanup = setInterval(() => void this.purgeOld().catch(() => undefined), 3_600_000);
    this.cleanup.unref();
  }

  onModuleDestroy() {
    if (this.timer) clearInterval(this.timer);
    if (this.cleanup) clearInterval(this.cleanup);
  }

  invalidate(tenantId: string) {
    this.hooksCache.delete(tenantId);
  }

  private async activeHooks(tenantId: string): Promise<Webhook[]> {
    const hit = this.hooksCache.get(tenantId);
    if (hit && Date.now() - hit.at < 15_000) return hit.hooks;
    const hooks = await this.hooks.findBy({ tenantId, active: true });
    this.hooksCache.set(tenantId, { at: Date.now(), hooks });
    if (this.hooksCache.size > 5_000) this.hooksCache.clear();
    return hooks;
  }

  /** Coloca o evento na fila de cada webhook ativo que o assina. */
  async emit(tenantId: string, event: WebhookEvent, data: Record<string, unknown>, only?: Webhook) {
    const targets = only ? [only] : (await this.activeHooks(tenantId)).filter((h) => h.events.includes(event));
    if (!targets.length) return 0;
    const now = new Date();
    const rows = targets.map((h) => {
      const id = randomUUID();
      return this.deliveries.create({
        id, tenantId, webhookId: h.id, event, status: 'pending', attempts: 0, nextAttemptAt: now,
        payload: { id, event, createdAt: now.toISOString(), data },
      });
    });
    await this.deliveries.save(rows);
    setImmediate(() => void this.tick());
    return rows.length;
  }

  /** Chamado a cada atualização de atendimento: descobre o que mudou e gera os eventos. */
  async onConversation(v: ConversationView, tenantId: string) {
    if (!(await this.activeHooks(tenantId)).length) return;
    const key = `wh:st:${v.id}`;
    const now = [v.status, v.assignedUser?.id ?? '', v.department?.id ?? '', v.csat?.score ?? ''].join('|');
    const prev = await this.redis.client.getset(key, now);
    await this.redis.client.expire(key, STATE_TTL);
    if (prev === now) return;
    const [pStatus, pAgent, pDept, pScore] = prev ? prev.split('|') : [];
    const data = { conversation: publicConversation(v) };
    if (!prev) await this.emit(tenantId, 'conversation.created', data);
    if (v.status === 'queued' && (pStatus !== 'queued' || pDept !== (v.department?.id ?? ''))) await this.emit(tenantId, 'conversation.queued', data);
    if (v.assignedUser && v.status === 'open' && pAgent !== v.assignedUser.id) await this.emit(tenantId, 'conversation.assigned', data);
    if (v.status === 'closed' && pStatus !== 'closed') await this.emit(tenantId, 'conversation.closed', data);
    if (v.csat?.score != null && String(v.csat.score) !== (pScore ?? '')) await this.emit(tenantId, 'conversation.rated', data);
  }

  /** Mensagem nova (as notas internas não saem). */
  async onMessage(tenantId: string, m: { internal: boolean; senderType: string }, present: () => Promise<MessageView | undefined>) {
    if (m.internal || m.senderType === 'system') return;
    if (!(await this.activeHooks(tenantId)).length) return;
    const view = await present();
    if (view) await this.emit(tenantId, m.senderType === 'contact' ? 'message.received' : 'message.sent', { message: publicMessage(view) });
  }

  // ---------------- Entrega ----------------

  async tick() {
    if (this.busy) return;
    this.busy = true;
    try {
      for (let round = 0; round < 10; round++) {
        // Reserva um lote (várias instâncias da API não pegam a mesma entrega). Uma entrega "sending" vencida volta.
        const claimed: { id: string }[][] = await this.deliveries.query(
          `UPDATE webhook_deliveries SET status = 'sending', "nextAttemptAt" = now() + interval '2 minutes'
            WHERE id IN (SELECT id FROM webhook_deliveries WHERE status IN ('pending', 'sending') AND "nextAttemptAt" <= now()
                          ORDER BY "nextAttemptAt" LIMIT 20 FOR UPDATE SKIP LOCKED)
            RETURNING id`);
        const ids = (Array.isArray(claimed[0]) ? claimed[0] : claimed as unknown as { id: string }[]).map((r) => r.id);
        if (!ids.length) break;
        const rows = await this.deliveries.findBy({ id: In(ids) });
        await Promise.all(rows.map((d) => this.deliver(d).catch((err) => this.logger.error(`Entrega ${d.id}: ${(err as Error).message}`))));
      }
    } finally {
      this.busy = false;
    }
  }

  private async deliver(d: WebhookDelivery) {
    const hook = await this.hooks.findOneBy({ id: d.webhookId });
    if (!hook || (!hook.active && d.event !== 'ping')) {
      await this.deliveries.update(d.id, { status: 'failed', lastError: 'Webhook removido ou desligado' });
      return;
    }
    const body = JSON.stringify(d.payload);
    const ts = Math.floor(Date.now() / 1000);
    const started = Date.now();
    let status = 0;
    let error: string | null = null;
    try {
      const res = await safeFetch(hook.url, {
        method: 'POST', timeoutMs: 10_000, maxBytes: 64 * 1024, body,
        headers: {
          'Content-Type': 'application/json', 'User-Agent': 'OmniDesk-Webhooks/1.0',
          'X-OmniDesk-Event': d.event, 'X-OmniDesk-Delivery': d.id,
          'X-OmniDesk-Signature': `t=${ts},v1=${signWebhook(hook.secret, ts, body)}`,
        },
      });
      status = res.status;
      if (!res.ok) error = `HTTP ${res.status}`;
    } catch (err) {
      error = (err as Error).message.slice(0, 200);
    }
    const attempts = d.attempts + 1;
    const durationMs = Date.now() - started;
    if (!error) {
      await this.deliveries.update(d.id, { status: 'done', attempts, lastStatus: status, lastError: null, durationMs, deliveredAt: new Date() });
      await this.hooks.update(hook.id, { failures: 0, lastStatus: status, lastError: null, lastDeliveryAt: new Date() });
      return;
    }
    const final = attempts >= MAX_ATTEMPTS || d.event === 'ping';
    await this.deliveries.update(d.id, {
      status: final ? 'failed' : 'pending', attempts, lastStatus: status || null, lastError: error, durationMs,
      nextAttemptAt: new Date(Date.now() + (RETRY_MS[attempts - 1] ?? RETRY_MS.at(-1)!)),
    });
    const failures = hook.failures + 1;
    const disable = failures >= DISABLE_AFTER && hook.active;
    await this.hooks.update(hook.id, { failures, lastStatus: status || null, lastError: error, lastDeliveryAt: new Date(), ...(disable ? { active: false } : {}) });
    if (disable) {
      this.invalidate(hook.tenantId);
      await this.audit.log({ tenantId: hook.tenantId, action: 'webhook.disabled', entity: 'webhook', entityId: hook.id, meta: { failures, lastError: error } });
      this.logger.warn(`Webhook ${hook.id} desligado depois de ${failures} falhas seguidas`);
    }
  }

  /** Entrega de novo (botão "Reenviar"). */
  async retry(tenantId: string, deliveryId: string) {
    const r = await this.deliveries.update({ id: deliveryId, tenantId }, { status: 'pending', nextAttemptAt: new Date() });
    if (r.affected) setImmediate(() => void this.tick());
    return (r.affected ?? 0) > 0;
  }

  /** Histórico: entregas concluídas somem em 7 dias, falhas em 30. */
  private async purgeOld() {
    await this.deliveries.query(
      `DELETE FROM webhook_deliveries WHERE (status = 'done' AND "createdAt" < now() - interval '7 days') OR (status = 'failed' AND "createdAt" < now() - interval '30 days')`);
  }
}
