// Ramais vistos pelo administrador: por qual número cada um liga para fora e onde está o telefone de mesa de cada um.
import { BadRequestException, ConflictException, Injectable, NotFoundException } from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { In, IsNull, Not, Repository } from 'typeorm';
import { AuditService } from '../audit/audit.service.js';
import type { AuthUser } from '../common/types.js';
import { Channel, User } from '../entities/index.js';
import { AriClient } from './ari.client.js';
import { agentEndpoint, AsteriskConfigService, deskEndpoint, deskNets } from './asterisk-config.service.js';
import { lineNumbers } from './caller-number.js';
import { DeskWatchService } from './desk-watch.service.js';
import { outboundRules } from './outbound.js';

export type DeskAction = 'accept' | 'lock' | 'unlock';

@Injectable()
export class ExtensionsService {
  constructor(
    @InjectRepository(User) private readonly users: Repository<User>,
    @InjectRepository(Channel) private readonly channels: Repository<Channel>,
    private readonly asteriskConfig: AsteriskConfigService,
    private readonly ari: AriClient,
    private readonly audit: AuditService,
    private readonly watch: DeskWatchService,
  ) {}

  async list(tenantId: string) {
    const [users, lines, numbers, online] = await Promise.all([
      this.users.createQueryBuilder('u').addSelect('u.deskKey').where('u."tenantId" = :tenantId AND u.active', { tenantId }).orderBy('u."createdAt"', 'ASC').addOrderBy('u.id', 'ASC').getMany(),
      this.channels.find({ where: { tenantId, type: 'voice' }, order: { createdAt: 'ASC' } }),
      this.asteriskConfig.extensions(tenantId),
      this.online(),
    ]);
    return {
      desk: this.ari.enabled && deskNets().length > 0,
      lines: lines.filter((c) => c.settings?.trunk?.host).map((c) => ({
        channelId: c.id, name: c.name, numbers: lineNumbers(c.settings?.trunk), defaultNumber: c.settings?.trunk?.fromNumber ?? '',
        outbound: c.active && outboundRules(c.settings?.voice?.outbound).enabled,
      })),
      extensions: users.map((u) => ({
        userId: u.id, name: u.name, number: numbers.get(u.id) ?? '', device: u.voiceDevice,
        online: online && online.has(u.voiceDevice === 'desk' ? deskEndpoint(u.id) : agentEndpoint(u.id)),
        outboundChannelId: u.outboundChannelId, outboundNumber: u.outboundNumber,
        desk: u.deskKey || u.deskLocked ? {
          configured: !!u.deskKey, online: online && online.has(deskEndpoint(u.id)), ip: u.deskIp, usualIp: u.deskKnownIp, seenAt: u.deskSeenAt,
          moved: !!u.deskIp && u.deskIp !== u.deskKnownIp, locked: u.deskLocked,
        } : null,
      })),
    };
  }

  /** Ramais registrados agora (null = não dá para saber: central fora do ar ou registro no proxy SIP). */
  private async online(): Promise<Set<string> | null> {
    if (!this.ari.enabled) return null;
    try {
      const all = await this.ari.request<{ resource: string; state?: string }[]>(0, 'GET', '/endpoints/PJSIP');
      return new Set(all.filter((e) => e.state === 'online').map((e) => e.resource));
    } catch {
      return null;
    }
  }

  /** Dá a mesma linha e o mesmo número a um ou mais ramais. Sem linha = voltam ao padrão. */
  async assign(admin: AuthUser, userIds: string[], channelId: string | null, number: string | null) {
    const ids = [...new Set(userIds)];
    const found = await this.users.countBy({ id: In(ids), tenantId: admin.tenantId, active: true });
    if (found !== ids.length) throw new NotFoundException('Atendente não encontrado');
    if (!channelId && number) throw new BadRequestException('Escolha a linha do número');
    if (channelId) {
      const line = await this.channels.findOneBy({ id: channelId, tenantId: admin.tenantId, type: 'voice' });
      if (!line?.settings?.trunk?.host) throw new BadRequestException('Linha de saída inválida');
      if (number && !lineNumbers(line.settings.trunk).some((n) => n.number === number)) throw new BadRequestException('Este número não está na lista da linha');
    }
    await this.users.update({ id: In(ids), tenantId: admin.tenantId }, { outboundChannelId: channelId, outboundNumber: channelId ? number : null });
    await this.audit.log({ tenantId: admin.tenantId, userId: admin.id, action: 'voice.outbound_number', entity: 'user', entityId: ids.length === 1 ? ids[0] : undefined, meta: { users: ids, channelId, number } });
    return this.list(admin.tenantId);
  }

  /** Telefones de mesa que apareceram de um endereço diferente do habitual. */
  async moved(tenantId: string) {
    const rows = await this.users.find({ where: { tenantId, active: true, deskIp: Not(IsNull()), deskKnownIp: Not(IsNull()) }, order: { name: 'ASC' } });
    return rows.filter((u) => u.deskIp !== u.deskKnownIp).map((u) => ({ userId: u.id, name: u.name, from: u.deskKnownIp, to: u.deskIp, at: u.deskSeenAt }));
  }

  /**
   * accept: o endereço novo passa a ser o habitual. lock: além disso, só ele vale (mesmo com a senha certa).
   * `ip` é o endereço que o administrador viu na tela: se o aparelho mudou nesse meio-tempo, ele confere de novo.
   */
  async desk(admin: AuthUser, userId: string, action: DeskAction, ip?: string) {
    const u = await this.users.findOneBy({ id: userId, tenantId: admin.tenantId, active: true });
    if (!u) throw new NotFoundException('Atendente não encontrado');
    if (action !== 'unlock') {
      if (!u.deskIp) throw new BadRequestException('Este aparelho ainda não registrou: ligue-o primeiro para a central descobrir o endereço dele');
      if (u.deskIp !== ip) throw new ConflictException(`O aparelho está em outro endereço agora (${u.deskIp}). Confira e tente de novo.`);
    }
    if (action === 'unlock') await this.users.update({ id: userId }, { deskLocked: false });
    else await this.users.update({ id: userId }, { deskKnownIp: u.deskIp, ...(action === 'lock' ? { deskLocked: true } : {}) });
    if (action !== 'accept') await this.asteriskConfig.sync();
    await this.audit.log({ tenantId: admin.tenantId, userId: admin.id, action: `voice.device.${action}`, entity: 'user', entityId: userId, meta: { ip: u.deskIp, name: u.name } });
    this.watch.changed(admin.tenantId);
    return this.list(admin.tenantId);
  }
}
