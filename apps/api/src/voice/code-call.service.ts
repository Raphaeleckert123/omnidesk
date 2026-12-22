import { BadRequestException, ConflictException, Injectable, Logger, NotFoundException } from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { randomUUID } from 'node:crypto';
import { Repository } from 'typeorm';
import { AuditService } from '../audit/audit.service.js';
import { RedisService } from '../common/redis.service.js';
import { sel, type AuthUser } from '../common/types.js';
import { config } from '../config.js';
import { Channel } from '../entities/index.js';
import { RealtimeService, rooms } from '../realtime/realtime.service.js';
import { AcdStore } from './acd.store.js';
import { TALK_BRIDGE, AriClient, type AriChannel } from './ari.client.js';
import { AsteriskConfigService } from './asterisk-config.service.js';

/** Nome das gravações destas ligações no Asterisk (nunca vão para o histórico nem para o armazenamento de mídia). */
export const CODE_PREFIX = 'omni_code_';
const KEEP_SECONDS = 3600; // o áudio some em 1 hora
const RING_SECONDS = 20;
const MAX_RECORD_SECONDS = 90;
const PAUSE_REASON = 'Código de acesso';

interface Armed { tenantId: string; userId: string; userName: string; until: number }

interface Capture {
  id: string;
  tenantId: string;
  channelId: string;
  line: string;
  from: string;
  at: number;
  userId: string;
  node: number;
  /** Canal de quem ligou. */
  chan: string;
  /** Ramal do administrador, quando ele é chamado. */
  achan: string;
  bridge: string;
  /** ringing = tocando no administrador; talking = ele atendeu; recording = só gravando. */
  status: 'ringing' | 'talking' | 'recording' | 'saving' | 'ready' | 'failed';
  duration: number;
  /** O administrador estava disponível na fila e volta a ficar ao terminar. */
  restore: boolean;
}

/**
 * Receber uma ligação com código de acesso (verificação do WhatsApp, banco etc.): por alguns minutos, a próxima
 * ligação da linha não passa pela URA, pela IA nem pela fila. Vai direto para o ramal do administrador que pediu;
 * sem ramal conectado (ou sem atender), a central atende e grava. O código dá acesso a contas da empresa, então:
 * só quem tem a permissão `voice.code`, áudio guardado apenas em memória e apagado em 1 hora, tudo na auditoria.
 */
@Injectable()
export class CodeCallService {
  private readonly logger = new Logger(CodeCallService.name);
  /** Avisado quando o estado do atendente muda (entrou/saiu da pausa automática). */
  onAgent?: (tenantId: string, userId: string) => void;

  constructor(
    @InjectRepository(Channel) private readonly channels: Repository<Channel>,
    private readonly redis: RedisService,
    private readonly store: AcdStore,
    private readonly ari: AriClient,
    private readonly audit: AuditService,
    private readonly realtime: RealtimeService,
    private readonly asteriskConfig: AsteriskConfigService,
  ) {}

  private get r() { return this.redis.client; }

  private readonly queue = new Map<string, Promise<unknown>>();

  /** Um evento por vez para cada ligação (o fim do canal e o fim da gravação chegam juntos). */
  private serial<T>(id: string, fn: () => Promise<T>): Promise<T> {
    const next = (this.queue.get(id) ?? Promise.resolve()).catch(() => undefined).then(fn);
    this.queue.set(id, next);
    void next.catch(() => undefined).finally(() => { if (this.queue.get(id) === next) this.queue.delete(id); });
    return next;
  }

  private async capture(id: string): Promise<Capture | null> {
    const raw = await this.r.get(`v:code:cap:${id}`);
    return raw ? (JSON.parse(raw) as Capture) : null;
  }

  private async save(c: Capture) {
    await this.r.set(`v:code:cap:${c.id}`, JSON.stringify(c), 'EX', KEEP_SECONDS);
    // Só quem pediu é avisado; a tela busca os detalhes pela API.
    this.realtime.toAgents([rooms.user(c.userId)], 'voice_code', { id: c.id });
  }

  private async lines(tenantId: string) {
    const all = await this.channels.find({ where: { tenantId, type: 'voice', active: true }, select: sel<Channel>('id', 'name', 'settings'), order: { createdAt: 'ASC' } });
    return all.filter((c) => !!c.settings?.trunk?.host); // interfone não recebe ligação de fora
  }

