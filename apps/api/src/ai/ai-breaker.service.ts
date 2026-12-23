import { Injectable, Logger, type OnModuleDestroy, type OnModuleInit } from '@nestjs/common';
import { InjectDataSource, InjectRepository } from '@nestjs/typeorm';
import { DataSource, Repository } from 'typeorm';
import { AuditService } from '../audit/audit.service.js';
import { RedisService } from '../common/redis.service.js';
import { Tenant } from '../entities/index.js';
import type { AiBreakerSettings, TenantSettings } from '../entities/tenant.entity.js';
import { RealtimeService, rooms } from '../realtime/realtime.service.js';

const TICK_MS = Math.max(200, Number(process.env.AI_BREAKER_TICK_MS) || 30_000);
const BUCKET_SEC = 300; // 12 baldes de 5 min = a última hora
const DEFAULT_MESSAGE = 'Estamos com um problema que afeta vários clientes e já estamos trabalhando nele. Um atendente vai falar com você assim que possível.';

export function breakerOf(s?: TenantSettings): AiBreakerSettings {
  const b = s?.aiBreaker;
  return {
    auto: b?.auto ?? false,
    queueAbove: Math.max(0, b?.queueAbove ?? 0),
    recoverBelow: Math.max(0, b?.recoverBelow ?? 0),
    tokensPerHour: Math.max(0, b?.tokensPerHour ?? 0),
    turnsPer10Min: Math.max(0, b?.turnsPer10Min ?? 15),
    cooldownMin: Math.min(Math.max(b?.cooldownMin ?? 10, 1), 1440),
    message: b?.message?.trim() || DEFAULT_MESSAGE,
    state: b?.state,
  };
}

export const breakerPaused = (s?: TenantSettings) => !!s?.aiBreaker?.state?.active;

/** Disjuntor da IA: para o atendimento automático em incidente em massa ou explosão de consumo, e volta ao normal. */
@Injectable()
export class AiBreakerService implements OnModuleInit, OnModuleDestroy {
  private readonly logger = new Logger(AiBreakerService.name);
  private timer?: NodeJS.Timeout;
  private busy = false;

  constructor(
    @InjectRepository(Tenant) private readonly tenants: Repository<Tenant>,
    @InjectDataSource() private readonly ds: DataSource,
    private readonly redis: RedisService,
    private readonly realtime: RealtimeService,
    private readonly audit: AuditService,
  ) {}

  onModuleInit() { this.timer = setInterval(() => void this.tick(), TICK_MS); }
  onModuleDestroy() { clearInterval(this.timer); }

  // ---------- Consulta ----------

  async tokensLastHour(tenantId: string): Promise<number> {
    const now = Math.floor(Date.now() / 1000 / BUCKET_SEC);
    const keys = Array.from({ length: 12 }, (_, i) => `aib:tok:${tenantId}:${now - i}`);
    try {
      const vals = await this.redis.client.mget(...keys);
      return vals.reduce((a, v) => a + Number(v ?? 0), 0);
    } catch { return 0; }
  }

  async status(tenantId: string) {
    const t = await this.tenants.findOneByOrFail({ id: tenantId });
    const [{ n }] = await this.ds.query(`SELECT count(*)::int AS n FROM conversations WHERE "tenantId" = $1 AND status = 'queued'`, [tenantId]);
    return { ...breakerOf(t.settings), active: breakerPaused(t.settings), queued: n as number, tokensLastHour: await this.tokensLastHour(tenantId) };
  }

  /** Limite de respostas da IA por conversa: corta laços e clientes que enchem o robô de mensagens. */
  async allowTurn(tenant: Tenant, convId: string): Promise<boolean> {
    const max = breakerOf(tenant.settings).turnsPer10Min;
    if (max <= 0) return true;
    try { return (await this.redis.hit(`aib:turn:${convId}`, 600)) <= max; } catch { return true; }
  }

  // ---------- Registro de consumo ----------

  /** Chamado a cada resposta da IA: soma os tokens da hora e desliga se passar do teto. */
  async recordTokens(tenantId: string, tokens: number) {
    if (tokens <= 0) return;
    try {
      const tenant = await this.tenants.findOneByOrFail({ id: tenantId });
      const cfg = breakerOf(tenant.settings);
      const bucket = Math.floor(Date.now() / 1000 / BUCKET_SEC);
      await this.redis.client.multi().incrby(`aib:tok:${tenant.id}:${bucket}`, tokens).expire(`aib:tok:${tenant.id}:${bucket}`, 3900).exec();
      if (cfg.auto && cfg.tokensPerHour > 0 && !cfg.state?.active && (await this.tokensLastHour(tenant.id)) >= cfg.tokensPerHour) {
        await this.trip(tenant.id, 'tokens', null);
      }
    } catch (err) { this.logger.warn(`Contagem de tokens: ${(err as Error).message}`); }
  }

