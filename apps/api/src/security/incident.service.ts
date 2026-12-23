import { Injectable, Logger, type OnModuleDestroy, type OnModuleInit } from '@nestjs/common';
import { InjectDataSource, InjectRepository } from '@nestjs/typeorm';
import { DataSource, In, LessThan, Repository } from 'typeorm';
import { AuditService } from '../audit/audit.service.js';
import { RedisService } from '../common/redis.service.js';
import { ChannelDispatcher } from '../conversations/channel-dispatcher.service.js';
import { Channel, Contact, Conversation, Incident, IncidentSubscriber, Tenant } from '../entities/index.js';
import type { IncidentSettings, TenantSettings } from '../entities/tenant.entity.js';
import { RealtimeService, rooms } from '../realtime/realtime.service.js';

const TICK_MS = Math.max(200, Number(process.env.INCIDENT_TICK_MS) || 30_000);
const CACHE_MS = 3_000;
const TZ = 'America/Sao_Paulo';
const DEFAULT_MESSAGE = 'Estamos com um problema que afeta vários clientes e já estamos trabalhando na solução.';
const DEFAULT_RESOLUTION = 'Boa notícia: o problema foi resolvido e o serviço está voltando ao normal. Se ainda precisar de ajuda, é só nos escrever.';

export function incidentOf(s?: TenantSettings): IncidentSettings {
  const i = s?.incident;
  return {
    autoQueueAbove: Math.min(Math.max(Math.floor(i?.autoQueueAbove ?? 0), 0), 100_000),
    recoverBelow: Math.min(Math.max(Math.floor(i?.recoverBelow ?? 0), 0), 100_000),
    cooldownMin: Math.min(Math.max(Math.floor(i?.cooldownMin ?? 10), 1), 1440),
    defaultMessage: i?.defaultMessage?.trim().slice(0, 600) || DEFAULT_MESSAGE,
    resolutionMessage: i?.resolutionMessage?.trim().slice(0, 600) || DEFAULT_RESOLUTION,
  };
}

/** "hoje às 18:30" / "20/12 às 09:00", no fuso da empresa. */
export function formatEta(d: Date, now = new Date()): string {
  const day = (x: Date) => x.toLocaleDateString('pt-BR', { timeZone: TZ });
  const hm = d.toLocaleTimeString('pt-BR', { timeZone: TZ, hour: '2-digit', minute: '2-digit' });
  if (day(d) === day(now)) return `hoje às ${hm}`;
  return `${d.toLocaleDateString('pt-BR', { timeZone: TZ, day: '2-digit', month: '2-digit' })} às ${hm}`;
}

const WANTS_HUMAN = /\b(2|atendente|humano|pessoa|falar com algu[eé]m)\b/i;
const WANTS_NOTICE = /^\s*(1|sim|s|quero|avisa|avise|ok)\s*[.!]*\s*$/i;

/** Modo incidente: enquanto há falha em massa, quem escreve recebe o aviso com a previsão e pode pedir para ser avisado, sem encher a fila. */
@Injectable()
export class IncidentService implements OnModuleInit, OnModuleDestroy {
  private readonly logger = new Logger(IncidentService.name);
  private readonly cache = new Map<string, { at: number; inc: Incident | null }>();
  private timer?: NodeJS.Timeout;
  private busy = false;

  constructor(
    @InjectRepository(Tenant) private readonly tenants: Repository<Tenant>,
    @InjectRepository(Incident) private readonly incidents: Repository<Incident>,
    @InjectRepository(IncidentSubscriber) private readonly subs: Repository<IncidentSubscriber>,
    @InjectRepository(Conversation) private readonly conversations: Repository<Conversation>,
    @InjectRepository(Contact) private readonly contacts: Repository<Contact>,
    @InjectDataSource() private readonly ds: DataSource,
    private readonly redis: RedisService,
    private readonly realtime: RealtimeService,
    private readonly audit: AuditService,
    private readonly dispatcher: ChannelDispatcher,
  ) {}

  onModuleInit() { this.timer = setInterval(() => void this.tick(), TICK_MS); }
  onModuleDestroy() { clearInterval(this.timer); }

  async active(tenantId: string): Promise<Incident | null> {
    const hit = this.cache.get(tenantId);
    if (hit && Date.now() - hit.at < CACHE_MS) return hit.inc;
    const inc = await this.incidents.findOne({ where: { tenantId, status: 'active' }, order: { startedAt: 'DESC' } });
    this.cache.set(tenantId, { at: Date.now(), inc });
    return inc;
  }

  private forget(tenantId: string) { this.cache.delete(tenantId); }

