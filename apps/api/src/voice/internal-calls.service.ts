import { Injectable, Logger } from '@nestjs/common';
import { TranscriptionService } from '../ai/transcription.service.js';
import { AuditService } from '../audit/audit.service.js';
import { InjectRepository } from '@nestjs/typeorm';
import { randomUUID } from 'node:crypto';
import { In, IsNull, LessThan, Not, Repository } from 'typeorm';
import { isSupervisor, sel, type AuthUser } from '../common/types.js';
import { config } from '../config.js';
import { InternalCall, User } from '../entities/index.js';
import type { InternalCallStatus } from '../entities/internal-call.entity.js';
import { compactRecording } from '../media/audio/recording-audio.js';
import { MediaService } from '../media/media.service.js';
import { RealtimeService, rooms } from '../realtime/realtime.service.js';
import { AcdStore } from './acd.store.js';
import { TALK_BRIDGE, AriClient, RECORDING_COLLECT_MS, type AriChannel } from './ari.client.js';
import { AsteriskConfigService, userIdFromEndpoint } from './asterisk-config.service.js';

const MAX_RECORDING_BYTES = 200 * 1024 * 1024;
const DAY = 86_400;
/** Motivo da pausa automática enquanto o atendente fala com um colega (não recebe chamada da fila). */
export const INTERNAL_PAUSE = 'Em ligação interna';

/** Estado da ligação interna em andamento (Redis: sobrevive a reinício da API e serve a várias instâncias). */
interface LiveInternal {
  id: string;
  tenantId: string;
  node: number;
  from: string;
  to: string;
  /** Canal de quem ligou e do ramal chamado no Asterisk. */
  a: string;
  b: string;
  bridge: string;
  status: 'ringing' | 'answered';
  started: number;
  answered: number;
  /** O atendente estava livre na fila antes da ligação (volta a ficar livre no fim). */
  pausedA: boolean;
  pausedB: boolean;
}

/**
 * Ligações entre ramais. O plano de discagem manda o número discado para a central (Stasis "int"); ela confere que
 * o ramal é da mesma empresa, chama o colega, junta os dois numa ponte e grava, como as chamadas de clientes.
 * A gravação fica cifrada e o registro vai para o histórico de telefonia ("Ligações internas").
 */
@Injectable()
export class InternalCallsService {
  private readonly logger = new Logger(InternalCallsService.name);

  constructor(
    private readonly ari: AriClient,
    private readonly store: AcdStore,
    private readonly asteriskConfig: AsteriskConfigService,
    private readonly media: MediaService,
    private readonly audit: AuditService,
    private readonly realtime: RealtimeService,
    private readonly transcription: TranscriptionService,
    @InjectRepository(User) private readonly users: Repository<User>,
    @InjectRepository(InternalCall) private readonly calls: Repository<InternalCall>,
  ) {}

  private get r() {
    return this.store.r;
  }

  private async get(id: string): Promise<LiveInternal | null> {
    const h = await this.r.hgetall(`v:int:${id}`);
    if (!h.id) return null;
    return {
      ...(h as unknown as LiveInternal), node: Number(h.node), started: Number(h.started), answered: Number(h.answered),
      pausedA: h.pausedA === '1', pausedB: h.pausedB === '1',
    };
  }

  private async patch(id: string, p: Record<string, string | number>) {
    await this.r.hset(`v:int:${id}`, Object.fromEntries(Object.entries(p).map(([k, v]) => [k, String(v)])));
  }

  /** Canal ARI → id da ligação interna (ou null se o canal não é de uma). */
  async byChannel(chanId: string): Promise<string | null> {
    const v = await this.r.get(`v:chan:${chanId}`);
    return v?.startsWith('i:') ? v.slice(2) : null;
  }

  // ---------------- Início ----------------

