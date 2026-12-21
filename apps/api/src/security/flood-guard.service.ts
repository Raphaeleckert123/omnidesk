import { Injectable, Logger } from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { In, Repository } from 'typeorm';
import { AuditService } from '../audit/audit.service.js';
import { RedisService } from '../common/redis.service.js';
import { ChannelDispatcher } from '../conversations/channel-dispatcher.service.js';
import { Channel, Contact, Conversation, Tenant } from '../entities/index.js';
import type { FloodSettings, TenantSettings } from '../entities/tenant.entity.js';
import { RealtimeService, rooms } from '../realtime/realtime.service.js';

export const FLOOD_NOTICE = 'Estamos com um volume muito alto de atendimentos agora e não conseguimos abrir o seu neste momento. Tente novamente em alguns minutos, por favor.';
const MUTE_MIN = 30;
const MUTE_AFTER_DROPS = 200; // descartes em 10 minutos
const CACHE_MS = 5_000;
const MEDIA_PER_CONTACT_MIN = 20; // anexos baixados por cliente por minuto
const MEDIA_PER_CHANNEL_MIN = 300; // e por canal
export const MAX_ITEMS_PER_WEBHOOK = 100;

export function floodOf(s?: TenantSettings): FloodSettings {
  const f = s?.flood;
  return {
    enabled: f?.enabled ?? true,
    perContactPerMin: Math.min(Math.max(Math.floor(f?.perContactPerMin ?? 30), 0), 10_000),
    newPerMin: Math.min(Math.max(Math.floor(f?.newPerMin ?? 60), 0), 100_000),
    containMin: Math.min(Math.max(Math.floor(f?.containMin ?? 10), 1), 1440),
    notice: f?.notice?.trim() || FLOOD_NOTICE,
  };
}

/** Flood de atendimentos: limite por cliente, contenção automática por canal, aviso a quem foi contido e alerta ao supervisor. */
@Injectable()
export class FloodGuardService {
  private readonly logger = new Logger(FloodGuardService.name);
  private readonly cache = new Map<string, { at: number; cfg: FloodSettings }>();

  constructor(
    @InjectRepository(Tenant) private readonly tenants: Repository<Tenant>,
    @InjectRepository(Conversation) private readonly conversations: Repository<Conversation>,
    @InjectRepository(Channel) private readonly channels: Repository<Channel>,
    private readonly redis: RedisService,
    private readonly realtime: RealtimeService,
    private readonly audit: AuditService,
    private readonly dispatcher: ChannelDispatcher,
  ) {}

  async settings(tenantId: string): Promise<FloodSettings> {
    const hit = this.cache.get(tenantId);
    if (hit && Date.now() - hit.at < CACHE_MS) return hit.cfg;
    const cfg = floodOf((await this.tenants.findOneBy({ id: tenantId }))?.settings);
    this.cache.set(tenantId, { at: Date.now(), cfg });
    return cfg;
  }

  forget(tenantId: string) { this.cache.delete(tenantId); }

  /** Vale a pena baixar o anexo? Falso antes de gastar rede, memória e disco com quem está sendo contido ou mandando arquivos demais. */
  async allowDownload(channel: Channel, contact: Contact): Promise<boolean> {
    try {
      const cfg = await this.settings(channel.tenantId);
      if (!cfg.enabled) return true;
      if (await this.redis.client.exists(`fl:mute:${contact.id}`)) return false;
      if ((await this.redis.hit(`fl:dl:${contact.id}`, 60)) > MEDIA_PER_CONTACT_MIN) return false;
      if ((await this.redis.hit(`fl:dlc:${channel.id}`, 60)) > MEDIA_PER_CHANNEL_MIN) return false;
      return true;
    } catch { return true; }
  }