  private noticeText(inc: Incident) {
    const eta = inc.expectedAt ? `\n\nPrevisão de normalização: ${formatEta(inc.expectedAt)}.` : '';
    return `⚠️ ${inc.message}${eta}\n\nResponda *1* para ser avisado(a) assim que normalizar, ou *2* para falar com um atendente mesmo assim.`;
  }

  // ---------- Entrada dos clientes ----------

  /** A mensagem pode seguir para o atendimento? Falso = respondida com o aviso do incidente. Nunca derruba o atendimento se algo falhar. */
  async admit(channel: Channel, contact: Contact, body?: string | null): Promise<boolean> {
    try {
      if (channel.type === 'email' || channel.type === 'voice') return true;
      const inc = await this.active(channel.tenantId);
      if (!inc) return true;
      const r = this.redis.client;
      if (await r.exists(`inc:pass:${inc.id}:${contact.id}`)) return true;
      const active = await this.conversations.countBy({ contactId: contact.id, channelId: channel.id, status: In(['bot', 'queued', 'open']) });
      if (active > 0) return true;

      const text = (body ?? '').trim();
      const noticed = await r.exists(`inc:notice:${inc.id}:${contact.id}`);
      if (noticed && text.length <= 60 && WANTS_HUMAN.test(text)) {
        await r.set(`inc:pass:${inc.id}:${contact.id}`, '1', 'EX', 3600);
        return true;
      }
      if (noticed && WANTS_NOTICE.test(text)) {
        await this.subs.createQueryBuilder().insert().values({ incidentId: inc.id, contactId: contact.id, channelId: channel.id }).orIgnore().execute();
        await this.dispatcher.sendDirect(channel.id, contact, '✅ Combinado! Avisaremos você por aqui assim que o problema for resolvido. Se precisar falar com um atendente antes, responda *2*.');
        return false;
      }
      if (await this.redis.once(`inc:notice:${inc.id}:${contact.id}`, 900)) {
        await this.dispatcher.sendDirect(channel.id, contact, this.noticeText(inc));
      }
      return false;
    } catch (err) {
      this.logger.warn(`Modo incidente indisponível: ${(err as Error).message}`);
      return true;
    }
  }

  // ---------- Painel ----------

  async status(tenantId: string) {
    const t = await this.tenants.findOneByOrFail({ id: tenantId });
    const inc = await this.incidents.findOne({ where: { tenantId, status: 'active' }, order: { startedAt: 'DESC' } });
    const history = await this.incidents.find({ where: { tenantId, status: 'resolved' }, order: { startedAt: 'DESC' }, take: 10 });
    const subscribers = inc ? await this.subs.countBy({ incidentId: inc.id }) : 0;
    const [{ n }] = await this.ds.query(`SELECT count(*)::int AS n FROM conversations WHERE "tenantId" = $1 AND status = 'queued'`, [tenantId]);
    return { config: incidentOf(t.settings), active: inc, subscribers, queued: n as number, history };
  }

  private emit(tenantId: string, inc: Incident | null) {
    this.forget(tenantId);
    this.realtime.toAgents([rooms.tenant(tenantId)], 'incident', inc ? { active: true, id: inc.id, title: inc.title, expectedAt: inc.expectedAt, since: inc.startedAt } : { active: false });
  }

  async start(tenantId: string, userId: string | null, dto: { title: string; message?: string; expectedAt?: string | null }, source: 'manual' | 'queue' = 'manual', ip?: string) {
    const existing = await this.incidents.findOneBy({ tenantId, status: 'active' });
    if (existing) return existing;
    const t = await this.tenants.findOneByOrFail({ id: tenantId });
    const cfg = incidentOf(t.settings);
    const inc = await this.incidents.save(this.incidents.create({
      tenantId, title: dto.title.trim().slice(0, 120), message: dto.message?.trim().slice(0, 600) || cfg.defaultMessage,
      expectedAt: dto.expectedAt ? new Date(dto.expectedAt) : null, status: 'active', source, startedBy: userId,
    }));
    await this.audit.log({ tenantId, userId, action: 'incident.start', entity: 'incident', entityId: inc.id, ip, meta: { source, title: inc.title } });
    this.logger.warn(`Incidente aberto (${source}) na empresa ${tenantId}: ${inc.title}`);
    this.emit(tenantId, inc);
    return inc;
  }

