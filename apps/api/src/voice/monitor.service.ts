import { BadRequestException, ConflictException, Injectable, Logger } from '@nestjs/common';
import { randomUUID } from 'node:crypto';
import { AuditService } from '../audit/audit.service.js';
import type { AuthUser } from '../common/types.js';
import { RedisService } from '../common/redis.service.js';
import { config } from '../config.js';
import { AcdStore, type LiveCall } from './acd.store.js';
import { TALK_BRIDGE, AriClient } from './ari.client.js';
import { AsteriskConfigService } from './asterisk-config.service.js';

/** listen = só ouve; whisper = fala só com o atendente; barge = entra na conversa (os três se ouvem). */
export const MONITOR_MODES = ['listen', 'whisper', 'barge'] as const;
export type MonitorMode = (typeof MONITOR_MODES)[number];

const PAUSE_REASON = 'Monitorando';
const TTL = 86_400;

interface Session {
  id: string;
  tenantId: string;
  userId: string;
  userName: string;
  callId: string;
  mode: MonitorMode;
  node: number;
  /** Canal do ramal de quem monitora. */
  chan: string;
  /** Canal "espião" no ramal do atendente (escuta e sussurro). */
  snoop: string;
  /** Ponte própria da monitoria (escuta e sussurro). */
  bridge: string;
  connected: boolean;
  /** Quem estava livre volta a ficar livre ao sair. */
  restore: boolean;
}

/**
 * Monitoria de ligação pelo supervisor. A escuta e o sussurro usam o "snoop" do Asterisk no ramal do atendente,
 * ligado a uma ponte só do supervisor; entrar na conversa coloca o ramal do supervisor na ponte da chamada.
 * Cada início, troca e fim fica na auditoria.
 */
@Injectable()
export class VoiceMonitorService {
  private readonly logger = new Logger(VoiceMonitorService.name);
  /** Avisado quando o painel precisa ser atualizado (quem monitora mudou de estado). */
  onChange?: (tenantId: string, userId: string) => void;

  constructor(
    private readonly redis: RedisService,
    private readonly store: AcdStore,
    private readonly ari: AriClient,
    private readonly audit: AuditService,
    private readonly asteriskConfig: AsteriskConfigService,
  ) {}

  private get r() { return this.redis.client; }

  private async get(id: string): Promise<Session | null> {
    const raw = await this.r.get(`v:mon:${id}`);
    return raw ? (JSON.parse(raw) as Session) : null;
  }

  /** Atualiza só enquanto a monitoria existe (uma já encerrada não volta à vida). */
  private async update(s: Session) {
    return (await this.r.set(`v:mon:${s.id}`, JSON.stringify(s), 'EX', TTL, 'XX')) === 'OK';
  }

  private async byUser(userId: string) {
    const id = await this.r.get(`v:mon:user:${userId}`);
    return id ? this.get(id) : null;
  }

  /** O que este usuário está monitorando agora. */
  async current(userId: string) {
    const s = await this.byUser(userId);
    return s ? { callId: s.callId, mode: s.mode, connected: s.connected } : null;
  }

  /** Quem está monitorando cada uma das chamadas (para o painel). */
  async forCalls(callIds: string[]) {
    const out = new Map<string, { userId: string; name: string; mode: MonitorMode }[]>();
    if (!callIds.length) return out;
    const p = this.r.pipeline();
    for (const callId of callIds) p.smembers(`v:mon:call:${callId}`);
    const found = (await p.exec()) ?? [];
    for (const [i, callId] of callIds.entries()) {
      for (const id of (found[i]?.[1] as string[] | undefined) ?? []) {
        const s = await this.get(id);
        if (s) out.set(callId, [...(out.get(callId) ?? []), { userId: s.userId, name: s.userName, mode: s.mode }]);
      }
    }
    return out;
  }

  private async online(node: number, userId: string) {
    try {
      const ep = await this.ari.request<{ state?: string }>(node, 'GET', `/endpoints/PJSIP/${await this.asteriskConfig.endpointFor(userId)}`);
      return ep.state === 'online';
    } catch {
      return false;
    }
  }

  /** Começa a monitorar (ou troca o modo, se já está nesta chamada). O telefone do supervisor toca e atende. */
  async start(user: AuthUser, call: LiveCall, mode: MonitorMode, ip: string) {
    // Um pedido por vez por pessoa: clique duplo não vira duas monitorias.
    const lock = `v:mon:lock:${user.id}`;
    if (!(await this.r.set(lock, '1', 'EX', 30, 'NX'))) throw new ConflictException('Aguarde o pedido anterior terminar');
    try {
      return await this.begin(user, call, mode, ip);
    } finally {
      await this.r.del(lock);
    }
  }