  /** A mensagem pode seguir? Falso = descartada (cliente contido, em silêncio ou com aviso). Nunca derruba o atendimento se o Redis cair. */
  async admit(channel: Channel, contact: Contact): Promise<boolean> {
    try {
      const cfg = await this.settings(channel.tenantId);
      if (!cfg.enabled) return true;
      const r = this.redis.client;
      if (await r.exists(`fl:mute:${contact.id}`)) return false;

      if (cfg.perContactPerMin > 0 && (await this.redis.hit(`fl:m:${contact.id}`, 60)) > cfg.perContactPerMin) {
        if ((await this.redis.hit(`fl:drop:${contact.id}`, 600)) >= MUTE_AFTER_DROPS) await this.mute(channel, contact);
        return false;
      }

      // Canal em contenção: só quem já é cliente cadastrado ou já tem atendimento em andamento passa.
      if (await r.exists(`fl:contain:${channel.id}`)) {
        if (contact.customerId) return true;
        const active = await this.conversations.countBy({ contactId: contact.id, channelId: channel.id, status: In(['bot', 'queued', 'open']) });
        if (active > 0) return true;
        await this.notify(channel, contact, cfg);
        return false;
      }
      return true;
    } catch (err) {
      this.logger.warn(`Proteção contra flood indisponível: ${(err as Error).message}`);
      return true;
    }
  }

  /** Chamado a cada atendimento novo aberto no canal: ritmo alto demais aciona a contenção. */
  async countNew(channel: Channel) {
    try {
      const cfg = await this.settings(channel.tenantId);
      if (!cfg.enabled || cfg.newPerMin <= 0) return;
      if ((await this.redis.hit(`fl:nc:${channel.id}`, 60)) <= cfg.newPerMin) return;
      const first = (await this.redis.client.set(`fl:contain:${channel.id}`, new Date().toISOString(), 'EX', cfg.containMin * 60, 'NX')) === 'OK';
      if (!first) return;
      this.realtime.toAgents([rooms.supervisors(channel.tenantId)], 'flood_alert', { kind: 'containment', channelId: channel.id, channel: channel.name, minutes: cfg.containMin, at: new Date().toISOString() });
      await this.audit.log({ tenantId: channel.tenantId, userId: null, action: 'flood.contain', entity: 'channel', entityId: channel.id, meta: { perMin: cfg.newPerMin, minutes: cfg.containMin } });
      this.logger.warn(`Canal "${channel.name}" em contenção por flood (${cfg.newPerMin}+ atendimentos novos por minuto)`);
    } catch (err) { this.logger.warn(`Contagem de flood: ${(err as Error).message}`); }
  }

  private async mute(channel: Channel, contact: Contact) {
    await this.redis.client.set(`fl:mute:${contact.id}`, '1', 'EX', MUTE_MIN * 60);
    this.realtime.toAgents([rooms.supervisors(channel.tenantId)], 'flood_alert', { kind: 'muted', channelId: channel.id, channel: channel.name, contact: contact.name, minutes: MUTE_MIN, at: new Date().toISOString() });
    await this.audit.log({ tenantId: channel.tenantId, userId: null, action: 'flood.mute', entity: 'contact', entityId: contact.id, meta: { channel: channel.name, minutes: MUTE_MIN } });
  }

  /** Aviso (uma vez por cliente e contenção). Sem conversa: monta uma mensagem avulsa que só passa pelo canal. */
  private async notify(channel: Channel, contact: Contact, cfg: FloodSettings) {
    if (channel.type === 'email' || channel.type === 'voice') return;
    if (!(await this.redis.once(`fl:notice:${channel.id}:${contact.id}`, cfg.containMin * 60))) return;
    await this.dispatcher.sendDirect(channel.id, contact, cfg.notice).catch((err) => this.logger.warn(`Aviso de flood não enviado: ${(err as Error).message}`));
  }

  // ---------- Painel ----------

  async status(tenantId: string) {
    const channels = await this.channels.findBy({ tenantId });
    const active: { channelId: string; channel: string; since: string; ttl: number }[] = [];
    for (const c of channels) {
      const since = await this.redis.client.get(`fl:contain:${c.id}`);
      if (since) active.push({ channelId: c.id, channel: c.name, since, ttl: await this.redis.client.ttl(`fl:contain:${c.id}`) });
    }
    return { ...(await this.settings(tenantId)), containments: active };
  }

  async release(tenantId: string, channelId: string, userId: string, ip?: string) {
    const ch = await this.channels.findOneBy({ id: channelId, tenantId });
    if (!ch) return false;
    const had = (await this.redis.client.del(`fl:contain:${channelId}`, `fl:nc:${channelId}`)) > 0;
    if (had) await this.audit.log({ tenantId, userId, action: 'flood.release', entity: 'channel', entityId: channelId, ip });
    this.realtime.toAgents([rooms.supervisors(tenantId)], 'flood_alert', { kind: 'released', channelId, channel: ch.name, at: new Date().toISOString() });
    return had;
  }
}