  async status(user: AuthUser) {
    const lines = await this.lines(user.tenantId);
    const armed = await Promise.all(lines.map(async (l) => {
      const raw = await this.r.get(`v:code:arm:${l.id}`);
      const a = raw ? (JSON.parse(raw) as Armed) : null;
      return { channelId: l.id, name: l.name, armed: a ? { until: a.until, byName: a.userName, mine: a.userId === user.id } : null };
    }));
    const ids = await this.r.zrevrange(`v:code:caps:${user.tenantId}`, 0, 9);
    const captures: unknown[] = [];
    for (const id of ids) {
      const c = await this.capture(id);
      if (!c) { await this.r.zrem(`v:code:caps:${user.tenantId}`, id); continue; }
      captures.push({ id: c.id, line: c.line, from: c.from, at: c.at, status: c.status, durationSeconds: c.duration, mine: c.userId === user.id, expiresAt: c.at + KEEP_SECONDS * 1000 });
    }
    return { lines: armed, captures };
  }

  async arm(user: AuthUser, channelId: string, minutes: number, ip: string) {
    if (!this.ari.enabled) throw new NotFoundException('PABX não configurado neste servidor');
    if (!(await this.lines(user.tenantId)).some((l) => l.id === channelId)) throw new NotFoundException('Linha não encontrada');
    const value: Armed = { tenantId: user.tenantId, userId: user.id, userName: user.name, until: Date.now() + minutes * 60_000 };
    const raw = await this.r.get(`v:code:arm:${channelId}`);
    const other = raw ? (JSON.parse(raw) as Armed) : null;
    if (other && other.userId !== user.id) throw new ConflictException(`${other.userName} já está esperando um código nesta linha`);
    await this.r.set(`v:code:arm:${channelId}`, JSON.stringify(value), 'EX', minutes * 60);
    await this.audit.log({ tenantId: user.tenantId, userId: user.id, action: 'voice.code_arm', entity: 'channel', entityId: channelId, meta: { minutes }, ip });
    return this.status(user);
  }

  async disarm(user: AuthUser, channelId: string, ip: string) {
    if (!(await this.lines(user.tenantId)).some((l) => l.id === channelId)) throw new NotFoundException('Linha não encontrada');
    if (await this.r.del(`v:code:arm:${channelId}`)) {
      await this.audit.log({ tenantId: user.tenantId, userId: user.id, action: 'voice.code_cancel', entity: 'channel', entityId: channelId, ip });
    }
    return this.status(user);
  }

  private async owned(user: AuthUser, id: string) {
    const c = await this.capture(id);
    if (!c || c.tenantId !== user.tenantId) throw new NotFoundException('Ligação não encontrada (o áudio some depois de 1 hora)');
    return c;
  }

  async audio(user: AuthUser, id: string, ip: string): Promise<Buffer> {
    await this.owned(user, id);
    const file = await this.r.getBuffer(`v:code:audio:${id}`);
    if (!file) throw new NotFoundException('Sem áudio para esta ligação');
    await this.audit.log({ tenantId: user.tenantId, userId: user.id, action: 'voice.code_listen', entity: 'channel', entityId: id, ip });
    return file;
  }

  async remove(user: AuthUser, id: string, ip: string) {
    const c = await this.owned(user, id);
    if (c.status === 'ringing' || c.status === 'talking' || c.status === 'recording') throw new ConflictException('A ligação ainda está em andamento');
    await this.r.multi().del(`v:code:cap:${id}`, `v:code:audio:${id}`).zrem(`v:code:caps:${c.tenantId}`, id).exec();
    await this.audit.log({ tenantId: c.tenantId, userId: user.id, action: 'voice.code_delete', entity: 'channel', entityId: id, ip });
    return this.status(user);
  }

  /** Há alguém esperando código nesta linha? Consome o pedido (vale para uma ligação só). */
  async take(channelId: string): Promise<Armed | null> {
    const raw = await this.r.getdel(`v:code:arm:${channelId}`);
    return raw ? (JSON.parse(raw) as Armed) : null;
  }

  private async online(node: number, userId: string) {
    try {
      const ep = await this.ari.request<{ state?: string }>(node, 'GET', `/endpoints/PJSIP/${await this.asteriskConfig.endpointFor(userId)}`);
      return ep.state === 'online';
    } catch {
      return false;
    }
  }

  async start(armed: Armed, channel: Channel, node: number, chan: AriChannel, from: string) {
    const c: Capture = {
      id: randomUUID(), tenantId: armed.tenantId, channelId: channel.id, line: channel.name, from, at: Date.now(), userId: armed.userId,
      node, chan: chan.id, achan: '', bridge: '', status: 'ringing', duration: 0, restore: false,
    };
    // Na mesma fila dos desligamentos: se quem ligou desistir agora, isso só é tratado com a captura já montada.
    return this.serial(c.id, () => this.open(c, node));
  }

