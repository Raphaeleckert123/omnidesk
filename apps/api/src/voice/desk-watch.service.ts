// De onde cada telefone de mesa registra. A central descobre o endereço sozinha (ninguém digita IP), guarda o habitual
// e avisa o administrador quando o ramal aparece de outro lugar. Não bloqueia: numa rede com DHCP o endereço muda
// por conta própria. Quem quer rigor trava o ramal no endereço (ExtensionsService).
import { Injectable, Logger, OnApplicationBootstrap } from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { isIP } from 'node:net';
import { Repository } from 'typeorm';
import { AuditService } from '../audit/audit.service.js';
import { RedisService } from '../common/redis.service.js';
import { User } from '../entities/index.js';
import { RealtimeService, rooms } from '../realtime/realtime.service.js';
import { AriClient, type AriChannel } from './ari.client.js';
import { deskUserId, userIdFromEndpoint } from './asterisk-config.service.js';

/** De quanto em quanto tempo o mesmo endereço é gravado de novo ("visto em"). */
const REFRESH_SECONDS = 3_600;
const seenKey = (userId: string) => `v:desk:${userId}`;

/** Endereço de "sip:ramal@10.0.0.5:5060;transport=udp", "10.0.0.5:5060" ou "[2001:db8::5]:5060". */
export function addressOf(uri: string): string | null {
  const host = /^(?:sips?:)?(?:[^@\s]*@)?(\[[0-9a-fA-F:.]+\]|[^:;>\s]+)/.exec(uri)?.[1]?.replace(/^\[|\]$/g, '') ?? '';
  return isIP(host) ? host : null;
}

@Injectable()
export class DeskWatchService implements OnApplicationBootstrap {
  private readonly logger = new Logger(DeskWatchService.name);

  constructor(
    private readonly ari: AriClient,
    private readonly redis: RedisService,
    private readonly audit: AuditService,
    private readonly realtime: RealtimeService,
    @InjectRepository(User) private readonly users: Repository<User>,
  ) {}

  onApplicationBootstrap() {
    this.ari.onContact(async (c) => {
      const userId = c.aor.startsWith('d_') ? userIdFromEndpoint(c.aor) : null;
      const ip = addressOf(c.uri);
      if (userId && ip && !['Unreachable', 'Removed'].includes(c.status)) await this.seen(userId, ip);
    });
  }

  /** Aparelho numa chamada: pergunta ao Asterisk de onde ele fala (cobre os que registraram com a central reiniciando). */
  async fromChannel(node: number, chan: AriChannel) {
    const userId = deskUserId(chan);
    if (!userId) return;
    try {
      const v = await this.ari.request<{ value?: string }>(node, 'GET', `/channels/${chan.id}/variable`, { variable: 'CHANNEL(pjsip,remote_addr)' });
      const ip = addressOf(v.value ?? '');
      if (ip) await this.seen(userId, ip);
    } catch (err) {
      this.logger.debug(`Endereço do aparelho não lido: ${(err as Error).message}`);
    }
  }

  async seen(userId: string, ip: string) {
    const key = seenKey(userId);
    if ((await this.redis.client.get(key)) === ip) return;
    await this.redis.client.set(key, ip, 'EX', REFRESH_SECONDS);
    const u = await this.users.findOneBy({ id: userId });
    if (!u) return;
    const usual = u.deskKnownIp ?? ip;
    await this.users.update({ id: userId }, { deskIp: ip, deskKnownIp: usual, deskSeenAt: new Date() });
    if (u.deskIp === ip) return;
    if (ip !== usual) {
      await this.audit.log({ tenantId: u.tenantId, userId, action: 'voice.device.moved', entity: 'user', entityId: userId, meta: { from: usual, to: ip } });
    }
    this.changed(u.tenantId);
  }

  /** As telas abertas do administrador (lista de ramais e aviso no menu) buscam a situação de novo. */
  changed(tenantId: string) {
    this.realtime.toAgents([rooms.supervisors(tenantId)], 'desk_phones', {});
  }

  /** Aparelho trocado ou removido: o próximo endereço volta a ser o primeiro. O travado continua travado. */
  async forget(userId: string) {
    await this.redis.client.del(seenKey(userId));
    await this.users.update({ id: userId, deskLocked: false }, { deskIp: null, deskKnownIp: null, deskSeenAt: null });
    const u = await this.users.findOneBy({ id: userId });
    if (u) this.changed(u.tenantId);
  }
}
