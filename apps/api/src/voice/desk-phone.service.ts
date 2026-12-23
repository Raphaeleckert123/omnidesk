// Ramal no telefone de mesa ou ATA: o atendente gera o acesso SIP, configura o aparelho e escolhe onde o ramal
// toca. A central continua a mesma (fila, URA, gravação): só muda para qual ramal ela liga.
import { BadRequestException, ConflictException, Injectable, NotFoundException } from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { randomBytes } from 'node:crypto';
import { Repository } from 'typeorm';
import { AuditService } from '../audit/audit.service.js';
import type { AuthUser } from '../common/types.js';
import { config } from '../config.js';
import { User } from '../entities/index.js';
import { AcdStore } from './acd.store.js';
import { AriClient } from './ari.client.js';
import { AsteriskConfigService, deskEndpoint, deskNets, deskSipPassword } from './asterisk-config.service.js';
import { DeskWatchService } from './desk-watch.service.js';
import { VoiceService } from './voice.service.js';

export type VoiceDevice = 'web' | 'desk';

@Injectable()
export class DeskPhoneService {
  constructor(
    @InjectRepository(User) private readonly users: Repository<User>,
    private readonly asteriskConfig: AsteriskConfigService,
    private readonly ari: AriClient,
    private readonly store: AcdStore,
    private readonly audit: AuditService,
    private readonly voice: VoiceService,
    private readonly watch: DeskWatchService,
  ) {}

  private enabled() {
    return this.ari.enabled && deskNets().length > 0;
  }

  private assertEnabled() {
    if (!this.enabled()) throw new NotFoundException('Telefone de mesa não está liberado neste servidor (VOIP_DEVICE_NETS)');
  }

  private async assertIdle(userId: string) {
    const agent = await this.store.getAgent(userId);
    if (agent && ['ringing', 'oncall'].includes(agent.status)) throw new ConflictException('Termine a chamada atual antes de mexer no aparelho');
    return agent;
  }

  private find(userId: string) {
    return this.users.findOne({ where: { id: userId }, select: { id: true, voiceDevice: true, deskKey: true, deskLocked: true, deskKnownIp: true } });
  }

  async status(user: AuthUser) {
    if (!this.enabled()) return { available: false, device: 'web' as VoiceDevice, configured: false, online: false, username: '', server: '', lockedTo: '' };
    const u = await this.find(user.id);
    const configured = !!u?.deskKey;
    let online = false;
    if (configured) {
      online = await this.ari.request<{ state?: string }>(0, 'GET', `/endpoints/PJSIP/${deskEndpoint(user.id)}`)
        .then((ep) => ep.state === 'online').catch(() => false);
    }
    return {
      available: true, device: u?.voiceDevice ?? ('web' as VoiceDevice), configured, online,
      username: configured ? deskEndpoint(user.id) : '', server: config.voice.deviceHost,
      lockedTo: u?.deskLocked ? u.deskKnownIp ?? '' : '',
    };
  }

  /** Gera (ou troca) o acesso do aparelho. A senha aparece só nesta resposta. */
  async create(user: AuthUser) {
    this.assertEnabled();
    await this.assertIdle(user.id);
    const key = randomBytes(18).toString('base64url');
    await this.users.update({ id: user.id }, { deskKey: key });
    await this.watch.forget(user.id);
    await this.asteriskConfig.sync(true);
    await this.audit.log({ tenantId: user.tenantId, userId: user.id, action: 'voice.device.create', entity: 'user', entityId: user.id });
    return { server: config.voice.deviceHost, username: deskEndpoint(user.id), password: deskSipPassword(user.id, key) };
  }

  /** Escolhe onde o ramal toca. Quem estava no PABX sai, e entra de novo já no aparelho escolhido. */
  async use(user: AuthUser, device: VoiceDevice) {
    if (device === 'desk') this.assertEnabled();
    const u = await this.find(user.id);
    if (device === 'desk' && !u?.deskKey) throw new BadRequestException('Gere o acesso do aparelho primeiro');
    if (u?.voiceDevice !== device) {
      await this.leave(user);
      await this.users.update({ id: user.id }, { voiceDevice: device });
      await this.audit.log({ tenantId: user.tenantId, userId: user.id, action: 'voice.device.use', entity: 'user', entityId: user.id, meta: { device } });
    }
    return this.status(user);
  }

  async remove(user: AuthUser) {
    const u = await this.find(user.id);
    if (u?.voiceDevice === 'desk') await this.leave(user);
    await this.users.update({ id: user.id }, { deskKey: null, voiceDevice: 'web' });
    await this.watch.forget(user.id);
    await this.asteriskConfig.sync(true);
    await this.audit.log({ tenantId: user.tenantId, userId: user.id, action: 'voice.device.delete', entity: 'user', entityId: user.id });
    return this.status(user);
  }

  private async leave(user: AuthUser) {
    const agent = await this.assertIdle(user.id);
    if (agent && agent.status !== 'offline') await this.voice.setMyState(user, 'offline');
  }
}