  // ---------- Ações ----------

  private async write(tenantId: string, mutate: (b: AiBreakerSettings) => void) {
    const t = await this.tenants.findOneByOrFail({ id: tenantId });
    const b = breakerOf(t.settings);
    mutate(b);
    await this.tenants.update(tenantId, { settings: { ...t.settings, aiBreaker: b } });
    this.realtime.toAgents([rooms.tenant(tenantId)], 'ai_breaker', { active: !!b.state?.active, source: b.state?.source ?? null, since: b.state?.since ?? null });
    return b;
  }

  async trip(tenantId: string, source: 'manual' | 'queue' | 'tokens', userId: string | null, ip?: string) {
    const t = await this.tenants.findOneByOrFail({ id: tenantId });
    if (breakerPaused(t.settings)) return;
    await this.write(tenantId, (b) => { b.state = { active: true, source, since: new Date().toISOString(), by: userId, calmSince: null }; });
    await this.audit.log({ tenantId, userId, action: 'ai.breaker_trip', ip, meta: { source } });
    this.logger.warn(`IA desligada (${source}) na empresa ${tenantId}`);
  }

  async reset(tenantId: string, userId: string | null, ip?: string, why = 'manual') {
    const t = await this.tenants.findOneByOrFail({ id: tenantId });
    if (!breakerPaused(t.settings)) return;
    await this.write(tenantId, (b) => { b.state = { active: false, source: b.state!.source, since: b.state!.since, by: userId, calmSince: null }; });
    await this.audit.log({ tenantId, userId, action: 'ai.breaker_reset', ip, meta: { why } });
    this.logger.log(`IA religada (${why}) na empresa ${tenantId}`);
  }

  async configure(tenantId: string, userId: string, ip: string, patch: Partial<AiBreakerSettings>) {
    const b = await this.write(tenantId, (cur) => {
      Object.assign(cur, {
        auto: !!patch.auto,
        queueAbove: Math.max(0, Math.floor(patch.queueAbove ?? 0)),
        recoverBelow: Math.max(0, Math.floor(patch.recoverBelow ?? 0)),
        tokensPerHour: Math.max(0, Math.floor(patch.tokensPerHour ?? 0)),
        turnsPer10Min: Math.max(0, Math.floor(patch.turnsPer10Min ?? 15)),
        cooldownMin: Math.min(Math.max(Math.floor(patch.cooldownMin ?? 10), 1), 1440),
        message: (patch.message ?? '').trim().slice(0, 600) || DEFAULT_MESSAGE,
      });
    });
    await this.audit.log({ tenantId, userId, action: 'ai.breaker_config', ip, meta: { auto: b.auto, queueAbove: b.queueAbove, tokensPerHour: b.tokensPerHour } });
    return b;
  }

  // ---------- Gatilhos automáticos ----------

  async tick() {
    if (this.busy) return;
    this.busy = true;
    try {
      if (!(await this.redis.turn('disjuntor-ia', TICK_MS))) return;
      const rows: Array<{ id: string; settings: TenantSettings }> = await this.ds.query(`SELECT id, settings FROM tenants WHERE settings->'aiBreaker'->>'auto' = 'true' OR settings->'aiBreaker'->'state'->>'active' = 'true'`);
      for (const t of rows) await this.check(t.id, breakerOf(t.settings));
    } catch (err) {
      this.logger.error(`Disjuntor da IA: ${(err as Error).message}`);
    } finally { this.busy = false; }
  }

  private async check(tenantId: string, cfg: AiBreakerSettings) {
    if (!cfg.auto) return;
    const [{ n }] = await this.ds.query(`SELECT count(*)::int AS n FROM conversations WHERE "tenantId" = $1 AND status = 'queued'`, [tenantId]);
    const active = !!cfg.state?.active;
    if (!active) {
      if (cfg.queueAbove > 0 && n >= cfg.queueAbove) await this.trip(tenantId, 'queue', null);
      return;
    }
    if (cfg.state!.source === 'manual') return; // só o botão religa
    const calm = cfg.state!.source === 'queue' ? n <= cfg.recoverBelow : (await this.tokensLastHour(tenantId)) < cfg.tokensPerHour * 0.5;
    if (!calm) { if (cfg.state!.calmSince) await this.write(tenantId, (b) => { b.state!.calmSince = null; }); return; }
    if (!cfg.state!.calmSince) { await this.write(tenantId, (b) => { b.state!.calmSince = new Date().toISOString(); }); return; }
    if (Date.now() - new Date(cfg.state!.calmSince).getTime() >= cfg.cooldownMin * 60_000) await this.reset(tenantId, null, undefined, 'automático');
  }
}