  private async open(c: Capture, node: number) {
    // Os dados entram junto com a lista: uma consulta no meio não pode achar um item sem dados (e apagá-lo).
    await this.r.multi()
      .set(`v:code:cap:${c.id}`, JSON.stringify(c), 'EX', KEEP_SECONDS)
      .set(`v:code:chan:${c.chan}`, `c:${c.id}`, 'EX', KEEP_SECONDS)
      .zadd(`v:code:caps:${c.tenantId}`, c.at, c.id)
      .expire(`v:code:caps:${c.tenantId}`, KEEP_SECONDS)
      .exec();
    await this.audit.log({ tenantId: c.tenantId, userId: c.userId, action: 'voice.code_received', entity: 'channel', entityId: c.channelId, meta: { from: c.from } });

    const state = await this.store.getAgent(c.userId);
    const busy = state && ['ringing', 'oncall'].includes(state.status);
    if (busy || !(await this.online(node, c.userId))) return this.record(c);

    if (state?.status === 'available') {
      c.restore = !!(await this.store.setAgent({ userId: c.userId, tenantId: c.tenantId }, 'paused', { reason: PAUSE_REASON, expect: ['available'] }));
      if (c.restore) this.onAgent?.(c.tenantId, c.userId);
    }
    c.achan = `omni-code-${c.id}`;
    await this.r.set(`v:code:chan:${c.achan}`, `a:${c.id}`, 'EX', KEEP_SECONDS);
    await this.save(c);
    // Quem ligou ouve chamar; só é atendido quando houver alguém (ou a gravação) para ouvir o código.
    await this.ari.quiet(node, 'POST', `/channels/${c.chan}/ring`);
    try {
      await this.ari.request(node, 'POST', `/channels/${c.achan}`, {
        endpoint: await this.asteriskConfig.dialFor(c.userId), app: config.voice.app, appArgs: `code,${c.id}`,
        timeout: RING_SECONDS, callerId: `"Código de acesso" <${c.from.replace(/[^0-9+]/g, '') || '0'}>`,
      });
    } catch (err) {
      this.logger.warn(`Código de acesso: ramal não tocou (${(err as Error).message}); gravando`);
      return this.record(c);
    }
  }

  /** Atende e grava quem ligou, sem ninguém na linha. */
  private async record(c: Capture) {
    c.status = 'recording';
    c.achan = '';
    await this.save(c);
    try {
      await this.ari.request(c.node, 'POST', `/channels/${c.chan}/answer`);
      await this.ari.request(c.node, 'POST', `/channels/${c.chan}/record`, {
        name: this.recordingName(c.id), format: 'wav', maxDurationSeconds: MAX_RECORD_SECONDS, ifExists: 'overwrite', beep: false,
      });
    } catch (err) {
      this.logger.warn(`Código de acesso: não foi possível gravar: ${(err as Error).message}`);
      await this.fail(c);
    }
  }

  private recordingName(id: string) {
    return `${CODE_PREFIX}${id.replace(/-/g, '')}`;
  }

  /** O administrador atendeu: junta os dois numa ponte e grava, para poder ouvir de novo. */
  answered(id: string, achan: string) {
    return this.serial(id, () => this.connect(id, achan));
  }

  private async connect(id: string, achan: string) {
    const c = await this.capture(id);
    if (!c || c.achan !== achan || c.status !== 'ringing') {
      await this.ari.quiet(c?.node ?? 0, 'DELETE', `/channels/${achan}`);
      return;
    }
    c.status = 'talking';
    c.bridge = `omni-code-${c.id}`;
    await this.save(c);
    try {
      await this.ari.request(c.node, 'POST', `/channels/${c.chan}/answer`);
      await this.ari.request(c.node, 'POST', `/bridges/${c.bridge}`, { type: TALK_BRIDGE });
      await this.ari.request(c.node, 'POST', `/bridges/${c.bridge}/record`, {
        name: this.recordingName(c.id), format: 'wav', maxDurationSeconds: MAX_RECORD_SECONDS, ifExists: 'overwrite', beep: false,
      });
      await this.ari.request(c.node, 'POST', `/bridges/${c.bridge}/addChannel`, { channel: `${c.chan},${achan}` });
    } catch (err) {
      this.logger.warn(`Código de acesso: não conectou: ${(err as Error).message}`);
      await this.fail(c);
    }
  }