  /** Ramal discou um número interno (StasisStart "int,<número>"). */
  async start(node: number, chan: AriChannel, dialed: string) {
    const endpoint = /^PJSIP\/(.+)-[0-9a-f]+$/.exec(chan.name)?.[1] ?? '';
    const fromId = userIdFromEndpoint(endpoint);
    const caller = fromId ? await this.users.findOneBy({ id: fromId, active: true }) : null;
    if (!caller) {
      await this.ari.quiet(node, 'DELETE', `/channels/${chan.id}`, { reason_code: '21' });
      return;
    }
    const numbers = await this.asteriskConfig.extensions(caller.tenantId);
    const toId = [...numbers].find(([, n]) => n === dialed)?.[0];
    const callee = toId ? await this.users.findOneBy({ id: toId, tenantId: caller.tenantId, active: true }) : null;
    // Número inexistente, de outra empresa, de usuário desativado ou o próprio ramal.
    if (!callee || callee.id === caller.id) {
      await this.ari.quiet(node, 'DELETE', `/channels/${chan.id}`, { reason_code: '1' });
      return;
    }
    const id = randomUUID();
    const now = Date.now();
    const base = { tenantId: caller.tenantId, fromUserId: caller.id, toUserId: callee.id, fromExt: numbers.get(caller.id) ?? '', toExt: dialed, startedAt: new Date(now) };

    // Colega numa chamada (da fila ou interna): ocupado.
    const busy = await this.store.getAgent(callee.id);
    if ((busy && ['ringing', 'oncall'].includes(busy.status)) || (await this.r.exists(`v:intbusy:${callee.id}`))) {
      await this.calls.insert({ id, ...base, status: 'busy', endedAt: new Date(now), hangupCause: 'ramal ocupado' });
      await this.ari.quiet(node, 'DELETE', `/channels/${chan.id}`, { reason_code: '17' });
      return;
    }

    const live: LiveInternal = {
      id, tenantId: caller.tenantId, node, from: caller.id, to: callee.id, a: chan.id, b: `omni-i-${randomUUID()}`, bridge: `omni-ib-${id}`,
      status: 'ringing', started: now, answered: 0, pausedA: false, pausedB: false,
    };
    // Quem está livre na fila sai dela durante a ligação (não recebe cliente no meio da conversa).
    live.pausedA = await this.store.setAgent({ userId: caller.id, tenantId: caller.tenantId }, 'paused', { reason: INTERNAL_PAUSE, expect: ['available'] });
    live.pausedB = await this.store.setAgent({ userId: callee.id, tenantId: caller.tenantId }, 'paused', { reason: INTERNAL_PAUSE, expect: ['available'] });
    await this.r.multi()
      .hset(`v:int:${id}`, Object.fromEntries(Object.entries(live).map(([k, v]) => [k, typeof v === 'boolean' ? (v ? '1' : '0') : String(v)])))
      .expire(`v:int:${id}`, DAY)
      .set(`v:chan:${live.a}`, `i:${id}`, 'EX', DAY)
      .set(`v:chan:${live.b}`, `i:${id}`, 'EX', DAY)
      .set(`v:intbusy:${live.from}`, id, 'EX', DAY)
      .set(`v:intbusy:${live.to}`, id, 'EX', DAY)
      .exec();
    await this.calls.insert({ id, ...base, status: 'ringing' });
    this.notify(live);

    await this.ari.quiet(node, 'POST', `/channels/${live.a}/ring`);
    try {
      await this.ari.request(node, 'POST', `/channels/${live.b}`, {
        endpoint: await this.asteriskConfig.dialFor(callee.id), app: config.voice.app, appArgs: `intb,${id}`,
        timeout: 30, callerId: `"${caller.name.replace(/["<>]/g, '').slice(0, 60)}" <${base.fromExt}>`,
      });
    } catch (err) {
      this.logger.warn(`Ligação interna ${id}: ramal ${dialed} fora do ar: ${(err as Error).message}`);
      await this.finish(id, 'failed', 'ramal fora do ar');
    }
  }

  /** O colega atendeu (StasisStart "intb,<id>"): ponte entre os dois e gravação. */
  async answered(chanId: string, id: string) {
    const call = await this.get(id);
    if (!call || call.status !== 'ringing' || call.b !== chanId) {
      await this.ari.quiet(call?.node ?? 0, 'DELETE', `/channels/${chanId}`);
      return;
    }
    try {
      await this.ari.quiet(call.node, 'DELETE', `/channels/${call.a}/ring`);
      await this.ari.request(call.node, 'POST', `/channels/${call.a}/answer`);
      await this.ari.request(call.node, 'POST', `/bridges/${call.bridge}`, { type: TALK_BRIDGE, name: `int-${id}` });
      await this.ari.request(call.node, 'POST', `/bridges/${call.bridge}/addChannel`, { channel: `${call.a},${call.b}` });
    } catch (err) {
      this.logger.warn(`Ligação interna ${id}: falha ao conectar: ${(err as Error).message}`);
      return this.finish(id, 'failed', 'falha na central');
    }
    // Buffer de variação nos dois lados (internet entre navegador e central).
    for (const c of [call.a, call.b]) await this.ari.quiet(call.node, 'POST', `/channels/${c}/variable`, { variable: 'JITTERBUFFER(adaptive)', value: 'default' });
    if (config.voice.recordInternal) {
      try {
        await this.ari.request(call.node, 'POST', `/bridges/${call.bridge}/record`, {
          name: `omni_i_${id.replace(/-/g, '')}`, format: 'wav', ifExists: 'overwrite', beep: false, terminateOn: 'none',
        });
      } catch (err) {
        this.logger.warn(`Não foi possível gravar a ligação interna ${id}: ${(err as Error).message}`);
      }
    }
    const now = Date.now();
    await this.patch(id, { status: 'answered', answered: now });
    await this.calls.update(id, { status: 'answered', answeredAt: new Date(now) });
    this.notify({ ...call, status: 'answered', answered: now });
  }