  async update(tenantId: string, userId: string, dto: { title?: string; message?: string; expectedAt?: string | null }, ip?: string) {
    const inc = await this.incidents.findOneBy({ tenantId, status: 'active' });
    if (!inc) return null;
    if (dto.title !== undefined) inc.title = dto.title.trim().slice(0, 120) || inc.title;
    if (dto.message !== undefined) inc.message = dto.message.trim().slice(0, 600) || inc.message;
    if (dto.expectedAt !== undefined) inc.expectedAt = dto.expectedAt ? new Date(dto.expectedAt) : null;
    await this.incidents.save(inc);
    await this.audit.log({ tenantId, userId, action: 'incident.update', entity: 'incident', entityId: inc.id, ip, meta: { expectedAt: inc.expectedAt } });
    this.emit(tenantId, inc);
    return inc;
  }

  async resolve(tenantId: string, userId: string | null, message?: string, ip?: string, why: 'manual' | 'auto' = 'manual') {
    const inc = await this.incidents.findOneBy({ tenantId, status: 'active' });
    if (!inc) return null;
    const t = await this.tenants.findOneByOrFail({ id: tenantId });
    const text = message?.trim().slice(0, 600) || incidentOf(t.settings).resolutionMessage;
    inc.status = 'resolved'; inc.resolvedAt = new Date(); inc.resolvedBy = userId; inc.resolutionMessage = text; inc.calmSince = null;
    await this.incidents.save(inc);
    this.emit(tenantId, null);
    // Quem pediu aviso recebe agora (melhor esforço: no WhatsApp fora da janela de 24h o envio pode falhar).
    const subs = await this.subs.findBy({ incidentId: inc.id });
    let ok = 0; let failed = 0;
    for (const s of subs) {
      try {
        const contact = await this.contacts.findOneBy({ id: s.contactId });
        if (contact && (await this.dispatcher.sendDirect(s.channelId, contact, `✅ ${text}`))) ok++; else failed++;
      } catch { failed++; }
    }
    inc.notified = ok; inc.notifyFailed = failed;
    await this.incidents.save(inc);
    await this.subs.delete({ incidentId: inc.id });
    await this.audit.log({ tenantId, userId, action: 'incident.resolve', entity: 'incident', entityId: inc.id, ip, meta: { why, notified: ok, failed } });
    this.logger.log(`Incidente encerrado (${why}) na empresa ${tenantId}: ${ok} avisados, ${failed} falhas`);
    return inc;
  }

  async configure(tenantId: string, userId: string, ip: string, patch: Partial<IncidentSettings>) {
    const t = await this.tenants.findOneByOrFail({ id: tenantId });
    const cfg = incidentOf({ ...t.settings, incident: { ...incidentOf(t.settings), ...patch } as IncidentSettings });
    await this.tenants.update(tenantId, { settings: { ...t.settings, incident: cfg } });
    await this.audit.log({ tenantId, userId, action: 'incident.config', ip, meta: { autoQueueAbove: cfg.autoQueueAbove, recoverBelow: cfg.recoverBelow } });
    return cfg;
  }

  // ---------- Gatilho automático ----------

  async tick() {
    if (this.busy) return;
    this.busy = true;
    try {
      if (!(await this.redis.turn('incidente', TICK_MS))) return;
      const rows: Array<{ id: string; settings: TenantSettings }> = await this.ds.query(
        `SELECT t.id, t.settings FROM tenants t WHERE (t.settings->'incident'->>'autoQueueAbove')::int > 0 OR EXISTS (SELECT 1 FROM incidents i WHERE i."tenantId" = t.id AND i.status = 'active' AND i.source = 'queue')`);
      for (const t of rows) await this.check(t.id, incidentOf(t.settings));
      await this.subs.delete({ createdAt: LessThan(new Date(Date.now() - 7 * 86_400_000)) });
    } catch (err) {
      this.logger.error(`Modo incidente: ${(err as Error).message}`);
    } finally { this.busy = false; }
  }

  private async check(tenantId: string, cfg: IncidentSettings) {
    const [{ n }] = await this.ds.query(`SELECT count(*)::int AS n FROM conversations WHERE "tenantId" = $1 AND status = 'queued'`, [tenantId]);
    const inc = await this.incidents.findOneBy({ tenantId, status: 'active' });
    if (!inc) {
      if (cfg.autoQueueAbove > 0 && n >= cfg.autoQueueAbove) await this.start(tenantId, null, { title: 'Alta demanda no atendimento', message: cfg.defaultMessage }, 'queue');
      return;
    }
    if (inc.source !== 'queue') return; // incidente aberto à mão só termina pelo botão
    if (n > cfg.recoverBelow) { if (inc.calmSince) await this.incidents.update(inc.id, { calmSince: null }); return; }
    if (!inc.calmSince) { await this.incidents.update(inc.id, { calmSince: new Date() }); return; }
    if (Date.now() - inc.calmSince.getTime() >= cfg.cooldownMin * 60_000) await this.resolve(tenantId, null, undefined, undefined, 'auto');
  }
}