  private async begin(user: AuthUser, call: LiveCall, mode: MonitorMode, ip: string) {
    if (call.status !== 'answered' || !call.agent) throw new ConflictException('Só dá para monitorar uma ligação em conversa');
    if (call.agent === user.id) throw new BadRequestException('Esta ligação é sua');
    const current = await this.byUser(user.id);
    if (current && current.callId === call.id) {
      await this.setMode(current, call, mode, ip);
      return { ok: true, mode, ringing: false };
    }
    if (current) await this.end(current.id);
    const state = await this.store.getAgent(user.id);
    if (state && ['ringing', 'oncall'].includes(state.status)) throw new ConflictException('Você está em uma ligação');
    if (!(await this.online(call.node, user.id))) throw new BadRequestException('Seu ramal não está conectado. Clique em "Entrar no telefone" antes.');

    const restore = state?.status === 'available'
      && (await this.store.setAgent({ userId: user.id, tenantId: user.tenantId }, 'paused', { reason: PAUSE_REASON, expect: ['available'] }));
    const s: Session = {
      id: randomUUID(), tenantId: user.tenantId, userId: user.id, userName: user.name, callId: call.id, mode, node: call.node,
      chan: '', snoop: '', bridge: '', connected: false, restore: !!restore,
    };
    s.chan = `omni-mon-${s.id}`;
    await this.r.multi()
      .set(`v:mon:${s.id}`, JSON.stringify(s), 'EX', TTL)
      .sadd('v:mon:all', s.id)
      .set(`v:mon:chan:${s.chan}`, `s:${s.id}`, 'EX', TTL)
      .sadd(`v:mon:call:${call.id}`, s.id).expire(`v:mon:call:${call.id}`, TTL)
      .set(`v:mon:user:${user.id}`, s.id, 'EX', TTL)
      .exec();
    this.onChange?.(user.tenantId, user.id);
    try {
      await this.ari.request(call.node, 'POST', `/channels/${s.chan}`, {
        endpoint: await this.asteriskConfig.dialFor(user.id), app: config.voice.app, appArgs: `monitor,${s.id}`, timeout: 20,
        callerId: `"Monitoria: ${call.contactName.replace(/"/g, '')}" <${call.from.replace(/[^0-9+]/g, '') || '0'}>`,
      }, { variables: { 'PJSIP_HEADER(add,X-OmniDesk-Call)': call.id } });
    } catch (err) {
      this.logger.warn(`Monitoria: ramal de ${user.id} não tocou: ${(err as Error).message}`);
      await this.end(s.id);
      throw new BadRequestException('Não foi possível chamar o seu ramal');
    }
    await this.log(s, 'voice.monitor_start', { mode, agent: call.agent }, ip);
    return { ok: true, mode, ringing: true };
  }

  /** O ramal de quem monitora atendeu. */
  async answered(id: string, chan: string) {
    const s = await this.get(id);
    const call = s ? await this.store.getCall(s.callId) : null;
    if (!s || s.chan !== chan) {
      await this.ari.quiet(0, 'DELETE', `/channels/${chan}`);
      return;
    }
    if (!call || call.status !== 'answered') return this.end(id);
    s.connected = true;
    if (!(await this.update(s))) return;
    this.onChange?.(s.tenantId, s.userId);
    await this.connect(s, call).catch(async (err) => {
      this.logger.warn(`Monitoria ${id} não conectou: ${(err as Error).message}`);
      await this.end(id);
    });
  }

  private async connect(s: Session, call: LiveCall) {
    if (s.mode === 'barge') {
      await this.ari.request(s.node, 'POST', `/bridges/${call.bridge}/addChannel`, { channel: s.chan });
      await this.update(s);
      return;
    }
    if (!s.bridge) {
      s.bridge = `omni-mon-${s.id}`;
      await this.ari.request(s.node, 'POST', `/bridges/${s.bridge}`, { type: TALK_BRIDGE });
      await this.ari.request(s.node, 'POST', `/bridges/${s.bridge}/addChannel`, { channel: s.chan });
    }
    s.snoop = `omni-snp-${randomUUID()}`;
    if (!(await this.update(s))) return;
    await this.r.set(`v:mon:chan:${s.snoop}`, `n:${s.id}`, 'EX', TTL);
    // "spy both" ouve os dois lados do atendente; "whisper out" põe a voz do supervisor só no que o atendente escuta.
    await this.ari.request(s.node, 'POST', `/channels/${call.achan}/snoop/${s.snoop}`, {
      spy: 'both', whisper: s.mode === 'whisper' ? 'out' : 'none', app: config.voice.app, appArgs: `snoop,${s.id}`,
    });
  }