  /** Um dos lados desligou (ou o ramal chamado não atendeu / recusou). */
  async channelGone(id: string, cause: number) {
    const call = await this.get(id);
    if (!call) return;
    if (call.status === 'answered') return this.finish(id, 'completed', 'desligada');
    // Ainda tocando: o ramal chamado recusou/não atendeu, ou quem ligou desistiu.
    return this.finish(id, cause === 17 ? 'busy' : 'unanswered', cause === 17 ? 'ramal ocupado' : 'não atendida');
  }

  /** Encerra uma vez só: desliga o que sobrou, devolve os atendentes à fila e fecha o registro. */
  private async finish(id: string, status: InternalCallStatus, cause: string) {
    if ((await this.r.hsetnx(`v:int:${id}`, 'ended', '1')) !== 1) return;
    const call = await this.get(id);
    if (!call) return;
    for (const c of [call.a, call.b]) await this.ari.quiet(call.node, 'DELETE', `/channels/${c}`);
    await this.ari.quiet(call.node, 'DELETE', `/bridges/${call.bridge}`);
    await this.r.multi().del(`v:chan:${call.a}`).del(`v:chan:${call.b}`).expire(`v:int:${id}`, 600).exec();
    // Só libera o "ocupado" se ainda for desta ligação.
    for (const u of [call.from, call.to]) await this.r.eval("if redis.call('get', KEYS[1]) == ARGV[1] then return redis.call('del', KEYS[1]) end return 0", 1, `v:intbusy:${u}`, id);
    for (const [userId, paused] of [[call.from, call.pausedA], [call.to, call.pausedB]] as const) {
      const a = await this.store.getAgent(userId);
      if (paused && a?.status === 'paused' && a.reason === INTERNAL_PAUSE) {
        await this.store.setAgent({ userId, tenantId: call.tenantId }, 'available', { endedCall: true, expect: ['paused'] });
      }
    }
    const now = Date.now();
    await this.calls.update(id, {
      status, endedAt: new Date(now), hangupCause: cause,
      talkSeconds: call.status === 'answered' && call.answered ? Math.round((now - call.answered) / 1000) : null,
    });
    this.notify({ ...call, status: call.status }, true);
    this.collectRecording(call.node, id);
  }

  /** Busca a gravação da ligação que acabou, sem depender do aviso de "gravação pronta" do Asterisk. */
  private collectRecording(node: number, id: string) {
    const name = `omni_i_${id.replaceAll('-', '')}`;
    setTimeout(() => void (async () => {
      if (!(await this.ari.quiet(node, 'GET', `/recordings/stored/${name}`))) return;
      if (!(await this.ari.quiet(node, 'GET', `/recordings/live/${name}`))) await this.saveRecording(node, name);
    })().catch((e) => this.logger.warn(`Gravação ${name}: ${(e as Error).message}`)), RECORDING_COLLECT_MS).unref();
  }

  /** Apaga as gravações entre ramais mais antigas que o prazo. A ligação continua no histórico. */
  async purgeRecordings(tenantId: string, cutoff: Date, days: number) {
    const old = await this.calls.find({ where: { tenantId, recordingMediaId: Not(IsNull()), startedAt: LessThan(cutoff) }, take: 500 });
    for (const call of old) {
      const media = await this.media.find(call.recordingMediaId!);
      if (media) await this.media.remove(media);
      await this.calls.update(call.id, { recordingMediaId: null });
    }
    if (old.length) await this.audit.log({ tenantId, userId: null, action: 'voice.recordings_purged', entity: 'internal_call', meta: { calls: old.length, days } });
    return old.length;
  }