  /** Um canal sumiu: se era destas ligações, trata aqui e devolve true. */
  async channelGone(chan: string): Promise<boolean> {
    const ref = await this.r.get(`v:code:chan:${chan}`);
    if (!ref) return false;
    const [leg, id] = [ref.slice(0, 1), ref.slice(2)];
    await this.serial(id, () => this.legGone(id, leg, chan));
    return true;
  }

  private async legGone(id: string, leg: string, chan: string) {
    const c = await this.capture(id);
    if (!c) return;
    if (leg === 'a') {
      if (c.achan !== chan) return;
      // Não atendeu (ou recusou): a central grava. Desligou depois de atender: encerra a ligação.
      if (c.status === 'ringing') await this.record(c);
      else if (c.status === 'talking') await this.hangup(c);
      return;
    }
    if (c.status === 'ringing' || c.status === 'talking' || c.status === 'recording') await this.hangup(c);
  }

  /** Encerra a ligação. O áudio chega depois, no fim da gravação. */
  private async hangup(c: Capture) {
    if (!(await this.r.set(`v:code:end:${c.id}`, '1', 'EX', KEEP_SECONDS, 'NX'))) return;
    const talked = c.status !== 'ringing';
    c.status = talked ? 'saving' : 'failed'; // desistiu antes de alguém atender: não há o que ouvir
    await this.save(c);
    if (c.bridge) await this.ari.quiet(c.node, 'DELETE', `/bridges/${c.bridge}`);
    if (c.achan) await this.ari.quiet(c.node, 'DELETE', `/channels/${c.achan}`);
    await this.ari.quiet(c.node, 'DELETE', `/channels/${c.chan}`);
    await this.release(c);
  }

  private async fail(c: Capture) {
    await this.hangup({ ...c, status: 'ringing' });
  }

  private async release(c: Capture) {
    if (!c.restore) return;
    const state = await this.store.getAgent(c.userId);
    if (state?.status === 'paused' && state.reason === PAUSE_REASON) {
      await this.store.setAgent({ userId: c.userId, tenantId: c.tenantId }, 'available', { expect: ['paused'] });
      this.onAgent?.(c.tenantId, c.userId);
    }
  }

  /** Asterisk reconectado: encerra o que ficou para trás e não deixa gravação de código no disco. */
  async reconcile(node: number, exists: (channel: string) => Promise<boolean>) {
    const stored = await this.ari.request<{ name: string }[]>(node, 'GET', '/recordings/stored').catch(() => []);
    for (const rec of Array.isArray(stored) ? stored : []) {
      if (rec.name.startsWith(CODE_PREFIX)) await this.saveRecording(node, rec.name, 0);
    }
    for (const key of await this.r.keys('v:code:caps:*')) {
      for (const id of await this.r.zrange(key, 0, -1)) {
        await this.serial(id, async () => {
          const c = await this.capture(id);
          if (c && c.node === node && (c.status === 'ringing' || c.status === 'talking' || c.status === 'recording') && !(await exists(c.chan))) await this.hangup(c);
        });
      }
    }
  }

  /** Fim da gravação: traz o áudio para a memória e apaga do Asterisk (não fica em disco). */
  async saveRecording(node: number, name: string, duration: number) {
    const h = new RegExp(`^${CODE_PREFIX}([0-9a-f]{32})$`).exec(name)?.[1];
    if (!h) return;
    const id = `${h.slice(0, 8)}-${h.slice(8, 12)}-${h.slice(12, 16)}-${h.slice(16, 20)}-${h.slice(20)}`;
    await this.serial(id, () => this.keepAudio(node, name, id, duration));
  }

  private async keepAudio(node: number, name: string, id: string, duration: number) {
    const c = await this.capture(id);
    try {
      if (!c) return;
      const file = await this.ari.request<Buffer>(node, 'GET', `/recordings/stored/${name}/file`);
      if (!Buffer.isBuffer(file) || file.length <= 44) throw new Error('gravação vazia');
      await this.r.set(`v:code:audio:${id}`, file, 'EX', KEEP_SECONDS);
      // Chegou ao tempo máximo com a ligação ainda no ar: encerra.
      if (c.status === 'recording' || c.status === 'talking') await this.hangup(c);
      const fresh = (await this.capture(id)) ?? c;
      await this.save({ ...fresh, status: 'ready', duration: Math.max(0, Math.round(duration)) });
    } catch (err) {
      this.logger.warn(`Código de acesso: áudio não foi salvo: ${(err as Error).message}`);
      if (c) await this.save({ ...((await this.capture(id)) ?? c), status: 'failed' });
    } finally {
      await this.ari.quiet(node, 'DELETE', `/recordings/stored/${name}`);
    }
  }
}