  /** O canal espião entrou na aplicação: vai para a ponte do supervisor. */
  async snoopEntered(id: string, chan: string) {
    const s = await this.get(id);
    if (!s || s.snoop !== chan) {
      await this.ari.quiet(s?.node ?? 0, 'DELETE', `/channels/${chan}`);
      return;
    }
    if (!(await this.ari.quiet(s.node, 'POST', `/bridges/${s.bridge}/addChannel`, { channel: chan }))) await this.end(id);
  }

  private async setMode(s: Session, call: LiveCall, mode: MonitorMode, ip: string) {
    if (s.mode === mode) return;
    const old = s.mode;
    s.mode = mode;
    if (s.connected) {
      const snoop = s.snoop;
      s.snoop = '';
      await this.update(s); // o fim do espião antigo não encerra a monitoria
      if (snoop) await this.ari.quiet(s.node, 'DELETE', `/channels/${snoop}`);
      if (old === 'barge') await this.ari.quiet(s.node, 'POST', `/bridges/${call.bridge}/removeChannel`, { channel: s.chan });
      if (mode === 'barge' && s.bridge) {
        await this.ari.quiet(s.node, 'POST', `/bridges/${s.bridge}/removeChannel`, { channel: s.chan });
        await this.ari.quiet(s.node, 'DELETE', `/bridges/${s.bridge}`);
        s.bridge = '';
      }
      await this.connect(s, call);
    } else {
      await this.update(s);
    }
    this.onChange?.(s.tenantId, s.userId);
    await this.log(s, 'voice.monitor_mode', { mode, agent: call.agent }, ip);
  }

  /** Um canal sumiu: se era de uma monitoria, trata aqui e devolve true. */
  async channelGone(chan: string): Promise<boolean> {
    const ref = await this.r.get(`v:mon:chan:${chan}`);
    if (!ref) return false;
    const [kind, id] = [ref.slice(0, 1), ref.slice(2)];
    const s = await this.get(id);
    if (s && (kind === 's' || s.snoop === chan)) await this.end(id);
    return true;
  }

  /** A chamada acabou (ou mudou de atendente): todos que monitoram saem. */
  async endForCall(callId: string) {
    for (const id of await this.r.smembers(`v:mon:call:${callId}`)) await this.end(id);
  }

  /** Asterisk reconectado: encerra o que ficou para trás (eventos podem ter se perdido). */
  async reconcile(node: number, exists: (channel: string) => Promise<boolean>) {
    for (const id of await this.r.smembers('v:mon:all')) {
      const s = await this.get(id);
      if (!s) { await this.r.srem('v:mon:all', id); continue; }
      if (s.node !== node) continue;
      const call = await this.store.getCall(s.callId);
      if (call?.status !== 'answered' || !(await exists(s.chan))) await this.end(id);
    }
  }

  async stop(user: AuthUser) {
    const s = await this.byUser(user.id);
    if (s) await this.end(s.id);
    return { ok: true };
  }

  private async end(id: string) {
    const s = await this.get(id);
    // Só um encerra (o fim de um canal chega mais de uma vez).
    if (!s || !(await this.r.del(`v:mon:${id}`))) return;
    await this.r.srem(`v:mon:call:${s.callId}`, id);
    await this.r.srem('v:mon:all', id);
    if ((await this.r.get(`v:mon:user:${s.userId}`)) === id) await this.r.del(`v:mon:user:${s.userId}`);
    if (s.snoop) await this.ari.quiet(s.node, 'DELETE', `/channels/${s.snoop}`);
    await this.ari.quiet(s.node, 'DELETE', `/channels/${s.chan}`);
    if (s.bridge) await this.ari.quiet(s.node, 'DELETE', `/bridges/${s.bridge}`);
    if (s.restore) {
      const state = await this.store.getAgent(s.userId);
      if (state?.status === 'paused' && state.reason === PAUSE_REASON) {
        await this.store.setAgent({ userId: s.userId, tenantId: s.tenantId }, 'available', { expect: ['paused'] });
      }
    }
    this.onChange?.(s.tenantId, s.userId);
    await this.log(s, 'voice.monitor_stop', { mode: s.mode });
  }

  private log(s: Session, action: string, meta: Record<string, unknown>, ip?: string) {
    return this.audit.log({ tenantId: s.tenantId, userId: s.userId, action, entity: 'voice_call', entityId: s.callId, meta, ip });
  }
}