  /** Gravação pronta: guarda cifrada (como as das chamadas de clientes) e apaga do Asterisk. */
  async saveRecording(node: number, name: string) {
    const m = /^omni_i_([0-9a-f]{32})$/.exec(name);
    if (!m) return;
    const h = m[1]!;
    const id = `${h.slice(0, 8)}-${h.slice(8, 12)}-${h.slice(12, 16)}-${h.slice(16, 20)}-${h.slice(20)}`;
    // O aviso do Asterisk e a busca no fim da ligação podem chegar juntos: só um salva.
    const unlock = await this.store.lock(`rec:${name}`, 120_000);
    if (!unlock) return;
    try {
      const call = await this.calls.findOneBy({ id });
      if (!call) return;
      if (call.recordingMediaId) { // já salva (só faltou apagar do Asterisk)
        await this.ari.quiet(node, 'DELETE', `/recordings/stored/${name}`);
        return;
      }
      const file = await this.ari.request<Buffer>(node, 'GET', `/recordings/stored/${name}/file`);
      if (!Buffer.isBuffer(file) || file.length < 44) throw new Error('arquivo vazio');
      // Sem conversa de cliente: o anexo fica ligado à própria ligação interna.
      const audio = await compactRecording(file);
      const { media } = await this.media.save(
        { tenantId: call.tenantId, conversationId: call.id, buffer: audio.buffer, mimeType: audio.mimeType, fileName: `ramal-${call.fromExt}-para-${call.toExt}-${call.startedAt.toISOString().slice(0, 10)}.${audio.ext}` },
        undefined, MAX_RECORDING_BYTES, 'recording',
      );
      await this.calls.update(call.id, { recordingMediaId: media.id });
      void this.transcription.enqueue(media.id, 'call').catch(() => undefined);
      await this.ari.quiet(node, 'DELETE', `/recordings/stored/${name}`);
    } catch (err) {
      this.logger.error(`Gravação ${name} não foi salva (continua no Asterisk): ${(err as Error).message}`);
    } finally {
      await unlock();
    }
  }

  /** Ligação interna que ficou no Redis mas cujos canais já não existem (central reiniciou). */
  async reconcile(node: number, exists: (id: string) => Promise<boolean>) {
    let cursor = '0';
    do {
      const [next, keys] = await this.r.scan(cursor, 'MATCH', 'v:int:*', 'COUNT', 200);
      cursor = next;
      for (const k of keys) {
        const call = await this.get(k.slice(6));
        if (!call || call.node !== node) continue;
        if ((await this.r.hget(k, 'ended')) === '1') continue;
        if (!(await exists(call.a))) await this.channelGone(call.id, 16);
      }
    } while (cursor !== '0');
  }

  private notify(call: LiveInternal, ended = false) {
    const payload = { id: call.id, status: ended ? 'ended' : call.status, from: call.from, to: call.to };
    this.realtime.toAgents([rooms.user(call.from), rooms.user(call.to)], 'voice_internal', payload);
  }

  // ---------------- Histórico ----------------

  /** Ligações internas: supervisor vê as da empresa; atendente, as que fez ou recebeu. */
  async history(user: AuthUser, limit = 100) {
    const take = Math.min(Math.max(limit, 1), 500);
    const where = isSupervisor(user)
      ? [{ tenantId: user.tenantId }]
      : [{ tenantId: user.tenantId, fromUserId: user.id }, { tenantId: user.tenantId, toUserId: user.id }];
    const rows = await this.calls.find({ where, order: { startedAt: 'DESC' }, take });
    const ids = [...new Set(rows.flatMap((r) => [r.fromUserId, r.toUserId]))];
    const names = new Map((ids.length ? await this.users.find({ where: { id: In(ids) }, select: sel<User>('id', 'name') }) : []).map((u) => [u.id, u.name]));
    const media = await this.media.describe(rows.map((r) => r.recordingMediaId));
    return rows.map((r) => ({
      id: r.id, status: r.status, fromExt: r.fromExt, toExt: r.toExt,
      fromUserId: r.fromUserId, toUserId: r.toUserId, fromName: names.get(r.fromUserId) ?? '', toName: names.get(r.toUserId) ?? '',
      startedAt: r.startedAt, answeredAt: r.answeredAt, endedAt: r.endedAt, talkSeconds: r.talkSeconds, hangupCause: r.hangupCause,
      recording: r.recordingMediaId ? media.get(r.recordingMediaId) ?? null : null,
    }));
  }
}
