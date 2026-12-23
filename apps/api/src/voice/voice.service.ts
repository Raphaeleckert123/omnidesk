import { BadRequestException, ConflictException, ForbiddenException, HttpException, HttpStatus, Injectable, Logger, NotFoundException, OnApplicationBootstrap, OnApplicationShutdown } from '@nestjs/common';
import { TranscriptionService } from '../ai/transcription.service.js';
import { InjectRepository } from '@nestjs/typeorm';
import { randomUUID } from 'node:crypto';
import { access } from 'node:fs/promises';
import { join } from 'node:path';
import { In, IsNull, LessThan, LessThanOrEqual, MoreThanOrEqual, Not, Repository } from 'typeorm';
import { AuditService } from '../audit/audit.service.js';
import { isOpen } from '../common/business-hours.js';
import { isSupervisor, type AuthUser } from '../common/types.js';
import { config } from '../config.js';
import { MessagingService } from '../conversations/messaging.service.js';
import { Channel, Contact, Conversation, Customer, Department, DepartmentMember, Message, Tenant, User, VoiceCall, VoiceCallback } from '../entities/index.js';
import type { OverflowAction } from '../entities/voice-queue.entity.js';
import { VoiceQueuesService, type QueueRuntime } from './queues.service.js';
import { VoiceMetricsService } from './voice-metrics.service.js';
import { VoiceMonitorService, type MonitorMode } from './monitor.service.js';
import { CODE_PREFIX, CodeCallService } from './code-call.service.js';
import type { CallStatus } from '../entities/voice-call.entity.js';
import type { VoiceSettings } from '../entities/channel.entity.js';
import { compactRecording } from '../media/audio/recording-audio.js';
import { MediaService } from '../media/media.service.js';
import { RealtimeService, rooms } from '../realtime/realtime.service.js';
import { CustomersService } from '../customers/customers.service.js';
import { cleanDocument, maskDocument } from '../common/documents.js';
import { InternalCallsService } from './internal-calls.service.js';
import { callerIdParts, pickNumber, shownFrom } from './caller-number.js';
import { DeskWatchService } from './desk-watch.service.js';
import { VoiceReportsService } from './voice-reports.service.js';
import { AcdStore, queueScore, type AgentState, type AgentVoiceStatus, type LiveCall } from './acd.store.js';
import { TALK_BRIDGE, AriClient, AriError, type AriChannel, type AriEvent, RECORDING_COLLECT_MS } from './ari.client.js';
import { agentEndpoint, agentSipPassword, AsteriskConfigService, kamailioCredentials, channelIdFromEndpoint, deskUserId, intercomEndpoint, intercomSipPassword, trunkEndpoint } from './asterisk-config.service.js';
import { checkAllowed, dialString, failureText, NumberError, numberVariants, outboundRules, parseNumber, OPERATOR_FAILURES, type Dialing } from './outbound.js';
import { promptPath, queueSounds, type PromptName, type QueuePromptName, installDefaultSounds, recordingNotice } from './prompts.js';
import { TenantStatusService } from '../common/tenant-status.service.js';

/** Segundos para digitar o documento (renova a cada tecla). */
const DOC_SECONDS = 10;
const DEFAULTS = { ivrTimeoutSeconds: 6, maxWaitSeconds: 600, wrapUpSeconds: 10, ringSeconds: 20, record: true } as const;
/** Gravações de chamada podem ser longas: WAV 8 kHz ≈ 58 MB por hora. */
const MAX_RECORDING_BYTES = 300 * 1024 * 1024;
/** Máximo de filas por onde uma chamada pode passar (transbordo em cadeia). */
const MAX_HOPS = 6;
/** Tentativas de um retorno antes de desistir. */
const CALLBACK_ATTEMPTS = 3;
const CALLBACK_RETRY_MS = Number(process.env.VOIP_CALLBACK_RETRY_MS) || 10 * 60_000;
/** De quanto em quanto tempo se mede a qualidade do áudio das chamadas em conversa. */
const QUALITY_MS = Math.max(1_000, Number(process.env.VOIP_QUALITY_MS) || 10_000);
/** Há quanto tempo uma gravação precisa estar parada no Asterisk para ser considerada esquecida. */
const ORPHAN_MS = Number(process.env.VOIP_ORPHAN_MS) || 10 * 60_000;
/** Prazo para teclar a nota da pesquisa depois da pergunta. */
const SURVEY_SECONDS = 10;
type OverflowReason = 'timeout' | 'full' | 'empty' | 'closed';
const OVERFLOW_LABEL: Record<OverflowReason, string> = {
  timeout: 'Tempo de espera esgotado', full: 'Fila cheia', empty: 'Ninguém logado na fila', closed: 'Fila fora do horário',
};

const fmtDuration = (s: number) => (s >= 60 ? `${Math.floor(s / 60)}min ${String(s % 60).padStart(2, '0')}s` : `${s}s`);
/** Normaliza o número de quem liga (só dígitos e +). */
const cleanNumber = (n?: string) => (n ?? '').replace(/[^\d+]/g, '').slice(0, 30) || 'anonimo';

/**
 * PABX virtual: chamadas de voz como mais um canal do OmniDesk.
 *
 * O Asterisk só cuida da mídia (áudio, SIP, gravação). Toda a lógica de call center fica aqui:
 * URA, filas (principal de cada setor e extras) com estratégias, transbordo, níveis de reserva, anúncio de posição,
 * pedido de retorno, toque com tempo limite (não atendeu → próximo), pós-atendimento, transferência, gravação e
 * histórico na conversa.
 * O estado ao vivo fica no Redis, então várias instâncias da API trabalham juntas.
 */
@Injectable()
export class VoiceService implements OnApplicationBootstrap, OnApplicationShutdown {
  private readonly logger = new Logger(VoiceService.name);
  private readonly serial = new Map<string, Promise<void>>();
  private tick: NodeJS.Timeout | null = null;
  private readonly boardTimers = new Map<string, NodeJS.Timeout>();
  private readonly redispatch = new Set<string>();

  constructor(
    private readonly ari: AriClient,
    private readonly store: AcdStore,
    private readonly asteriskConfig: AsteriskConfigService,
    private readonly messaging: MessagingService,
    private readonly realtime: RealtimeService,
    private readonly media: MediaService,
    private readonly audit: AuditService,
    private readonly internal: InternalCallsService,
    private readonly tenantStatus: TenantStatusService,
    private readonly customers: CustomersService,
    private readonly transcription: TranscriptionService,
    private readonly reportsService: VoiceReportsService,
    private readonly queues: VoiceQueuesService,
    private readonly metrics: VoiceMetricsService,
    private readonly monitors: VoiceMonitorService,
    private readonly codes: CodeCallService,
    private readonly deskWatch: DeskWatchService,
    @InjectRepository(Customer) private readonly customerRepo: Repository<Customer>,
    @InjectRepository(VoiceCallback) private readonly callbacks: Repository<VoiceCallback>,
    @InjectRepository(Channel) private readonly channels: Repository<Channel>,
    @InjectRepository(Contact) private readonly contacts: Repository<Contact>,
    @InjectRepository(Conversation) private readonly conversations: Repository<Conversation>,
    @InjectRepository(Department) private readonly departments: Repository<Department>,
    @InjectRepository(DepartmentMember) private readonly members: Repository<DepartmentMember>,
    @InjectRepository(Tenant) private readonly tenants: Repository<Tenant>,
    @InjectRepository(User) private readonly users: Repository<User>,
    @InjectRepository(VoiceCall) private readonly calls: Repository<VoiceCall>,
    @InjectRepository(Message) private readonly messageRepo: Repository<Message>,
  ) {}

  onApplicationBootstrap() {
    this.monitors.onChange = (tenantId, userId) => { this.emitAgent(userId); this.board(tenantId); };
    this.codes.onAgent = (tenantId, userId) => { this.emitAgent(userId); this.board(tenantId); };
    if (!this.ari.enabled) return;
    void installDefaultSounds().catch((e) => this.logger.error(`Aviso de gravação padrão não instalado (sem ele não há gravação): ${(e as Error).message}`));
    this.ari.onEvent((e) => this.onEvent(e));
    // Asterisk reconectado ou nova instância líder: confere as chamadas guardadas (eventos podem ter se perdido).
    this.ari.onConnect((node) => void this.reconcile(node));
    // Relógio da central (só na instância líder): URA sem tecla, espera máxima, toque sem resposta, fim do pós-atendimento.
    this.tick = setInterval(() => { if (this.ari.isLeader) void this.onTick(); }, 1_000);
    this.tick.unref();
    // Prazo de guarda das gravações (LGPD: não guardar mais que o necessário). Roda na líder, de hora em hora.
    const every = Math.max(1_000, Number(process.env.VOIP_RETENTION_CHECK_MS) || 3_600_000);
    this.retention = setInterval(() => {
      if (!this.ari.isLeader) return;
      void this.purgeRecordings().catch((e) => this.logger.error(`Prazo de guarda: ${(e as Error).message}`));
      void this.reconcileRecordings().catch((e) => this.logger.error(`Gravações esquecidas: ${(e as Error).message}`));
    }, every);
    this.retention.unref();
  }

  private retention?: NodeJS.Timeout;
  private readonly orphans = new Map<string, number>();

  /** Gravação que ficou no Asterisk (falha ao salvar): tenta de novo, para nada ficar em claro e fora do prazo. */
  async reconcileRecordings() {
    const seen = new Set<string>();
    for (let node = 0; node < this.ari.nodeCount; node++) {
      const stored = await this.ari.request<{ name: string }[]>(node, 'GET', '/recordings/stored').catch(() => []);
      for (const { name } of Array.isArray(stored) ? stored : []) {
        // Ligação ainda no ar: o arquivo está pela metade, salvar agora cortaria o resto da conversa.
        if (await this.stillRecording(node, name)) continue;
        const key = `${node}:${name}`;
        seen.add(key);
        const since = this.orphans.get(key);
        if (since === undefined) this.orphans.set(key, Date.now());
        else if (Date.now() - since >= ORPHAN_MS) {
          this.orphans.set(key, Date.now());
          if (/^omni_i_[0-9a-f]{32}$/.test(name)) await this.internal.saveRecording(node, name);
          else await this.saveRecording(node, name, 0);
        }
      }
    }
    for (const key of this.orphans.keys()) if (!seen.has(key)) this.orphans.delete(key);
  }
  private purging = false;

  private stillRecording(node: number, name: string) {
    return this.ari.quiet(node, 'GET', `/recordings/live/${name}`);
  }

  /**
   * Busca no Asterisk as gravações da chamada que acabou. O aviso de "gravação pronta" às vezes não chega (a ponte é
   * apagada junto com ele), e sem isto a gravação só apareceria na conversa na varredura de segurança, horas depois.
   */
  private collectRecordings(node: number, callId: string) {
    const prefix = `omni_${callId.replaceAll('-', '')}_`;
    setTimeout(() => void (async () => {
      const stored = await this.ari.request<{ name: string }[]>(node, 'GET', '/recordings/stored');
      for (const { name } of stored) {
        if (name.startsWith(prefix) && !(await this.stillRecording(node, name))) await this.saveRecording(node, name, 0);
      }
    })().catch((e) => this.logger.warn(`Gravação da chamada ${callId}: ${(e as Error).message}`)), RECORDING_COLLECT_MS).unref();
  }

  /**
   * Ligações entre ramais não têm linha: vale o prazo do interfone e, sem ele, o maior prazo das linhas — só quando
   * todas têm prazo (apagar é irreversível, então na dúvida guarda).
   */
  private async purgeInternal(chans: Channel[]) {
    let removed = 0;
    for (const tenantId of new Set(chans.map((c) => c.tenantId))) {
      const mine = chans.filter((c) => c.tenantId === tenantId);
      const own = mine.find((c) => c.settings?.intercom)?.settings?.voice?.recordingRetentionDays ?? 0;
      const lines = mine.filter((c) => !c.settings?.intercom).map((c) => c.settings?.voice?.recordingRetentionDays ?? 0);
      const days = own || (lines.length && lines.every((d) => d > 0) ? Math.max(...lines) : 0);
      if (days) removed += await this.internal.purgeRecordings(tenantId, new Date(Date.now() - days * 86_400_000), days);
    }
    return removed;
  }

  /** Apaga as gravações mais antigas que o prazo de guarda do canal. A chamada e o histórico continuam. */
  async purgeRecordings() {
    if (this.purging) return 0;
    this.purging = true;
    let removed = 0;
    try {
      const chans = await this.channels.find({ where: { type: 'voice' } });
      removed += await this.purgeInternal(chans);
      for (const ch of chans) {
        const days = ch.settings?.voice?.recordingRetentionDays ?? 0;
        if (!days) continue;
        const cutoff = new Date(Date.now() - days * 86_400_000);
        // Pela gravação principal OU por qualquer trecho (transferência) que tenha ficado só no histórico.
        const old = await this.calls.createQueryBuilder('c')
          .where('c.channelId = :ch AND c.startedAt < :cutoff', { ch: ch.id, cutoff })
          .andWhere(`(c."recordingMediaId" IS NOT NULL OR EXISTS (SELECT 1 FROM messages m WHERE m."conversationId" = c."conversationId"
            AND m."mediaId" IS NOT NULL AND m.meta->>'recording' = 'true' AND m.meta->>'callId' = c.id::text))`)
          .take(500).getMany();
        for (const call of old) {
          // Uma chamada transferida tem uma gravação por trecho: todas as mensagens com áudio dela.
          const msgs = await this.messageRepo.createQueryBuilder('m')
            .where('m.conversationId = :conv', { conv: call.conversationId })
            .andWhere(`m.meta->>'callId' = :id`, { id: call.id })
            .andWhere(`m.meta->>'recording' = 'true'`)
            .andWhere('m.mediaId IS NOT NULL')
            .getMany();
          const ids = new Set([call.recordingMediaId, ...msgs.map((m) => m.mediaId)].filter((id): id is string => !!id));
          for (const id of ids) {
            const media = await this.media.find(id);
            if (media) await this.media.remove(media);
            removed++;
          }
          for (const m of msgs) {
            m.mediaId = null;
            m.type = 'call';
            m.body = `Gravação apagada: prazo de guarda de ${days} dia(s)`;
            m.meta = { ...(m.meta ?? {}), recording: false, purged: true };
            await this.messageRepo.save(m);
          }
          await this.calls.update(call.id, { recordingMediaId: null });
        }
        if (old.length) {
          await this.audit.log({ tenantId: ch.tenantId, userId: null, action: 'voice.recordings_purged', entity: 'channel', entityId: ch.id, meta: { calls: old.length, days } });
        }
      }
    } finally {
      this.purging = false;
    }
    return removed;
  }

  onApplicationShutdown() {
    if (this.tick) clearInterval(this.tick);
    if (this.retention) clearInterval(this.retention);
    for (const t of this.boardTimers.values()) clearTimeout(t);
  }

  // =====================================================================================
  // Eventos do Asterisk
  // =====================================================================================

  /** Eventos da mesma chamada são tratados em ordem; chamadas diferentes, em paralelo. */
  private admission: Promise<unknown> = Promise.resolve();
  private readonly admitting = new Map<string, { tenantId: string; channelId: string }>();

  private run(key: string, fn: () => Promise<void>) {
    const prev = this.serial.get(key) ?? Promise.resolve();
    const next = prev.then(fn).catch((err) => this.logger.error(`Chamada ${key}: ${(err as Error).message}`));
    this.serial.set(key, next);
    void next.finally(() => { if (this.serial.get(key) === next) this.serial.delete(key); });
    return next;
  }

  /**
   * Buffer de variação (jitter buffer) adaptativo no áudio que chega de cada lado da chamada: absorve atrasos
   * irregulares da internet ou da operadora, que viram picotes e falas "robóticas". Ajusta sozinho o atraso
   * (normalmente 40 a 200 ms). Sem o módulo, a chamada segue normal.
   */
  private async smoothAudio(node: number, chanId: string) {
    await this.ari.quiet(node, 'POST', `/channels/${chanId}/variable`, { variable: 'JITTERBUFFER(adaptive)', value: 'default' });
  }

  async onEvent(e: AriEvent) {
    const chan = e.channel;
    switch (e.type) {
      case 'StasisStart': {
        if (!chan) return;
        void this.deskWatch.fromChannel(e.node, chan);
        if (e.args?.[0] === 'monitor' && e.args[1]) return this.run(`m:${e.args[1]}`, () => this.monitors.answered(e.args![1]!, chan.id));
        if (e.args?.[0] === 'snoop' && e.args[1]) return this.run(`m:${e.args[1]}`, () => this.monitors.snoopEntered(e.args![1]!, chan.id));
        if (e.args?.[0] === 'code' && e.args[1]) return this.codes.answered(e.args[1], chan.id);
        if (['in', 'out', 'outc', 'agent', 'ext'].includes(e.args?.[0] ?? '') && chan.dialplan?.exten !== 'h') void this.smoothAudio(e.node, chan.id);
        // "h" = extensão de fim de chamada do Asterisk: nunca é uma chamada nova.
        if (e.args?.[0] === 'int' && e.args[1] && chan.dialplan?.exten !== 'h') return this.run(chan.id, () => this.internal.start(e.node, chan, e.args![1]!));
        if (e.args?.[0] === 'ext' && e.args[1] && chan.dialplan?.exten !== 'h') return this.run(chan.id, () => this.deskDial(e.node, chan, e.args![1]!));
        if (e.args?.[0] === 'intb' && e.args[1]) return this.run(`i:${e.args[1]}`, () => this.internal.answered(chan.id, e.args![1]!));
        if (e.args?.[0] === 'in' && chan.dialplan?.exten !== 'h') return this.run(chan.id, () => this.inbound(e.node, chan));
        if ((e.args?.[0] === 'out' || e.args?.[0] === 'outc') && e.args[1]) {
          const call = await this.store.getCall(e.args[1]);
          if (call?.dir === 'out') {
            const leg = e.args[0];
            return this.run(call.chan, () => (leg === 'out' ? this.outAgentAnswered(call.id, chan.id) : this.outCustomerAnswered(call.id, chan.id)));
          }
          await this.ari.quiet(e.node, 'DELETE', `/channels/${chan.id}`);
          return;
        }
        if (e.args?.[0] === 'agent' && e.args[1]) {
          const call = await this.store.getCall(e.args[1]);
          if (call) return this.run(call.chan, () => this.agentAnswered(call.id, chan.id));
          await this.ari.quiet(e.node, 'DELETE', `/channels/${chan.id}`);
        }
        return;
      }
      case 'ChannelDtmfReceived': {
        if (!chan || !e.digit) return;
        const ref = await this.store.byChannel(chan.id);
        if (ref?.leg === 'c') return this.run(chan.id, () => this.dtmf(ref.callId, e.digit!));
        return;
      }
      case 'ChannelDestroyed':
      case 'StasisEnd': {
        if (!chan) return;
        if (await this.monitors.channelGone(chan.id)) return;
        if (await this.codes.channelGone(chan.id)) return;
        const internalId = await this.internal.byChannel(chan.id);
        if (internalId) return this.run(`i:${internalId}`, () => this.internal.channelGone(internalId, e.cause ?? 0));
        const ref = await this.store.byChannel(chan.id);
        if (!ref) return;
        const call = await this.store.getCall(ref.callId);
        if (!call) return;
        if (ref.leg === 'c') return this.run(call.chan, () => this.customerGone(call.id, e.cause_txt ?? e.type, e.cause ?? 0));
        return this.run(call.chan, () => this.agentLegGone(call.id, chan.id, e.cause ?? 0, e.cause_txt ?? ''));
      }
      case 'PlaybackFinished': {
        const target = e.playback?.target_uri ?? '';
        if (!target.startsWith('channel:')) return;
        const ref = await this.store.byChannel(target.slice(8));
        if (ref?.leg === 'c') return this.run(target.slice(8), () => this.playbackDone(ref.callId, e.playback!.id, e.playback!.state !== 'failed'));
        return;
      }
      case 'RecordingFinished': {
        const name = e.recording?.name;
        if (name?.startsWith('omni_i_')) { void this.internal.saveRecording(e.node, name); return; }
        if (name?.startsWith(CODE_PREFIX)) { void this.codes.saveRecording(e.node, name, e.recording?.duration ?? 0); return; }
        if (name?.startsWith('omni_')) void this.saveRecording(e.node, name, e.recording?.duration ?? 0);
        return;
      }
    }
  }

  /** Encerra o que ficou no Redis de chamadas que já não existem no Asterisk (API reiniciada, Asterisk caiu). */
  private async reconcile(node: number) {
    const exists = async (id: string) => {
      try {
        await this.ari.request(node, 'GET', `/channels/${id}`);
        return true;
      } catch (err) {
        return !(err instanceof AriError && err.status === 404);
      }
    };
    await this.monitors.reconcile(node, exists);
    await this.codes.reconcile(node, exists);
    for (const tenantId of await this.store.tenantsWithCalls()) {
      for (const c of await this.store.getCalls(await this.store.activeCallIds(tenantId))) {
        if (c.node !== node) continue;
        await this.run(c.chan, async () => {
          const call = await this.store.getCall(c.id);
          if (!call) return;
          if (call.cb && call.status === 'queued') return; // retorno ainda sem ligação nenhuma
          if (call.cb && call.status === 'ringing') {
            if (!(await exists(call.achan))) return this.agentLegGone(call.id, call.achan, 19, 'sem resposta');
            return;
          }
          if (call.dir === 'out' && call.status === 'ringing') {
            // Saída ainda tocando no atendente: o canal do cliente nem existe ainda.
            if (!(await exists(call.achan))) return this.finish(call, 'atendente não atendeu');
            return;
          }
          if (!(await exists(call.chan))) return this.finish(call, 'canal encerrado enquanto a central estava fora');
          if (call.status === 'ringing') {
            const legs = call.ringing ? Object.keys(JSON.parse(call.ringing) as Record<string, string>) : [call.achan].filter(Boolean);
            for (const leg of legs) if (!(await exists(leg))) await this.agentLegGone(call.id, leg, 19, 'sem resposta');
          }
        });
      }
    }
    await this.internal.reconcile(node, exists);
  }

  // ---------------- Chamada recebida ----------------

  private async inbound(node: number, chan: AriChannel) {
    const endpoint = /^PJSIP\/(.+)-[0-9a-f]+$/.exec(chan.name)?.[1] ?? '';
    const channelId = channelIdFromEndpoint(endpoint);
    const channel = channelId ? await this.channels.findOneBy({ id: channelId, type: 'voice', active: true }) : null;
    if (!channel || (await this.tenantStatus.isSuspended(channel.tenantId))) {
      this.logger.warn(`Chamada em ${chan.name} sem canal de voz ativo: recusada`);
      await this.ari.quiet(node, 'DELETE', `/channels/${chan.id}`, { reason_code: '21' });
      return;
    }
    const full = await this.admit(channel, chan);
    if (full) {
      // Teto de chamadas: protege contra inundação e mantém a central dentro do que ela aguenta.
      this.logger.warn(`Canal ${channel.name}: chamada recusada (${full})`);
      await this.store.setLineRefusal(channel.id, { at: new Date().toISOString(), from: cleanNumber(chan.caller?.number), reason: full });
      await this.ari.quiet(node, 'DELETE', `/channels/${chan.id}`, { reason_code: '34' });
      return;
    }
    try {
      await this.accept(node, chan, channel);
    } finally {
      this.admitting.delete(chan.id);
    }
  }

  /**
   * Vaga para mais uma chamada? Uma por vez, para várias chegando juntas não passarem todas: quem entra fica
   * reservado em `admitting` até estar guardado na central. Devolve o motivo da recusa, ou null.
   */
  private admit(channel: Channel, chan: AriChannel): Promise<string | null> {
    const next = this.admission.then(async () => {
      const number = cleanNumber(chan.caller?.number);
      // Número escondido é dividido por vários clientes: folga maior.
      const limit = config.voice.callsPerNumber * (number === 'anonimo' ? 3 : 1);
      if (!channel.settings?.intercom && (await this.store.hit(`v:rl:in:${channel.id}:${number}`, 600)) > limit) return 'muitas ligações do mesmo número';

      const max = channel.settings?.intercom ? 1 : channel.settings?.trunk?.maxCalls ?? config.voice.maxCallsPerTrunk;
      const pending = [...this.admitting.values()];
      const busy = await this.store.busy(channel.tenantId, channel.id);
      if (busy.line + pending.filter((p) => p.channelId === channel.id).length >= max) return `${max} ao mesmo tempo na linha`;
      if (busy.all + pending.filter((p) => p.tenantId === channel.tenantId).length >= config.voice.maxCallsPerTenant) return 'limite da empresa';
      if ((await this.store.totalActiveCalls()) + pending.length >= config.voice.maxCalls) return 'limite do servidor';
      this.admitting.set(chan.id, { tenantId: channel.tenantId, channelId: channel.id });
      return null;
    });
    this.admission = next.catch(() => undefined);
    return next;
  }

  private async accept(node: number, chan: AriChannel, channel: Channel) {
    const tenantId = channel.tenantId;
    const v = this.settings(channel);
    const from = cleanNumber(chan.caller?.number);
    const to = cleanNumber(chan.dialplan?.exten);

    // Alguém pediu para receber um código nesta linha: esta ligação não passa por URA, IA nem fila.
    const code = await this.codes.take(channel.id);
    if (code) return this.codes.start(code, channel, node, chan, from);

    let contact = await this.contacts.findOneBy({ tenantId, channelType: 'voice', externalId: from });
    if (!contact && from !== 'anonimo') {
      // A operadora pode mandar o número em outro formato (+55, 0 + DDD...): acha o contato de ligações anteriores.
      try {
        const rules = outboundRules(channel.settings?.voice?.outbound);
        contact = await this.contacts.findOne({ where: { tenantId, channelType: 'voice', externalId: In(numberVariants(parseNumber(from, rules), rules.localDdd)) } });
      } catch { /* número fora do padrão brasileiro: segue com o formato recebido */ }
    }
    if (!contact) {
      contact = await this.contacts.save(this.contacts.create({
        tenantId, channelType: 'voice', externalId: from, phone: from === 'anonimo' ? null : this.withLocalDdd(from, channel),
        name: (chan.caller?.name && chan.caller.name !== from ? chan.caller.name : from === 'anonimo' ? 'Número privado' : from).slice(0, 120),
      }));
    }
    const now = new Date();
    const conv = await this.conversations.save(this.conversations.create({
      tenantId, contactId: contact.id, channelId: channel.id, status: 'bot', lastMessageAt: now, lastInboundAt: now,
    }));
    const call: LiveCall = {
      id: randomUUID(), tenantId, channelId: channel.id, node, chan: chan.id, conv: conv.id, contact: contact.id, contactName: contact.name,
      from, to, status: 'ivr', dept: '', prio: 0, enq: 0, started: now.getTime(), answered: 0, agent: '', achan: '', bridge: '', rec: '',
      ivrUntil: 0, ringAt: 0, playback: '', held: 0, transfers: 0, missed: 0, target: '',
    };
    await this.store.createCall(call);
    this.admitting.delete(chan.id); // a partir daqui ela já conta como chamada ativa
    await this.calls.insert({
      id: call.id, tenantId, channelId: channel.id, conversationId: conv.id, contactId: contact.id, direction: 'in',
      fromNumber: from, toNumber: to, status: 'ivr', startedAt: now,
    });
    await this.note(conv, `📞 Chamada recebida de ${from}${to !== 'anonimo' ? ` para ${to}` : ''}`, { event: 'start', callId: call.id });

    await this.ari.request(node, 'POST', `/channels/${chan.id}/answer`);

    const tenant = await this.tenants.findOneBy({ id: tenantId });
    if (!isOpen(tenant?.settings?.businessHours)) {
      await this.store.patchCall(call.id, { status: 'closed_hours' });
      if (!(await this.play(call, 'fora_horario'))) await this.ari.quiet(node, 'DELETE', `/channels/${chan.id}`);
      return;
    }
    await this.play(call, 'saudacao');
    await this.play(call, 'aviso');
    if (v.record) await this.warnRecording(call);
    // Cliente que volta: reconhecido pelo número; sem isso, a URA pode pedir o CPF/CNPJ.
    const known = await this.customers.recognize(contact);
    if (known) await this.note(conv, `👤 Cliente reconhecido pelo telefone: ${known.name}`, { event: 'customer', callId: call.id, customerId: known.id, by: 'phone' }, true);
    else if (v.identifyDocument && (await this.hasPrompt(channel.id, 'documento'))) {
      await this.play(call, 'documento');
      await this.store.patchCall(call.id, { step: 'doc', digits: '', ivrUntil: Date.now() + (DOC_SECONDS + 60) * 1000 });
      this.board(tenantId);
      return;
    }
    await this.menuOrQueue(call, channel);
  }

  /** Depois da saudação (e do documento): menu da URA, se houver, ou direto para a fila padrão. */
  private async menuOrQueue(call: LiveCall, channel: Channel) {
    const v = this.settings(channel);
    const ivr = (v.ivr ?? []).filter((o) => /^[0-9]$/.test(o.digit));
    if (ivr.length && (await this.hasPrompt(channel.id, 'menu'))) {
      // Toca o menu e espera a tecla. O prazo conta do fim do menu (playbackDone); este é só o limite de segurança.
      await this.play(call, 'menu');
      await this.store.patchCall(call.id, { step: '', ivrUntil: Date.now() + (v.ivrTimeoutSeconds + 60) * 1000 });
      this.board(call.tenantId);
      return;
    }
    await this.toQueue(call.id, this.defaultQueue(channel), 0);
  }

  private defaultQueue(channel: Channel | null | undefined) {
    return channel?.settings?.voice?.defaultQueueId || channel?.settings?.defaultDepartmentId || null;
  }

  private async dtmf(callId: string, digit: string) {
    const call = await this.store.getCall(callId);
    if (!call) return;
    // Esperando na fila: tecla 1 pede retorno (se a fila oferecer).
    if (call.status === 'queued' && digit === '1') return this.requestCallback(call);
    if (call.status === 'survey') return this.surveyAnswer(call, digit);
    if (call.status !== 'ivr') return;
    const channel = await this.channels.findOneBy({ id: call.channelId });
    if (call.step === 'doc') {
      await this.stopPlayback(call);
      if (digit === '#') return this.documentEntered(call.id);
      if (!/^[0-9]$/.test(digit)) return;
      const digits = `${call.digits ?? ''}${digit}`;
      await this.store.patchCall(call.id, { digits, ivrUntil: Date.now() + DOC_SECONDS * 1000 });
      if (digits.length >= 14) return this.documentEntered(call.id);
      return;
    }
    const opt = (this.settings(channel).ivr ?? []).find((o) => o.digit === digit);
    if (!opt) return; // tecla sem opção: continua esperando
    await this.stopPlayback(call); // tecla no meio do menu: o menu para
    await this.toQueue(call.id, opt.queueId || opt.departmentId, opt.priority ?? 0, `URA: tecla ${digit}`);
  }

  /** Fim da digitação do documento (# , 14 dígitos ou tempo esgotado): procura o cliente e segue para o menu. */
  private async documentEntered(callId: string) {
    const call = await this.store.getCall(callId);
    if (!call || call.status !== 'ivr' || call.step !== 'doc') return;
    await this.store.patchCall(call.id, { step: '', digits: '', ivrUntil: 0 });
    const conv = await this.conversations.findOneByOrFail({ id: call.conv });
    const digits = call.digits ?? '';
    if (digits) {
      let doc: string | null = null;
      try { doc = cleanDocument(digits); } catch { /* inválido */ }
      const found = doc ? await this.customers.byDocument(call.tenantId, doc) : null;
      if (found) {
        // Saber o CPF de alguém não prova quem está ligando: fica como sugestão, o vínculo é do atendente.
        await this.store.patchCall(call.id, { doccust: found.id });
        await this.note(conv, `👤 O documento digitado na URA é do cadastro de ${found.name}. Confirme quem está falando antes de vincular (Cliente › Buscar).`, { event: 'customer', callId: call.id, customerId: found.id, by: 'document', suggested: true }, true);
      } else {
        await this.note(conv, doc ? `Documento informado na URA sem cadastro: ${maskDocument(doc)}` : 'Documento informado na URA é inválido', { event: 'customer', callId: call.id, by: 'document', found: false }, true);
      }
    } else {
      await this.note(conv, 'URA: o cliente não informou o documento', { event: 'customer', callId: call.id, by: 'document', found: false }, true);
    }
    const channel = await this.channels.findOneBy({ id: call.channelId });
    if (!channel) return;
    await this.menuOrQueue((await this.store.getCall(call.id)) ?? { ...call, step: '', digits: '', ivrUntil: 0 }, channel);
  }

  /** Coloca a chamada numa fila (id de fila ou de setor; sem uma válida, a primeira da empresa). */
  private async toQueue(callId: string, target: string | null, prio: number, why?: string): Promise<void> {
    const call = await this.store.getCall(callId);
    if (!call || !['ivr', 'queued'].includes(call.status)) return;
    const queues = await this.queues.runtime(call.tenantId);
    const rt = (target ? queues.get(target) : undefined) ?? [...queues.values()][0];
    if (!rt) {
      await this.play(call, 'sem_atendimento');
      await this.hangupCustomer(call, 'sem setores');
      return;
    }
    const channel = await this.channels.findOneBy({ id: call.channelId });
    const now = Date.now();
    // A chegada original é mantida entre transbordos: ninguém perde o lugar; a fila atual conta de agora.
    const enq = call.enq || now;
    const bprio = call.enq ? Math.max(prio, call.bprio ?? 0) : await this.priorityFor(call, channel, prio);
    const visited = [...new Set([...(call.visited ?? '').split(',').filter(Boolean), rt.id])].join(',');
    const preferred = rt.queue.stickySeconds > 0 ? await this.preferredAgent(call) : '';
    const patch = { queue: rt.id, visited, dept: rt.departmentId, qenq: now, enq, bprio, prio: bprio, preferred, announcedAt: 0 };
    await this.store.patchCall(call.id, { status: 'queued', ivrUntil: 0, ...patch });
    const fresh: LiveCall = { ...call, status: 'queued', ivrUntil: 0, ...patch };
    if (!call.cb) await this.metrics.enterQueue(call.tenantId, call.id, rt.id);

    if (rt.queue.hours?.enabled && !isOpen(rt.queue.hours) && (await this.applyOverflow(fresh, rt, channel, 'closed'))) return;
    if (rt.queue.maxWaiting && (await this.store.queueSize(call.tenantId, rt.id)) >= rt.queue.maxWaiting && (await this.applyOverflow(fresh, rt, channel, 'full'))) return;
    if (!(await this.anyLogged(call.tenantId, rt)) && (await this.applyOverflow(fresh, rt, channel, 'empty'))) return;

    await this.store.enqueue(fresh);
    await this.calls.update(call.id, { status: 'queued', departmentId: rt.departmentId, queueId: rt.id, priority: bprio, queuedAt: new Date(enq) });
    const conv = await this.conversations.findOneByOrFail({ id: call.conv });
    await this.conversations.update(conv.id, { status: 'queued', departmentId: rt.departmentId, queuedAt: new Date() });
    await this.note(conv, `${why ? `${why}. ` : ''}Na fila ${rt.id === rt.departmentId ? `do setor ${rt.name}` : rt.name}`, { event: 'queued', callId: call.id, queueId: rt.id }, true);
    await this.messaging.emitConversation(conv.id);
    await this.queueAudio(fresh, rt);
    await this.dispatch(call.tenantId);
  }

  /** Regra de transbordo da fila. Devolve true se a chamada saiu dela (foi para outra fila ou terminou). */
  private async applyOverflow(call: LiveCall, rt: QueueRuntime, channel: Channel | null, reason: OverflowReason): Promise<boolean> {
    const rules = VoiceQueuesService.legacy(rt.queue.overflow ?? {}, this.settings(channel).overflowDepartmentId);
    const action: OverflowAction | null = rules[reason] ?? (reason === 'empty' ? null : { type: 'announce' });
    if (!action) return false;
    await this.store.dequeue(call.tenantId, rt.id, call.id);
    await this.metrics.leaveQueue(call.id, reason);
    if (action.type === 'queue') {
      const queues = await this.queues.runtime(call.tenantId);
      const seen = (call.visited ?? '').split(',').filter(Boolean);
      // Sem voltar para uma fila por onde já passou: evita laço entre filas.
      if (queues.has(action.queueId) && !seen.includes(action.queueId) && seen.length < MAX_HOPS) {
        const overflows = (call.overflows ?? 0) + 1;
        await this.stopPlayback(call); // o áudio da fila anterior para
        await this.store.patchCall(call.id, { overflows, status: 'queued' });
        await this.calls.update(call.id, { overflows });
        await this.toQueue(call.id, action.queueId, call.bprio ?? call.prio, `${OVERFLOW_LABEL[reason]}: transbordo`);
        return true;
      }
    }
    await this.giveUp(call, reason === 'closed' ? 'closed_hours' : 'unanswered');
    return true;
  }

  /** Ninguém vai atender: toca o aviso (se houver) e desliga. */
  private async giveUp(call: LiveCall, status: 'unanswered' | 'closed_hours') {
    if (call.playback) await this.ari.quiet(call.node, 'DELETE', `/playbacks/${call.playback}`);
    await this.store.patchCall(call.id, { status, playback: '' });
    const fresh: LiveCall = { ...call, status, playback: '' };
    if (!(await this.play(fresh, status === 'closed_hours' ? 'fora_horario' : 'sem_atendimento'))) {
      await this.hangupCustomer(fresh, status === 'closed_hours' ? 'fora do horário da fila' : 'espera máxima');
    }
  }

  /** Algum atendente da fila está no telefone (mesmo em pausa ou ocupado)? */
  private async anyLogged(tenantId: string, rt: QueueRuntime) {
    return [...(await this.store.loggedAgents(tenantId)).keys()].some((id) => rt.members.has(id));
  }

  /** Atendente da última ligação atendida deste contato (30 dias). */
  private async preferredAgent(call: LiveCall) {
    const last = await this.calls.findOne({
      where: { tenantId: call.tenantId, contactId: call.contact, direction: 'in', status: 'completed', agentUserId: Not(IsNull()), startedAt: MoreThanOrEqual(new Date(Date.now() - 30 * 86_400_000)) },
      order: { startedAt: 'DESC' },
    });
    return last?.agentUserId ?? '';
  }

  /** Prioridade de entrada: a da URA, a das etiquetas do cliente e os bônus configurados (teto 9). */
  private async priorityFor(call: LiveCall, channel: Channel | null, base: number) {
    const rules = this.settings(channel).priority;
    let p = base;
    if (!rules) return p;
    const contact = await this.contacts.findOneBy({ id: call.contact, tenantId: call.tenantId });
    const customerId = contact?.customerId ?? call.doccust;
    if (rules.tags?.length && customerId) {
      const customer = await this.customerRepo.findOneBy({ id: customerId, tenantId: call.tenantId });
      for (const t of rules.tags) if (customer?.tagIds?.includes(t.tagId)) p = Math.max(p, t.priority);
    }
    if (rules.repeatMinutes) {
      const gaveUp = await this.calls.existsBy({
        tenantId: call.tenantId, contactId: call.contact, id: Not(call.id), status: In(['abandoned', 'unanswered']),
        startedAt: MoreThanOrEqual(new Date(Date.now() - rules.repeatMinutes * 60_000)),
      });
      if (gaveUp) p++;
    }
    if (rules.openConversation) {
      const others = await this.conversations.existsBy({ tenantId: call.tenantId, contactId: call.contact, id: Not(call.conv), status: In(['queued', 'open']) });
      if (others) p++;
    }
    return Math.min(9, p);
  }

  // ---------------- Retorno (callback) ----------------

  /** Número para onde se pode retornar (o de quem ligou, se as regras de saída do canal permitirem). */
  private callbackNumber(call: LiveCall, channel: Channel | null): string | null {
    if (!channel || channel.settings?.intercom || !channel.settings?.trunk?.host || call.from === 'anonimo') return null;
    const rules = outboundRules(channel.settings?.voice?.outbound);
    if (!rules.enabled) return null;
    try {
      const n = parseNumber(call.from, rules);
      return checkAllowed(n, rules) ? null : n.e164;
    } catch {
      return null;
    }
  }

  private async requestCallback(call: LiveCall) {
    if (call.cb) return;
    const rt = (await this.queues.runtime(call.tenantId)).get(call.queue ?? '');
    const channel = await this.channels.findOneBy({ id: call.channelId });
    const number = rt?.queue.callback ? this.callbackNumber(call, channel) : null;
    if (!rt || !number) return;
    let cb = await this.callbacks.findOne({ where: { tenantId: call.tenantId, number, status: In(['pending', 'calling']) } });
    cb ??= await this.callbacks.save(this.callbacks.create({
      tenantId: call.tenantId, channelId: call.channelId, queueId: rt.id, contactId: call.contact, originCallId: call.id,
      number, priority: call.bprio ?? call.prio, requestedAt: new Date(call.enq || Date.now()),
    }));
    await this.store.dequeue(call.tenantId, rt.id, call.id);
    if (call.playback) await this.ari.quiet(call.node, 'DELETE', `/playbacks/${call.playback}`);
    await this.store.patchCall(call.id, { status: 'callback', playback: '' });
    await this.metrics.leaveQueue(call.id, 'callback');
    await this.calls.update(call.id, { status: 'callback', callbackId: cb.id });
    const conv = await this.conversations.findOneByOrFail({ id: call.conv });
    await this.note(conv, `↩️ Cliente pediu retorno para ${number} (mantém o lugar na fila)`, { event: 'callback_requested', callId: call.id, callbackId: cb.id });
    const fresh: LiveCall = { ...call, status: 'callback', playback: '' };
    if (!(await this.play(fresh, 'retorno_ok'))) await this.hangupCustomer(fresh, 'pediu retorno');
    this.board(call.tenantId);
  }

  private enqueuingCallbacks = false;

  /** Retornos pendentes (novos, ou de novo depois de uma tentativa) entram na fila como chamada "virtual". */
  private async enqueueCallbacks() {
    if (this.enqueuingCallbacks) return;
    this.enqueuingCallbacks = true;
    try {
      const due = await this.callbacks.find({
        where: [{ status: 'pending', notBefore: IsNull() }, { status: 'pending', notBefore: LessThanOrEqual(new Date()) }],
        order: { requestedAt: 'ASC' }, take: 100,
      });
      for (const cb of due) {
        if (cb.callId) {
          const live = await this.store.getCall(cb.callId);
          if (live && ['queued', 'ringing', 'dialing', 'answered'].includes(live.status)) continue;
        }
        const channel = await this.channels.findOneBy({ id: cb.channelId, tenantId: cb.tenantId, type: 'voice', active: true });
        const contact = await this.contacts.findOneBy({ id: cb.contactId, tenantId: cb.tenantId });
        const origin = await this.calls.findOneBy({ id: cb.originCallId });
        const queues = await this.queues.runtime(cb.tenantId);
        const rt = queues.get(cb.queueId) ?? [...queues.values()][0];
        if (!channel || !contact || !origin || !rt) {
          await this.callbacks.update(cb.id, { status: 'failed', doneAt: new Date(), result: 'canal, contato ou fila não existe mais' });
          continue;
        }
        const now = Date.now();
        const call: LiveCall = {
          id: randomUUID(), tenantId: cb.tenantId, channelId: cb.channelId, node: this.outNode(), chan: `omni-c-${randomUUID()}`,
          conv: origin.conversationId, contact: contact.id, contactName: contact.name, from: '', to: cb.number, status: 'queued',
          dept: rt.departmentId, queue: rt.id, visited: rt.id, prio: cb.priority, bprio: cb.priority, enq: cb.requestedAt.getTime(), qenq: now,
          started: now, answered: 0, agent: '', achan: '', bridge: '', rec: '', ivrUntil: 0, ringAt: 0, playback: '', held: 0,
          transfers: 0, missed: 0, target: '', dir: 'out', cb: cb.id,
        };
        await this.store.createCall(call);
        await this.store.enqueue(call);
        await this.callbacks.update(cb.id, { callId: call.id });
        await this.dispatch(cb.tenantId);
        this.board(cb.tenantId);
      }
    } finally {
      this.enqueuingCallbacks = false;
    }
  }

  /** O atendente aceitou o retorno: agora a central liga para o cliente (com as travas de ligação de saída). */
  private async callbackConnect(call: LiveCall, agentChan: string) {
    const cb = await this.callbacks.findOneBy({ id: call.cb, tenantId: call.tenantId });
    const channel = await this.channels.findOneBy({ id: call.channelId });
    const rules = outboundRules(channel?.settings?.voice?.outbound);
    let num;
    try { num = cb ? parseNumber(cb.number, rules) : null; } catch { num = null; }
    const refused = !cb || cb.status !== 'pending' ? 'retorno cancelado'
      : !channel?.settings?.trunk?.host || !rules.enabled || !num || checkAllowed(num, rules) ? 'ligação de saída não permitida'
      : rules.maxMinutesPerDay && (await this.outboundSeconds(call.tenantId)) >= rules.maxMinutesPerDay * 60 ? 'limite diário de minutos'
      : !(await this.store.bump(`out:d:${call.tenantId}:${new Date().toISOString().slice(0, 10)}`, 2 * 86_400, rules.maxPerDay)) ? 'limite diário de ligações' : '';
    if (refused || !cb || !num) {
      await this.ari.quiet(call.node, 'DELETE', `/channels/${agentChan}`);
      if (cb?.status === 'pending') await this.callbacks.update(cb.id, { status: 'failed', doneAt: new Date(), result: refused });
      await this.finish(call, refused);
      return;
    }
    const now = new Date();
    const conv = await this.conversations.save(this.conversations.create({
      tenantId: call.tenantId, contactId: call.contact, channelId: call.channelId, departmentId: call.dept || null,
      status: 'open', assignedUserId: call.agent, assignedAt: now, lastMessageAt: now,
    }));
    const dial = dialString(num, rules);
    const shown = await this.numberOf(call.agent, channel!);
    await this.store.patchCall(call.id, { conv: conv.id, dial, shown });
    await this.calls.insert({
      id: call.id, tenantId: call.tenantId, channelId: call.channelId, conversationId: conv.id, contactId: call.contact, direction: 'out',
      fromNumber: shownFrom(channel!.settings!.trunk, shown, channel!.name), toNumber: num.e164, status: 'ringing', startedAt: now,
      agentUserId: call.agent, departmentId: call.dept || null, queueId: call.queue ?? null, callbackId: cb.id,
    });
    await this.callbacks.update(cb.id, { status: 'calling', attempts: cb.attempts + 1, agentUserId: call.agent });
    await this.store.setAgent({ userId: call.agent, tenantId: call.tenantId }, 'oncall', { call: call.id, expect: ['ringing'] });
    await this.note(conv, `↩️ Retorno para ${num.e164} (pedido enquanto esperava na fila)`, { event: 'start', callId: call.id, direction: 'out', callbackId: cb.id });
    await this.audit.log({ tenantId: call.tenantId, userId: call.agent, action: 'voice.callback', entity: 'voice_call', entityId: call.id, meta: { number: num.e164 } });
    await this.outAgentAnswered(call.id, agentChan);
  }

  private async callbackEnded(call: LiveCall, final: CallStatus, cause: string) {
    const cb = await this.callbacks.findOneBy({ id: call.cb });
    if (!cb || cb.status !== 'calling') return;
    if (final === 'completed') await this.callbacks.update(cb.id, { status: 'done', doneAt: new Date(), result: 'atendido' });
    else if (cb.attempts < CALLBACK_ATTEMPTS) await this.callbacks.update(cb.id, { status: 'pending', notBefore: new Date(Date.now() + CALLBACK_RETRY_MS), callId: null, result: cause.slice(0, 60) });
    else await this.callbacks.update(cb.id, { status: 'failed', doneAt: new Date(), result: cause.slice(0, 60) });
  }

  async listCallbacks(tenantId: string) {
    const rows = await this.callbacks.find({ where: { tenantId }, order: { createdAt: 'DESC' }, take: 200 });
    const contacts = rows.length ? await this.contacts.findBy({ id: In(rows.map((r) => r.contactId)), tenantId }) : [];
    const names = new Map(contacts.map((c) => [c.id, c.name]));
    return rows.map((r) => ({ ...r, contactName: names.get(r.contactId) ?? r.number }));
  }

  async cancelCallback(user: AuthUser, id: string) {
    const cb = await this.callbacks.findOneBy({ id, tenantId: user.tenantId });
    if (!cb) throw new NotFoundException('Retorno não encontrado');
    if (cb.status !== 'pending') throw new ConflictException('Só dá para cancelar um retorno que ainda não está ligando');
    await this.callbacks.update(cb.id, { status: 'cancelled', doneAt: new Date(), result: `cancelado por ${user.name}`.slice(0, 60) });
    const live = cb.callId ? await this.store.getCall(cb.callId) : null;
    if (live && ['queued', 'ringing'].includes(live.status)) await this.run(live.chan, () => this.finish(live, 'retorno cancelado'));
    await this.audit.log({ tenantId: user.tenantId, userId: user.id, action: 'voice.callback_cancel', entity: 'voice_callback', entityId: id });
    this.board(user.tenantId);
    return { ok: true };
  }

  /** LGPD: o titular pediu para ser apagado. Nenhum retorno sai para ele e o número deixa de ficar guardado. */
  async forgetCallbacks(tenantId: string, contactIds: string[]) {
    if (!contactIds.length) return;
    const mine = await this.callbacks.findBy({ tenantId, contactId: In(contactIds) });
    for (const cb of mine) {
      const open = cb.status === 'pending' || cb.status === 'calling';
      await this.callbacks.update(cb.id, { number: 'anonimizado', ...(open ? { status: 'cancelled' as const, doneAt: new Date(), result: 'titular anonimizado' } : {}) });
      const live = open && cb.callId ? await this.store.getCall(cb.callId) : null;
      if (live && ['queued', 'ringing'].includes(live.status)) await this.run(live.chan, () => this.finish(live, 'retorno cancelado'));
    }
    if (mine.length) this.board(tenantId);
  }

  /** Ao entrar na fila: o aviso dela (se houver, uma vez) e depois o áudio de espera. */
  private async queueAudio(call: LiveCall, rt: QueueRuntime) {
    const intro = await this.playQueue(call, rt.id, 'aviso');
    await this.store.patchCall(call.id, { intro });
    if (!intro) await this.waitingAudio(call);
  }

  /** Enquanto espera: áudio de espera em repetição (o da fila, o do canal ou o tom de chamando). */
  private async waitingAudio(call: LiveCall) {
    if (await this.playQueue(call, call.queue ?? '', 'espera')) return;
    if (!(await this.play(call, 'espera'))) await this.ari.quiet(call.node, 'POST', `/channels/${call.chan}/ring`);
  }

  /** Toca um áudio próprio da fila; devolve o id da reprodução ('' se a fila não tem esse áudio). */
  private async playQueue(call: LiveCall, queueId: string, name: QueuePromptName): Promise<string> {
    if (!queueId || !(await access(promptPath(queueSounds(queueId), name)).then(() => true, () => false))) return '';
    return this.playMedia(call, `sound:omnidesk/${queueSounds(queueId)}/${name}`);
  }

  private async stopPlayback(call: LiveCall) {
    const live = await this.store.getCall(call.id);
    const playback = live?.playback;
    if (!playback || playback === live.notice) return; // o aviso de gravação não é interrompido
    await this.store.patchCall(call.id, { playback: '' });
    await this.ari.quiet(call.node, 'DELETE', `/playbacks/${playback}`);
  }

  /** Em espera (hold): o áudio de espera do canal em repetição; sem ele, a música de espera do servidor. */
  private async holdAudio(call: LiveCall) {
    if (!(await this.play(call, 'espera'))) await this.ari.quiet(call.node, 'POST', `/channels/${call.chan}/moh`);
  }

  private async playbackDone(callId: string, playbackId: string, ok = true) {
    const call = await this.store.getCall(callId);
    if (!call) return;
    if (call.notice === playbackId) {
      await this.store.patchCall(callId, { notice: '', warned: ok ? 1 : 0 });
      if (!ok) this.logger.warn(`Chamada ${callId}: o aviso de gravação não tocou; a chamada não será gravada`);
      if (call.status === 'queued') void this.dispatch(call.tenantId); // liberada para tocar em um atendente
    }
    if (call.playback !== playbackId) return;
    await this.store.patchCall(callId, { playback: '' });
    if (call.status === 'queued') await this.waitingAudio(call);
    else if (call.status === 'answered' && call.held) await this.holdAudio(call);
    else if (call.status === 'ivr' && call.ivrUntil) {
      // Fim do áudio da URA: a partir de agora o cliente tem o prazo para teclar.
      const v = this.settings(await this.channels.findOneBy({ id: call.channelId }));
      await this.store.patchCall(callId, { ivrUntil: Date.now() + (call.step === 'doc' ? DOC_SECONDS : v.ivrTimeoutSeconds) * 1000 });
    }
    else if (call.status === 'survey') {
      if (call.step === 'done') await this.hangupCustomer(call, 'pesquisa respondida');
      else await this.store.patchCall(callId, { ivrUntil: Date.now() + SURVEY_SECONDS * 1000 });
    }
    else if (call.status === 'closed_hours' || call.status === 'unanswered' || call.status === 'callback') await this.hangupCustomer(call, call.status === 'callback' ? 'pediu retorno' : call.status);
  }

  // ---------------- Distribuição (ACD) ----------------

  /**
   * Distribui as filas da empresa: as chamadas, da mais prioritária/antiga para a mais nova, vão para os atendentes
   * livres da fila conforme a estratégia dela. Trava por empresa no Redis para duas instâncias não oferecerem a
   * mesma chamada; a ligação para o ramal é feita fora da trava.
   */
  async dispatch(tenantId: string) {
    const release = await this.store.lock(`disp:${tenantId}`);
    if (!release) {
      // Outra instância está distribuindo: tenta de novo logo depois (não perde o aviso).
      if (!this.redispatch.has(tenantId)) {
        this.redispatch.add(tenantId);
        setTimeout(() => { this.redispatch.delete(tenantId); void this.dispatch(tenantId); }, 50).unref();
      }
      return;
    }
    const offers: LiveCall[] = [];
    try {
      const avail = await this.store.available(tenantId);
      if (!avail.length) return;
      const waiting = await this.store.queued(tenantId, Math.min(200, avail.length + 20));
      if (!waiting.length) return;
      let queues = await this.queues.runtime(tenantId);
      // Quem está no telefone e pode receber logo (serve para decidir se a reserva precisa entrar). Só é lido se a fila
      // tiver reserva ou atendente preferencial.
      let loggedOnce: Promise<Set<string>> | null = null;
      const logged = () => (loggedOnce ??= this.store.loggedAgents(tenantId).then((on) => new Set([...on].filter(([, status]) => status !== 'paused').map(([id]) => id))));
      const free = new Map(avail.map((a) => [a.userId, a.idleSince]));
      let refreshed = false;
      for (const w of waiting) {
        if (!free.size) break;
        const call = await this.store.getCall(w.callId);
        if (!call || call.status !== 'queued' || (call.queue || call.dept) !== w.queue) {
          await this.store.dequeue(tenantId, w.queue, w.callId);
          continue;
        }
        if (call.notice && Date.now() < (call.noticeUntil ?? 0)) continue; // ainda ouvindo o aviso de gravação
        let rt = queues.get(w.queue);
        let chosen = rt ? await this.choose(call, rt, free, logged) : [];
        // Ninguém segundo o cache de membros: confere no banco uma vez (alguém pode ter acabado de entrar na fila).
        if (!chosen.length && !refreshed && this.queues.cacheAge(tenantId) > 1_000) {
          this.queues.invalidate(tenantId);
          queues = await this.queues.runtime(tenantId);
          refreshed = true;
          rt = queues.get(w.queue);
          chosen = rt ? await this.choose(call, rt, free, logged) : [];
        }
        if (!rt) {
          // Fila excluída com chamada esperando: vai para a fila principal do setor.
          await this.store.dequeue(tenantId, w.queue, call.id);
          void this.run(call.chan, () => this.toQueue(call.id, call.dept, call.bprio ?? call.prio, 'Fila removida'));
          continue;
        }
        if (!chosen.length) continue;
        const offered = await this.reserve(call, rt, chosen, free);
        if (offered) offers.push(offered);
      }
    } finally {
      await release();
    }
    // Sem await: quem chamou a distribuição pode estar dentro da fila de eventos desta mesma chamada.
    for (const call of offers) void this.run(call.chan, () => this.offer(call));
    if (offers.length) this.board(tenantId);
  }

  /** Atendentes que podem receber esta chamada agora, na ordem em que devem ser tentados. */
  private async choose(call: LiveCall, rt: QueueRuntime, free: Map<string, number>, logged: () => Promise<Set<string>>): Promise<string[]> {
    if (call.target) return free.has(call.target) ? [call.target] : [];
    const q = rt.queue;
    const waited = (Date.now() - (call.qenq || call.enq)) / 1000;
    const onShift = (h: Parameters<typeof isOpen>[0] | null) => isOpen(h ?? undefined);
    // Atendente preferencial: por um tempo, só ele (se estiver no telefone).
    if (call.preferred && q.stickySeconds > waited && rt.members.has(call.preferred) && (await logged()).has(call.preferred)) {
      return free.has(call.preferred) ? [call.preferred] : [];
    }
    // Reserva (nível 2, 3...) só depois da espera configurada, ou já se não há ninguém dos níveis anteriores.
    const lowerLogged = async (level: number) => {
      const on = await logged();
      return [...rt.members].some(([u, m]) => m.level < level && on.has(u) && onShift(m.hours));
    };
    const eligible: { u: string; level: number; skill: number; idle: number }[] = [];
    for (const [u, idle] of free) {
      const m = rt.members.get(u);
      if (!m || !onShift(m.hours)) continue;
      if (m.level > 1 && waited < (m.level - 1) * q.tierDelaySeconds && (await lowerLogged(m.level))) continue;
      eligible.push({ u, level: m.level, skill: m.skill, idle });
    }
    if (!eligible.length) return [];
    if (q.strategy === 'ring_all') {
      const level = Math.min(...eligible.map((e) => e.level));
      return eligible.filter((e) => e.level === level).map((e) => e.u);
    }
    if (q.strategy === 'round_robin') {
      const last = await this.store.lastPicked(rt.id);
      eligible.sort((a, b) => a.level - b.level || Number(a.u <= last) - Number(b.u <= last) || a.u.localeCompare(b.u));
    } else if (q.strategy === 'fewest_calls') {
      const n = await this.store.answeredToday(eligible.map((e) => e.u), this.today());
      eligible.sort((a, b) => a.level - b.level || (n.get(a.u) ?? 0) - (n.get(b.u) ?? 0) || a.idle - b.idle);
    } else if (q.strategy === 'longest_idle') {
      eligible.sort((a, b) => a.level - b.level || a.idle - b.idle);
    } else {
      eligible.sort((a, b) => a.level - b.level || b.skill - a.skill || a.idle - b.idle);
    }
    return eligible.map((e) => e.u);
  }

  private today() {
    return new Date().toISOString().slice(0, 10);
  }

  /** Reserva o(s) atendente(s) e marca a chamada como tocando. */
  private async reserve(call: LiveCall, rt: QueueRuntime, chosen: string[], free: Map<string, number>): Promise<LiveCall | null> {
    const ringAll = rt.queue.strategy === 'ring_all' && !call.target && chosen.length > 1;
    if (!(await this.store.dequeue(call.tenantId, rt.id, call.id))) return null;
    const got: string[] = [];
    for (const u of chosen) {
      free.delete(u);
      if (!(await this.store.claimAgent(call.tenantId, u))) continue;
      if (!(await this.store.setAgent({ userId: u, tenantId: call.tenantId }, 'ringing', { call: call.id, expect: ['available'] }))) continue;
      got.push(u);
      if (!ringAll) break;
    }
    if (!got.length) {
      await this.store.enqueue(call);
      return null;
    }
    let patch: Partial<LiveCall>;
    if (ringAll) {
      const map: Record<string, string> = {};
      for (const u of got) {
        const achan = `omni-${randomUUID()}`;
        map[achan] = u;
        await this.store.mapChannel(achan, `a:${call.id}`);
      }
      patch = { status: 'ringing', agent: '', achan: '', ringing: JSON.stringify(map), ringAt: Date.now() };
    } else {
      const achan = `omni-${randomUUID()}`;
      await this.store.mapChannel(achan, `a:${call.id}`);
      patch = { status: 'ringing', agent: got[0]!, achan, ringing: '', ringAt: Date.now() };
    }
    await this.store.patchCall(call.id, patch);
    if (rt.queue.strategy === 'round_robin') await this.store.setLastPicked(rt.id, got[got.length - 1]!);
    return { ...call, ...patch };
  }

  private legs(call: LiveCall): [string, string][] {
    return call.ringing ? Object.entries(JSON.parse(call.ringing) as Record<string, string>) : call.achan ? [[call.achan, call.agent]] : [];
  }

  /** Liga para o(s) ramal(is). Quando um atende, o Asterisk avisa (StasisStart "agent"). */
  private async offer(call: LiveCall) {
    const channel = await this.channels.findOneBy({ id: call.channelId });
    const rt = (await this.queues.runtime(call.tenantId)).get(call.queue ?? '');
    const ringSeconds = rt?.queue.ringSeconds ?? this.settings(channel).ringSeconds;
    const label = (call.cb ? `Retorno · ${rt?.name ?? 'Fila'}` : rt?.name ?? 'Fila').replace(/"/g, '');
    const number = call.cb ? call.to : call.from;
    let ringing = 0;
    for (const [achan, userId] of this.legs(call)) {
      const endpoint = await this.asteriskConfig.dialFor(userId);
      try {
        await this.ari.request(call.node, 'POST', `/channels/${achan}`, {
          endpoint, app: config.voice.app, appArgs: `agent,${call.id}`, timeout: ringSeconds,
          callerId: `"${label}: ${call.contactName.replace(/"/g, '')}" <${number}>`,
        });
      } catch (err) {
        // Ramal fora do ar (softphone fechado, internet caiu): tira o atendente do PABX e oferece a outro.
        this.logger.warn(`Ramal de ${userId} indisponível: ${(err as Error).message}`);
        await this.setAgentStatus(call.tenantId, userId, 'offline', 'Ramal desconectado');
        if (call.ringing) await this.dropLeg(call.id, achan);
        continue;
      }
      ringing++;
      const view = { ...call, agent: userId };
      this.emitAgent(userId, 'ringing');
      this.realtime.toAgents([rooms.user(userId)], 'voice_ring', this.callView(view, rt?.name));
    }
    if (!ringing) return this.backToQueue(call, false);
    await this.calls.update(call.id, { status: 'ringing' });
  }

  private async dropLeg(callId: string, achan: string) {
    const call = await this.store.getCall(callId);
    if (!call?.ringing) return;
    const map = JSON.parse(call.ringing) as Record<string, string>;
    delete map[achan];
    await this.store.patchCall(callId, { ringing: Object.keys(map).length ? JSON.stringify(map) : '' });
  }

  private async releaseRinging(tenantId: string, userId: string) {
    await this.store.setAgent({ userId, tenantId }, 'available', { expect: ['ringing'] });
    this.emitAgent(userId);
  }

  /** O atendente atendeu: junta cliente e atendente numa ponte e começa a gravar. */
  private async agentAnswered(callId: string, agentChan: string) {
    let call = await this.store.getCall(callId);
    const ringing = call?.ringing ? (JSON.parse(call.ringing) as Record<string, string>) : null;
    if (!call || call.status !== 'ringing' || (ringing ? !ringing[agentChan] : call.achan !== agentChan)) {
      // Chegou tarde (cliente desligou ou já foi atendida por outro).
      await this.ari.quiet(call?.node ?? 0, 'DELETE', `/channels/${agentChan}`);
      return;
    }
    if (ringing) {
      // Toque em vários: este ganhou; os outros ramais param de tocar.
      const winner = ringing[agentChan]!;
      call = { ...call, agent: winner, achan: agentChan, ringing: '' };
      await this.store.patchCall(call.id, { agent: winner, achan: agentChan, ringing: '' });
      for (const [other, userId] of Object.entries(ringing)) {
        if (other === agentChan) continue;
        await this.ari.quiet(call.node, 'DELETE', `/channels/${other}`);
        await this.releaseRinging(call.tenantId, userId);
      }
    }
    if (call.cb) return this.callbackConnect(call, agentChan);
    await this.metrics.leaveQueue(call.id, 'answered', call.agent);
    const bridge = `omni-b-${call.id}-${call.transfers}`;
    try {
      await this.ari.request(call.node, 'POST', `/bridges/${bridge}`, { type: TALK_BRIDGE, name: `call-${call.id}` });
      if (call.playback) await this.ari.quiet(call.node, 'DELETE', `/playbacks/${call.playback}`);
      await this.ari.quiet(call.node, 'DELETE', `/channels/${call.chan}/ring`);
      await this.ari.request(call.node, 'POST', `/bridges/${bridge}/addChannel`, { channel: `${call.chan},${agentChan}` });
    } catch (err) {
      // Cliente desligou no mesmo instante em que o atendente atendeu: encerra sem penalizar o atendente.
      this.logger.warn(`Chamada ${call.id} não pôde ser conectada: ${(err as Error).message}`);
      await this.ari.quiet(call.node, 'DELETE', `/bridges/${bridge}`);
      await this.finish(call, 'cliente desligou ao ser atendido');
      return;
    }

    const channel = await this.channels.findOneBy({ id: call.channelId });
    const v = this.settings(channel);
    await this.store.countAnswered(call.agent, this.today());
    let rec = '';
    if (v.record && call.warned) {
      rec = `omni_${call.id.replace(/-/g, '')}_${call.transfers}`;
      try {
        await this.ari.request(call.node, 'POST', `/bridges/${bridge}/record`, { name: rec, format: 'wav', ifExists: 'overwrite', beep: false, terminateOn: 'none' });
      } catch (err) {
        this.logger.warn(`Não foi possível gravar a chamada ${call.id}: ${(err as Error).message}`);
        rec = '';
      }
    }
    const now = Date.now();
    const first = !call.answered;
    await this.store.patchCall(call.id, { status: 'answered', bridge, rec, answered: first ? now : call.answered, playback: '' });
    const agent = await this.users.findOneBy({ id: call.agent });
    await this.store.setAgent({ userId: call.agent, tenantId: call.tenantId, name: agent?.name }, 'oncall', { call: call.id });
    const wait = Math.round((now - (call.enq || call.started)) / 1000);
    await this.calls.update(call.id, {
      status: 'answered', agentUserId: call.agent, ...(first ? { answeredAt: new Date(now), waitSeconds: wait } : {}),
    });
    const conv = await this.conversations.findOneByOrFail({ id: call.conv });
    await this.conversations.update(conv.id, {
      status: 'open', assignedUserId: call.agent, assignedAt: new Date(now), ...(conv.firstResponseAt ? {} : { firstResponseAt: new Date(now) }),
    });
    const how = call.transfers ? 'após transferência' : `após ${fmtDuration(wait)} de espera`;
    await this.note(conv, `Atendida por ${agent?.name ?? 'atendente'} ${how}${rec ? ' (gravando)' : ''}`, { event: 'answered', callId: call.id });
    await this.messaging.emitConversation(conv.id);
    const dept = await this.departments.findOneBy({ id: call.dept });
    this.emitAgent(call.agent, 'oncall', { call: { ...call, status: 'answered', answered: first ? now : call.answered }, departmentName: dept?.name ?? '' });
    this.board(call.tenantId);
  }

  /** Perna do atendente caiu: não atendeu (vai para o próximo) ou desligou durante a conversa. */
  private async agentLegGone(callId: string, agentChan: string, cause: number, causeTxt: string) {
    const call = await this.store.getCall(callId);
    if (!call) return;
    if (call.ringing) {
      // Toque em vários: só volta para a fila quando nenhum ramal sobrou.
      const map = JSON.parse(call.ringing) as Record<string, string>;
      const userId = map[agentChan];
      if (!userId) return;
      delete map[agentChan];
      if (cause === 17 || cause === 21) await this.setAgentStatus(call.tenantId, userId, 'paused', 'Recusou chamada', ['ringing']);
      else await this.releaseRinging(call.tenantId, userId);
      if (Object.keys(map).length) {
        await this.store.patchCall(call.id, { ringing: JSON.stringify(map) });
        return;
      }
      await this.store.patchCall(call.id, { ringing: '', missed: call.missed + 1 });
      await this.calls.update(call.id, { missedOffers: call.missed + 1 });
      await this.backToQueue({ ...call, ringing: '', agent: '', missed: call.missed + 1 }, true);
      return;
    }
    if (call.achan !== agentChan) return;
    if (call.dir === 'out' && !(call.cb && call.status === 'ringing')) {
      const why = call.status === 'answered' ? `atendente desligou${causeTxt ? ` (${causeTxt})` : ''}`
        : call.status === 'dialing' ? 'cancelada pelo atendente'
        : cause === 17 || cause === 21 ? 'atendente recusou' : 'atendente não atendeu';
      return this.finish(call, why);
    }
    if (call.status === 'ringing') {
      // Não atendeu / recusou: pausa o atendente (padrão de call center) e devolve a chamada para o início da fila.
      const reason = cause === 17 || cause === 21 ? 'Recusou chamada' : 'Não atendeu';
      await this.setAgentStatus(call.tenantId, call.agent, 'paused', reason, ['ringing']);
      await this.store.patchCall(call.id, { missed: call.missed + 1 });
      await this.calls.update(call.id, { missedOffers: call.missed + 1 });
      await this.backToQueue({ ...call, missed: call.missed + 1 }, true);
      return;
    }
    if (call.status === 'answered') {
      const why = `atendente desligou${causeTxt ? ` (${causeTxt})` : ''}`;
      if (await this.startSurvey(call, why)) return;
      await this.finish(call, why);
    }
  }

  private async customerGone(callId: string, cause: string, code = 0) {
    const call = await this.store.getCall(callId);
    if (!call) return;
    if (code) await this.calls.update(call.id, { causeCode: code });
    if (call.dir === 'out' && call.status === 'dialing' && OPERATOR_FAILURES.has(code) && (await this.dialBackup(call))) return;
    if (call.dir === 'out' && call.status !== 'answered') return this.finish(call, failureText(code, cause));
    await this.finish(call, call.dir === 'out' ? 'cliente desligou' : cause);
  }

  /** Devolve a chamada para a fila (não atendida pelo atendente oferecido). */
  private async backToQueue(call: LiveCall, keepAgentState: boolean) {
    const fresh = await this.store.getCall(call.id);
    if (!fresh || fresh.status !== 'ringing') return;
    if (!keepAgentState && call.agent) await this.store.setAgent({ userId: call.agent, tenantId: call.tenantId }, 'available', { expect: ['ringing'] });
    await this.store.patchCall(call.id, { status: 'queued', agent: '', achan: '', ringing: '', ringAt: 0 });
    const queued: LiveCall = { ...fresh, status: 'queued', agent: '', achan: '', ringing: '' };
    await this.store.enqueue(queued);
    await this.calls.update(call.id, { status: 'queued' });
    if (call.agent) this.emitAgent(call.agent);
    // Passou do tempo máximo enquanto tocava: transborda em vez de oferecer de novo.
    if (!queued.cb && (await this.expired(queued))) return this.timeoutQueue(queued.id);
    await this.dispatch(call.tenantId);
  }

  private async expired(call: LiveCall) {
    const rt = (await this.queues.runtime(call.tenantId)).get(call.queue ?? '');
    const channel = await this.channels.findOneBy({ id: call.channelId });
    const max = rt?.queue.maxWaitSeconds ?? this.settings(channel).maxWaitSeconds;
    return Date.now() - (call.qenq || call.enq) > max * 1000;
  }

  /** Encerramento da chamada (uma vez só, venha de onde vier). */
  private async finish(call: LiveCall, cause: string) {
    if (!(await this.store.claimEnd(call.id))) return;
    const now = Date.now();
    if (call.status === 'survey') {
      // A conversa já foi registrada quando o atendente desligou: só solta o cliente.
      await this.store.dropCall(call);
      await this.ari.quiet(call.node, 'DELETE', `/channels/${call.chan}`);
      await this.store.forgetTenant(call.tenantId);
      this.board(call.tenantId);
      return;
    }
    await this.monitors.endForCall(call.id);
    const out = call.dir === 'out';
    // Retorno que nem chegou a ligar para o cliente: não vira chamada no histórico.
    const virtual = !!call.cb && (call.status === 'queued' || call.status === 'ringing');
    const final: CallStatus = call.status === 'answered' ? 'completed'
      : out ? 'failed'
      : call.status === 'closed_hours' || call.status === 'unanswered' || call.status === 'callback' ? call.status : 'abandoned';
    await this.store.patchCall(call.id, { status: final });
    await this.store.dropCall(call);

    await this.ari.quiet(call.node, 'DELETE', `/channels/${call.chan}`);
    for (const [leg, userId] of this.legs(call)) {
      await this.ari.quiet(call.node, 'DELETE', `/channels/${leg}`);
      if (call.ringing) await this.releaseRinging(call.tenantId, userId);
    }
    if (call.bridge) await this.ari.quiet(call.node, 'DELETE', `/bridges/${call.bridge}`);

    if (call.agent) {
      if (call.status === 'answered') {
        await this.wrapUp(call);
      } else if (out && !(call.cb && call.status === 'ringing')) {
        // Ligação de saída que não completou: o atendente volta para onde estava (livre, na pausa ou fora do PABX).
        const back = call.prev === 'paused' || call.prev === 'offline' ? call.prev : 'available';
        await this.store.setAgent({ userId: call.agent, tenantId: call.tenantId }, back, { reason: back === 'paused' ? call.prevReason || 'Pausa' : '', expect: ['oncall'] });
      } else if (call.status === 'ringing') {
        await this.store.setAgent({ userId: call.agent, tenantId: call.tenantId }, 'available', { expect: ['ringing'] });
      }
      this.emitAgent(call.agent);
    }

    if (call.cb) await this.callbackEnded(call, final, cause);
    if (virtual) {
      await this.store.forgetTenant(call.tenantId);
      this.board(call.tenantId);
      if (call.agent) await this.dispatch(call.tenantId);
      return;
    }
    if (!call.cb) {
      await this.metrics.leaveQueue(call.id, final === 'completed' ? 'answered' : final === 'callback' ? 'callback' : final === 'unanswered' ? 'timeout' : final === 'closed_hours' ? 'closed' : 'abandoned');
    }
    await this.recordEnd(call, final, cause, now);
    await this.store.forgetTenant(call.tenantId);
    this.board(call.tenantId);
    // Atendente liberado (sem pós-atendimento) ou oferta desfeita: a próxima da fila já pode ir para alguém.
    if (call.agent || call.status === 'queued') await this.dispatch(call.tenantId);
  }

  private async wrapUp(call: LiveCall) {
    const agent = { userId: call.agent, tenantId: call.tenantId };
    // Quem ligou do telefone de mesa sem estar no PABX continua fora dele: não passa a receber chamadas da fila.
    if (call.dir === 'out' && call.prev === 'offline') {
      await this.store.setAgent(agent, 'offline', { endedCall: true, expect: ['oncall'] });
      return;
    }
    const wrap = await this.wrapUpFor(call);
    if (wrap > 0) {
      await this.store.setAgent(agent, 'wrapup', { endedCall: true, expect: ['oncall'] });
      await this.store.scheduleWrapUp(call.agent, Date.now() + wrap * 1000);
    } else {
      await this.store.setAgent(agent, 'available', { endedCall: true, expect: ['oncall'] });
    }
  }

  /** Grava o fim da chamada no histórico e na conversa (que é encerrada). */
  private async recordEnd(call: LiveCall, final: CallStatus, cause: string, now: number) {
    const out = call.dir === 'out';
    const talk = call.answered ? Math.round((now - call.answered) / 1000) : null;
    const waited = call.enq ? Math.round(((call.answered || now) - call.enq) / 1000) : null;
    const hold = (call.holdMs ?? 0) + (call.held ? now - call.held : 0);
    this.collectRecordings(call.node, call.id);
    await this.calls.update(call.id, {
      status: final, endedAt: new Date(now), talkSeconds: talk, ...(call.answered ? {} : { waitSeconds: waited }),
      hangupCause: cause.slice(0, 60), holdSeconds: Math.round(hold / 1000),
      ...(call.qmos ? { rtt: call.qrtt, jitter: call.qjit, loss: call.qloss, mos: call.qmos } : {}),
    });
    const conv = await this.conversations.findOneBy({ id: call.conv });
    if (conv) {
      const text = out ? (final === 'completed' ? `Ligação encerrada. Duração: ${fmtDuration(talk ?? 0)}` : `Ligação não completada: ${cause}`)
        : final === 'completed' ? `Chamada encerrada. Duração: ${fmtDuration(talk ?? 0)}`
        : final === 'callback' ? `Cliente desligou após pedir retorno (${fmtDuration(waited ?? 0)} na fila)`
        : final === 'closed_hours' ? 'Chamada fora do horário de atendimento'
        : final === 'unanswered' ? `Chamada encerrada sem atendimento após ${fmtDuration(waited ?? 0)} na fila`
        : call.enq ? `Chamada abandonada após ${fmtDuration(waited ?? 0)} na fila` : 'Cliente desligou na URA';
      await this.note(conv, `📞 ${text}`, { event: 'end', callId: call.id, status: final, talkSeconds: talk, waitSeconds: waited });
      await this.conversations.update(conv.id, { status: 'closed', closedAt: new Date(now), ...(conv.departmentId || !call.dept ? {} : { departmentId: call.dept }) });
      await this.messaging.emitConversation(conv.id);
    }
  }

  // ---------------- Pesquisa ao fim da ligação ----------------

  /** Atendente desligou e a fila tem pesquisa: a conversa termina e o cliente fica para dar a nota. */
  private async startSurvey(call: LiveCall, cause: string): Promise<boolean> {
    if (call.status !== 'answered' || call.dir === 'out') return false;
    const rt = (await this.queues.runtime(call.tenantId)).get(call.queue ?? '');
    if (!rt?.queue.survey || !(await this.hasPrompt(call.channelId, 'pesquisa'))) return false;
    await this.sampleQuality(call); // última medida, ainda com os dois lados na ponte
    const fresh = await this.store.getCall(call.id);
    if (!fresh || fresh.status !== 'answered') return false;
    await this.stopPlayback(fresh);
    await this.monitors.endForCall(call.id);
    await this.ari.quiet(call.node, 'DELETE', `/channels/${call.achan}`);
    if (call.bridge) await this.ari.quiet(call.node, 'DELETE', `/bridges/${call.bridge}`);
    if (fresh.held) {
      await this.ari.quiet(call.node, 'DELETE', `/channels/${call.chan}/moh`);
      await this.ari.quiet(call.node, 'DELETE', `/channels/${call.chan}/mute`, { direction: 'in' });
    }
    const patch = { status: 'survey' as CallStatus, agent: '', achan: '', bridge: '', held: 0, step: '' as const, ivrUntil: Date.now() + 60_000 };
    await this.store.patchCall(call.id, patch);
    await this.wrapUp(fresh);
    this.emitAgent(fresh.agent);
    await this.recordEnd(fresh, 'completed', cause, Date.now());
    const survey: LiveCall = { ...fresh, ...patch };
    if (!(await this.play(survey, 'pesquisa'))) await this.hangupCustomer(survey, cause);
    this.board(call.tenantId);
    await this.dispatch(call.tenantId);
    return true;
  }

  private async surveyAnswer(call: LiveCall, digit: string) {
    if (call.step === 'done' || !/^[1-5]$/.test(digit)) return;
    const rating = Number(digit);
    const now = new Date();
    await this.stopPlayback(call);
    await this.store.patchCall(call.id, { step: 'done', ivrUntil: Date.now() + 30_000 });
    await this.calls.update(call.id, { rating });
    // Mesma nota da pesquisa de satisfação do chat: entra nos relatórios de satisfação.
    await this.conversations.update(call.conv, { csatScore: rating, csatAskedAt: now, csatAnsweredAt: now });
    const conv = await this.conversations.findOneBy({ id: call.conv });
    if (conv) await this.note(conv, `⭐ Cliente deu nota ${rating} de 5 ao atendimento por telefone`, { event: 'rating', callId: call.id, rating }, true);
    const fresh: LiveCall = { ...call, step: 'done', playback: '' };
    if (!(await this.play(fresh, 'pesquisa_obrigado'))) await this.hangupCustomer(fresh, 'pesquisa respondida');
  }

  private async sampleQuality(call: LiveCall) {
    const q = await this.metrics.sample(call.node, call.chan);
    await this.store.patchCall(call.id, { sampledAt: Date.now(), ...(q ? { qrtt: q.rtt, qjit: q.jitter, qloss: q.loss, qmos: q.mos } : {}) });
  }

  private async hangupCustomer(call: LiveCall, cause: string) {
    await this.ari.quiet(call.node, 'DELETE', `/channels/${call.chan}`);
    await this.finish(call, cause);
  }

  /** Busca a gravação no Asterisk, guarda cifrada como anexo da conversa e apaga do Asterisk. */
  private async saveRecording(node: number, name: string, duration: number) {
    const m = /^omni_([0-9a-f]{32})_\d+$/.exec(name);
    if (!m) return;
    const h = m[1]!;
    const callId = `${h.slice(0, 8)}-${h.slice(8, 12)}-${h.slice(12, 16)}-${h.slice(16, 20)}-${h.slice(20)}`;
    const call = await this.calls.findOneBy({ id: callId });
    if (!call) return;
    // O aviso do Asterisk e a busca no fim da chamada podem chegar juntos: só um salva.
    const unlock = await this.store.lock(`rec:${name}`, 120_000);
    if (!unlock) return;
    try {
      // Já salva antes (só faltou apagar do Asterisk): não duplica.
      if (await this.messageRepo.createQueryBuilder('m').where('m.conversationId = :conv', { conv: call.conversationId }).andWhere(`m.meta->>'recordingName' = :name`, { name }).getExists()) {
        await this.ari.quiet(node, 'DELETE', `/recordings/stored/${name}`);
        return;
      }
      const file = await this.ari.request<Buffer>(node, 'GET', `/recordings/stored/${name}/file`);
      if (!Buffer.isBuffer(file) || file.length < 44) throw new Error('arquivo vazio');
      const audio = await compactRecording(file);
      const { media } = await this.media.save(
        { tenantId: call.tenantId, conversationId: call.conversationId, buffer: audio.buffer, mimeType: audio.mimeType, fileName: `gravacao-${call.direction === 'out' ? call.toNumber : call.fromNumber}-${call.startedAt.toISOString().slice(0, 10)}.${audio.ext}` },
        undefined, MAX_RECORDING_BYTES, 'recording',
      );
      if (!call.recordingMediaId) await this.calls.update(call.id, { recordingMediaId: media.id });
      // Sem o aviso do Asterisk não há duração: calcula pelo tamanho do WAV.
      const secs = Math.round(duration || (file.length - 44) / (file.readUInt32LE(28) || 16_000));
      const conv = await this.conversations.findOneBy({ id: call.conversationId });
      if (conv) {
        const msg = await this.messaging.save(conv, {
          senderType: 'system', type: 'audio', mediaId: media.id, internal: true,
          body: `Gravação da chamada${secs ? ` (${fmtDuration(secs)})` : ''}`, meta: { callId: call.id, recording: true, recordingName: name },
        });
        await this.messaging.publish(conv, msg);
      }
      void this.transcription.enqueue(media.id, 'call').catch(() => undefined);
      await this.ari.quiet(node, 'DELETE', `/recordings/stored/${name}`);
    } catch (err) {
      this.logger.error(`Gravação ${name} não foi salva (continua no Asterisk): ${(err as Error).message}`);
    } finally {
      await unlock();
    }
  }

  // ---------------- Relógio da central ----------------

  private ticks = 0;

  private async onTick() {
    const now = Date.now();
    try {
      // Fim do pós-atendimento
      for (const userId of await this.store.dueWrapUps(now)) {
        if (!(await this.store.clearWrapUp(userId))) continue;
        const a = await this.store.getAgent(userId);
        if (a?.status !== 'wrapup') continue;
        if (await this.store.setAgent(a, 'available', { expect: ['wrapup'] })) {
          this.emitAgent(userId);
          await this.dispatch(a.tenantId);
        }
      }
      if (this.ticks++ % 2 === 0) await this.enqueueCallbacks();
      for (const tenantId of await this.store.tenantsWithCalls()) {
        const calls = await this.store.getCalls(await this.store.activeCallIds(tenantId));
        if (!calls.length) { await this.store.forgetTenant(tenantId); continue; }
        // Rede de segurança: chamada esperando e alguém livre, mas nenhum evento disparou a distribuição.
        // (É aqui também que entram as reservas e vence o "atendente preferencial".)
        if (calls.some((c) => c.status === 'queued')) await this.dispatch(tenantId);
        const channelIds = [...new Set(calls.map((c) => c.channelId))];
        const chans = new Map((await this.channels.findBy({ id: In(channelIds) })).map((c) => [c.id, c]));
        const queues = await this.queues.runtime(tenantId);
        for (const c of calls) {
          const channel = chans.get(c.channelId) ?? null;
          const v = this.settings(channel);
          const rt = queues.get(c.queue ?? '');
          if (c.status === 'queued' && rt?.queue.agingSeconds) await this.age(c, rt);
          if (c.status === 'survey') {
            if (c.ivrUntil && now > c.ivrUntil) void this.run(c.chan, () => this.hangupCustomer(c, 'pesquisa sem resposta'));
            continue;
          }
          if (c.status === 'answered' && now - (c.sampledAt || c.answered) >= QUALITY_MS) void this.run(c.chan, () => this.sampleQuality(c));
          // Ligação de saída longa demais (esquecida aberta, ou fraude): encerra no tempo máximo do canal.
          const maxMinutes = c.dir === 'out' && c.status === 'answered' ? outboundRules(channel?.settings?.voice?.outbound).maxMinutesPerCall : 0;
          if (maxMinutes && c.answered && now - c.answered > maxMinutes * 60_000) {
            void this.run(c.chan, () => this.hangupCustomer(c, `tempo máximo de ${maxMinutes} min`));
            continue;
          }
          if (c.cb && c.status === 'queued') {
            if (now - c.started > 24 * 3600_000) void this.run(c.chan, () => this.finish(c, 'retorno expirado'));
            continue;
          }
          if (c.dir === 'out' && !(c.cb && c.status === 'ringing')) {
            // Segurança das ligações de saída: o Asterisk não avisou o fim do toque.
            if (c.status === 'ringing' && now - c.ringAt > 45_000) void this.run(c.chan, () => this.finish(c, 'atendente não atendeu'));
            else if (c.status === 'dialing' && now - c.ringAt > 100_000) void this.run(c.chan, () => this.finish(c, 'não atendeu'));
            else if (now - c.started > 12 * 3600_000) void this.run(c.chan, () => this.finish(c, 'limite de 12 h'));
            continue;
          }
          if (c.status === 'ivr' && c.step === 'doc' && c.ivrUntil && now > c.ivrUntil) {
            void this.run(c.chan, () => this.documentEntered(c.id));
          } else if (c.status === 'ivr' && c.ivrUntil && now > c.ivrUntil) {
            void this.run(c.chan, () => this.toQueue(c.id, this.defaultQueue(channel), 0, 'URA: nenhuma tecla'));
          } else if (c.status === 'queued' && c.enq && now - (c.qenq || c.enq) > (rt?.queue.maxWaitSeconds ?? v.maxWaitSeconds) * 1000) {
            void this.run(c.chan, () => this.timeoutQueue(c.id));
          } else if (c.status === 'queued' && rt && this.announceDue(c, rt, now)) {
            void this.run(c.chan, () => this.announce(c.id));
          } else if (c.status === 'ringing' && c.ringAt && now - c.ringAt > ((rt?.queue.ringSeconds ?? v.ringSeconds) + 10) * 1000) {
            // Segurança: o Asterisk não avisou o fim do toque. Desliga a(s) perna(s) e segue para o próximo.
            void this.run(c.chan, async () => {
              for (const [leg] of this.legs(c)) {
                await this.ari.quiet(c.node, 'DELETE', `/channels/${leg}`);
                await this.agentLegGone(c.id, leg, 19, 'sem resposta');
              }
            });
          } else if (c.status !== 'queued' && now - c.started > 12 * 3600_000) {
            void this.run(c.chan, () => this.finish(c, 'limite de 12 h'));
          }
        }
      }
    } catch (err) {
      this.logger.warn(`Relógio da central: ${(err as Error).message}`);
    }
  }

  /** Envelhecimento: quanto mais espera, maior a prioridade (sem perder a ordem de chegada). */
  private async age(c: LiveCall, rt: QueueRuntime) {
    const prio = Math.min(9, (c.bprio ?? c.prio) + Math.floor((Date.now() - c.enq) / 1000 / rt.queue.agingSeconds));
    if (prio === c.prio) return;
    await this.store.patchCall(c.id, { prio });
    await this.store.rescore(c.tenantId, rt.id, c.id, queueScore(prio, c.enq));
    c.prio = prio;
  }

  /** Espera máxima da fila: transbordo ou encerra com aviso. */
  private async timeoutQueue(callId: string): Promise<void> {
    const call = await this.store.getCall(callId);
    if (!call || call.status !== 'queued' || call.cb) return;
    const rt = (await this.queues.runtime(call.tenantId)).get(call.queue ?? '');
    if (!rt) return this.toQueue(call.id, call.dept, call.bprio ?? call.prio, 'Fila removida');
    await this.applyOverflow(call, rt, await this.channels.findOneBy({ id: call.channelId }), 'timeout');
  }

  private announceDue(c: LiveCall, rt: QueueRuntime, now: number) {
    const every = rt.queue.announceSeconds || (rt.queue.callback ? 30 : 0);
    return !!every && now - Math.max(c.announcedAt ?? 0, c.qenq || c.enq) >= every * 1000;
  }

  /** Anuncia a posição na fila e oferece o retorno. */
  private async announce(callId: string) {
    const call = await this.store.getCall(callId);
    if (!call || call.status !== 'queued') return;
    const rt = (await this.queues.runtime(call.tenantId)).get(call.queue ?? '');
    if (!rt) return;
    // O aviso da fila ainda está tocando: anuncia no próximo ciclo, sem cortar.
    if (call.playback && call.playback === call.intro) return;
    await this.store.patchCall(call.id, { announcedAt: Date.now() });
    const channel = await this.channels.findOneBy({ id: call.channelId });
    const medias: string[] = [];
    const pos = await this.store.position(call.tenantId, rt.id, call.id);
    const phrase = (pos && pos <= 10 ? `posicao_${pos}` : 'posicao_mais') as PromptName;
    if (rt.queue.announceSeconds && pos && (await this.hasPrompt(call.channelId, phrase))) {
      medias.push(`sound:omnidesk/${call.channelId}/${phrase}`);
    }
    if (rt.queue.callback && this.callbackNumber(call, channel) && (await this.hasPrompt(call.channelId, 'oferta_retorno'))) {
      medias.push(`sound:omnidesk/${call.channelId}/oferta_retorno`);
    }
    if (!medias.length) return;
    // A música de espera para durante o anúncio e volta quando ele termina (PlaybackFinished).
    await this.stopPlayback(call);
    await this.playMedia(call, medias.join(','));
  }

  // =====================================================================================
  // Ações do painel
  // =====================================================================================

  /** Credenciais do softphone do próprio atendente (só ele recebe; a senha não é guardada). */
  async softphone(user: AuthUser) {
    if (!this.ari.enabled) throw new NotFoundException('PABX não configurado neste servidor');
    const hasVoice = await this.channels.existsBy({ tenantId: user.tenantId, type: 'voice', active: true });
    if (!hasVoice) throw new NotFoundException('Sua empresa ainda não tem um canal de voz');
    const u = await this.users.findOneByOrFail({ id: user.id });
    const endpoint = agentEndpoint(u.id);
    if (!this.asteriskConfig.hasEndpoint(endpoint)) await this.asteriskConfig.sync();
    // Com Kamailio: senha temporária assinada (o painel pede outra quando vence). Sem: senha do ramal no Asterisk.
    const creds = config.voice.sipProxy
      ? kamailioCredentials(endpoint)
      : { authorizationUser: endpoint, password: agentSipPassword(u.id, u.tokenVersion) };
    return {
      wsUrl: config.voice.sipWsUrl,
      uri: `sip:${endpoint}@${config.voice.sipDomain}`,
      username: endpoint,
      authorizationUser: creds.authorizationUser,
      password: creds.password,
      displayName: u.name,
      iceServers: config.voice.iceServers,
    };
  }

  /** Dados para a página pública do interfone. A credencial só serve para chamar a fila deste canal. */
  async intercom(key: string) {
    const ch = await this.channels.findOneBy({ publicKey: key, type: 'voice', active: true });
    if (!ch?.settings?.intercom || !this.ari.enabled || config.voice.sipProxy) throw new NotFoundException('Interfone não encontrado');
    const endpoint = intercomEndpoint(ch.id);
    if (!this.asteriskConfig.hasEndpoint(endpoint)) await this.asteriskConfig.sync();
    return {
      name: ch.name, wsUrl: config.voice.sipWsUrl, domain: config.voice.sipDomain, username: endpoint,
      password: intercomSipPassword(ch.id, ch.publicKey), iceServers: config.voice.iceServers,
    };
  }

  /** Lista de ramais da empresa (quem é quem e quem está com o telefone ligado). */
  async extensions(user: AuthUser) {
    if (!this.ari.enabled || config.voice.sipProxy) return [];
    const numbers = await this.asteriskConfig.extensions(user.tenantId);
    const users = await this.users.find({ where: { tenantId: user.tenantId, active: true }, order: { createdAt: 'ASC' } });
    return Promise.all(users.map(async (u) => ({
      userId: u.id, name: u.name, number: numbers.get(u.id) ?? '', online: await this.endpointOnline(u.id).catch(() => false),
    })));
  }

  async myState(user: AuthUser) {
    const a = await this.store.getAgent(user.id);
    const call = a?.call ? await this.store.getCall(a.call) : null;
    const dept = call?.dept ? await this.departments.findOneBy({ id: call.dept }) : null;
    const mon = await this.monitors.current(user.id);
    const watched = mon ? await this.store.getCall(mon.callId) : null;
    const watchedAgent = watched?.agent ? await this.users.findOne({ where: { id: watched.agent }, select: { id: true, name: true } }) : null;
    return {
      enabled: this.ari.enabled, connected: await this.ari.connected(),
      device: this.ari.enabled && (await this.asteriskConfig.endpointFor(user.id)).startsWith('d_') ? 'desk' : 'web',
      monitoring: mon ? { ...mon, contactName: watched?.contactName ?? '', agentName: watchedAgent?.name ?? '' } : null,
      status: a?.status ?? 'offline', since: a?.since ?? null, reason: a?.reason ?? '',
      call: call && !['completed', 'abandoned'].includes(call.status) ? this.callView(call, dept?.name) : null,
    };
  }

  /** Atendente entra/sai do PABX ou pausa. Para ficar disponível, o ramal (softphone) precisa estar registrado. */
  async setMyState(user: AuthUser, status: 'available' | 'paused' | 'offline', reason?: string) {
    if (!this.ari.enabled) throw new NotFoundException('PABX não configurado neste servidor');
    const cur = await this.store.getAgent(user.id);
    if (cur && ['ringing', 'oncall'].includes(cur.status) && status !== 'available') {
      throw new ConflictException('Termine a chamada atual antes de mudar o status');
    }
    if (cur?.status === 'oncall' || cur?.status === 'ringing') return this.myState(user);
    if (status === 'available') {
      if (!(await this.memberOfAny(user))) throw new BadRequestException('Você não está em nenhum setor: peça ao administrador para incluir você numa fila');
      if (!(await this.endpointOnline(user.id))) throw new BadRequestException(await this.offlineMessage(user.id));
    }
    await this.setAgentStatus(user.tenantId, user.id, status, status === 'paused' ? (reason?.slice(0, 60) || 'Pausa') : '');
    if (status === 'available') await this.dispatch(user.tenantId);
    return this.myState(user);
  }

  // =====================================================================================
  // Ligações de saída (clicar para ligar)
  // =====================================================================================

  /**
   * Atendente liga para o cliente. Primeiro toca o ramal dele (o telefone do painel atende sozinho); quando ele
   * atende, a central liga para o cliente pelo tronco da operadora e junta os dois.
   *
   * Proteção contra fraude de tarifação: só tipos de número liberados no canal (internacional desligado por padrão,
   * 0500/0900 sempre bloqueados), limite por atendente por hora, por empresa por dia e simultâneas, horário de
   * atendimento opcional, e discagem livre (número digitado) só para quem o administrador liberar.
   *
   * `desk`: a ligação nasceu no teclado do telefone de mesa, que já está na linha (não precisa tocar o ramal).
   */
  async dial(user: AuthUser, dto: { conversationId?: string; number?: string; channelId?: string }, desk?: { node: number; chan: string }) {
    if (!this.ari.enabled) throw new NotFoundException('PABX não configurado neste servidor');
    const tenantId = user.tenantId;

    // 1) De onde vem o número: da conversa (contato) ou digitado.
    let source: Conversation | null = null;
    let sourceContact: Contact | null = null;
    if (dto.conversationId) {
      source = await this.conversations.findOneBy({ id: dto.conversationId, tenantId });
      if (!source) throw new NotFoundException('Conversa não encontrada');
      if (!(await this.canSeeConversation(user, source))) throw new ForbiddenException('Você não tem acesso a esta conversa');
      sourceContact = await this.contacts.findOneBy({ id: source.contactId, tenantId });
    }
    // Número que veio pelo próprio canal (ligação/WhatsApp). Telefone digitado por atendente não vale como "do contato".
    const phoneTyped = !!sourceContact?.phoneTyped;
    const channelNumber = sourceContact && (sourceContact.channelType === 'voice' || sourceContact.channelType === 'whatsapp')
      && (!phoneTyped || (await this.conversations.existsBy({ tenantId, contactId: sourceContact.id, lastInboundAt: Not(IsNull()) })))
      ? sourceContact.externalId : '';
    const contactNumber = sourceContact?.phone || channelNumber;
    const trusted = [phoneTyped ? '' : sourceContact?.phone, channelNumber].filter((n): n is string => !!n);
    const typed = (dto.number ?? '').trim();
    const input = typed || contactNumber || '';
    if (!input) throw new BadRequestException('Este contato não tem telefone. Digite o número.');

    // 2) Canal de voz (tronco) usado para sair.
    const { channel, shown } = await this.outboundLine(user, source, dto.channelId);
    const rules = outboundRules(channel.settings?.voice?.outbound);
    if (!rules.enabled) throw new ForbiddenException('Ligações de saída estão desligadas neste canal. O administrador libera em Configurações › Telefonia (PABX).');
    if (!channel.settings?.trunk?.host) throw new BadRequestException('O canal de voz não tem operadora (tronco) configurada');

    // 3) Número: formato, tipo liberado, discagem livre.
    let num;
    try {
      num = parseNumber(input, rules);
    } catch (err) {
      if (err instanceof NumberError) throw new BadRequestException(err.message);
      throw err;
    }
    const fromContact = trusted.some((n) => numberVariants(num, rules.localDdd).includes(n.replace(/[^\d+]/g, '')) || this.sameNumber(n, num.e164, rules));
    if (!fromContact) {
      const allowed = rules.manualDial === 'everyone' || (rules.manualDial === 'supervisors' && isSupervisor(user));
      if (!allowed) {
        throw new ForbiddenException(phoneTyped && !typed
          ? 'Este telefone foi digitado à mão (não veio do canal). Peça ao supervisor para ligar ou para confirmar o número no contato.'
          : 'Você só pode ligar para contatos das suas conversas. Peça ao supervisor para liberar a discagem livre.');
      }
    }
    const blocked = checkAllowed(num, rules);
    if (blocked) {
      await this.audit.log({ tenantId, userId: user.id, action: 'voice.outbound_blocked', entity: 'channel', entityId: channel.id, meta: { number: num.e164, reason: blocked } });
      throw new ForbiddenException(blocked);
    }
    if (rules.onlyBusinessHours) {
      const tenant = await this.tenants.findOneBy({ id: tenantId });
      if (!isOpen(tenant?.settings?.businessHours)) throw new ForbiddenException('Ligações de saída só no horário de atendimento');
    }

    // 4) Atendente: precisa estar no PABX, com o ramal conectado e sem outra chamada.
    const agent = await this.store.getAgent(user.id);
    const prev = agent?.status ?? 'offline';
    // O telefone de mesa disca mesmo com o atendente fora do PABX (e ele continua fora depois da ligação).
    if (!['available', 'paused', 'wrapup', ...(desk ? ['offline'] : [])].includes(prev)) {
      throw new ConflictException(prev === 'offline' ? 'Entre no PABX (telefone do painel) antes de ligar' : 'Você já está em uma chamada');
    }
    if (!desk && !(await this.endpointOnline(user.id))) throw new BadRequestException(await this.offlineMessage(user.id));

    // 5) Limites (trava por empresa para os simultâneos não passarem do teto com cliques ao mesmo tempo).
    const release = await this.store.lock(`out:${tenantId}`, 5_000);
    if (!release) throw new HttpException('Muitas ligações sendo iniciadas agora. Tente de novo.', HttpStatus.TOO_MANY_REQUESTS);
    const hourKey = `out:a:${user.id}:${Math.floor(Date.now() / 3_600_000)}`;
    const dayKey = `out:d:${tenantId}:${new Date().toISOString().slice(0, 10)}`;
    let counted = false;
    let call: LiveCall;
    let source2 = source;
    try {
      const busy = await this.store.busy(tenantId, channel.id);
      if (busy.out >= rules.maxConcurrent) {
        throw new HttpException(`Limite de ${rules.maxConcurrent} ligações de saída ao mesmo tempo atingido`, HttpStatus.TOO_MANY_REQUESTS);
      }
      const maxCalls = channel.settings?.trunk?.maxCalls;
      if (maxCalls && busy.line >= maxCalls) {
        throw new HttpException('Todas as linhas da operadora estão ocupadas', HttpStatus.TOO_MANY_REQUESTS);
      }
      if (rules.maxMinutesPerDay && (await this.outboundSeconds(tenantId)) >= rules.maxMinutesPerDay * 60) {
        await this.audit.log({ tenantId, userId: user.id, action: 'voice.outbound_blocked', entity: 'channel', entityId: channel.id, meta: { number: num.e164, reason: 'limite de minutos' } });
        throw new HttpException(`A empresa chegou ao limite de ${rules.maxMinutesPerDay} minutos de ligações de saída nas últimas 24 horas`, HttpStatus.TOO_MANY_REQUESTS);
      }
      if (!(await this.store.bump(hourKey, 3_700, rules.maxPerAgentHour))) {
        await this.audit.log({ tenantId, userId: user.id, action: 'voice.outbound_blocked', entity: 'channel', entityId: channel.id, meta: { number: num.e164, reason: 'limite por hora' } });
        throw new HttpException(`Você chegou ao limite de ${rules.maxPerAgentHour} ligações por hora`, HttpStatus.TOO_MANY_REQUESTS);
      }
      if (!(await this.store.bump(dayKey, 2 * 86_400, rules.maxPerDay))) {
        await this.store.unbump(hourKey);
        await this.audit.log({ tenantId, userId: user.id, action: 'voice.outbound_blocked', entity: 'channel', entityId: channel.id, meta: { number: num.e164, reason: 'limite por dia' } });
        throw new HttpException(`A empresa chegou ao limite de ${rules.maxPerDay} ligações de saída hoje`, HttpStatus.TOO_MANY_REQUESTS);
      }
      counted = true;
      const ok = await this.store.setAgent({ userId: user.id, tenantId, name: user.name }, 'oncall', { expect: [prev as AgentVoiceStatus] });
      if (!ok) throw new ConflictException('Seu status mudou agora (talvez uma chamada chegou). Tente de novo.');
      if (prev === 'wrapup') await this.store.clearWrapUp(user.id);

      // 6) Contato e conversa de voz (a ligação fica registrada como qualquer chamada).
      const variants = numberVariants(num, rules.localDdd);
      let contact = await this.contacts.findOne({ where: { tenantId, channelType: 'voice', externalId: In(variants) } });
      if (!contact) {
        contact = await this.contacts.save(this.contacts.create({
          tenantId, channelType: 'voice', externalId: num.national, phone: num.e164,
          name: (sourceContact?.name || num.e164).slice(0, 120),
        }));
      }
      const now = new Date();
      const conv = await this.conversations.save(this.conversations.create({
        tenantId, contactId: contact.id, channelId: channel.id, departmentId: source?.departmentId ?? null,
        status: 'open', assignedUserId: user.id, assignedAt: now, lastMessageAt: now,
      }));
      const node = desk?.node ?? this.outNode();
      call = {
        id: randomUUID(), tenantId, channelId: channel.id, node, chan: `omni-c-${randomUUID()}`, conv: conv.id, contact: contact.id,
        contactName: contact.name, from: '', to: num.e164, status: 'ringing', dept: source?.departmentId ?? '', prio: 0, enq: 0,
        started: now.getTime(), answered: 0, agent: user.id, achan: desk?.chan ?? `omni-a-${randomUUID()}`, bridge: '', rec: '', ivrUntil: 0,
        ringAt: now.getTime(), playback: '', held: 0, transfers: 0, missed: 0, target: '',
        dir: 'out', dial: dialString(num, rules), shown, prev, prevReason: agent?.reason ?? '',
      };
      await this.store.createCall(call);
      await this.store.mapChannel(call.achan, `a:${call.id}`);
      await this.store.setAgent({ userId: user.id, tenantId, name: user.name }, 'oncall', { call: call.id, expect: ['oncall'] });
      await this.calls.insert({
        id: call.id, tenantId, channelId: channel.id, conversationId: conv.id, contactId: contact.id, direction: 'out',
        fromNumber: shownFrom(channel.settings?.trunk, shown, channel.name), toNumber: num.e164, status: 'ringing',
        startedAt: now, agentUserId: user.id, departmentId: source?.departmentId ?? null,
      });
      source2 = source && source.id !== conv.id ? source : null;
    } catch (err) {
      if (counted) {
        await this.store.unbump(hourKey);
        await this.store.unbump(dayKey);
        await this.store.setAgent({ userId: user.id, tenantId }, prev as AgentVoiceStatus, { reason: agent?.reason ?? '', expect: ['oncall'] });
      }
      throw err;
    } finally {
      await release();
    }

    const conv = await this.conversations.findOneByOrFail({ id: call.conv });
    await this.note(conv, `📞 Ligação para ${num.e164} feita por ${user.name}`, { event: 'start', callId: call.id, direction: 'out' });
    if (source2) await this.note(source2, `📞 ${user.name} ligou para ${num.e164}`, { event: 'outbound', callId: call.id, conversationId: conv.id }, true);
    await this.audit.log({ tenantId, userId: user.id, action: 'voice.outbound', entity: 'voice_call', entityId: call.id, meta: { number: num.e164, kind: num.kind, ...(shown ? { shown } : {}), ...(desk ? { desk: true } : {}) } });
    this.emitAgent(user.id, 'oncall', { call, departmentName: '' });
    this.board(tenantId);

    if (desk) {
      // O aparelho já está na linha: atende (abre o áudio) e segue como se o atendente tivesse aceitado o toque.
      await this.run(call.chan, async () => {
        if (await this.ari.quiet(call.node, 'POST', `/channels/${call.achan}/answer`)) await this.outAgentAnswered(call.id, call.achan);
        else await this.finish(call, 'cancelada pelo atendente');
      });
      return { callId: call.id, conversationId: call.conv, number: num.e164 };
    }

    // 7) Toca o ramal do atendente. O telefone do painel reconhece o cabeçalho e atende sozinho.
    const endpoint = await this.asteriskConfig.dialFor(user.id);
    try {
      await this.ari.request(call.node, 'POST', `/channels/${call.achan}`, {
        endpoint, app: config.voice.app, appArgs: `out,${call.id}`, timeout: 30,
        callerId: `"Ligando: ${call.contactName.replace(/"/g, '')}" <${num.e164}>`,
      }, { variables: { 'PJSIP_HEADER(add,X-OmniDesk-Call)': call.id } });
    } catch (err) {
      this.logger.warn(`Ramal de ${user.id} indisponível para ligar: ${(err as Error).message}`);
      await this.run(call.chan, () => this.finish(call, 'ramal do atendente fora do ar'));
      throw new BadRequestException('Não foi possível chamar o seu ramal. Confira o telefone do painel.');
    }
    return { callId: call.id, conversationId: call.conv, number: num.e164 };
  }

  /**
   * Número de fora discado no teclado do telefone de mesa ou ATA. Vale o mesmo que o botão Ligar: linha e número do
   * ramal, tipos liberados, limites, discagem livre e gravação. Recusada, a ligação cai e o motivo aparece no painel.
   */
  private async deskDial(node: number, chan: AriChannel, dialed: string) {
    const id = deskUserId(chan);
    const u = id ? await this.users.findOneBy({ id, active: true }) : null;
    if (!u) {
      await this.ari.quiet(node, 'DELETE', `/channels/${chan.id}`, { reason_code: '21' });
      return;
    }
    try {
      await this.dial({ id: u.id, tenantId: u.tenantId, role: u.role, name: u.name }, { number: dialed }, { node, chan: chan.id });
    } catch (err) {
      const known = err instanceof HttpException;
      const reason = known ? err.message : 'não foi possível completar agora';
      if (!known) this.logger.error(`Telefone de mesa de ${u.id}: ${(err as Error).message}`);
      await this.ari.quiet(node, 'DELETE', `/channels/${chan.id}`, { reason_code: '21' });
      await this.audit.log({ tenantId: u.tenantId, userId: u.id, action: 'voice.desk_refused', entity: 'user', entityId: u.id, meta: { number: dialed.slice(0, 30), reason } });
      this.realtime.toAgents([rooms.user(u.id)], 'voice_notice', { text: `Telefone de mesa, ${dialed.slice(0, 30)}: ${reason}` });
    }
  }

  /** O atendente atendeu a própria ligação: põe ele numa ponte (ouvindo o toque) e liga para o cliente. */
  private async outAgentAnswered(callId: string, agentChan: string) {
    const call = await this.store.getCall(callId);
    if (!call || call.status !== 'ringing' || call.achan !== agentChan) {
      await this.ari.quiet(call?.node ?? 0, 'DELETE', `/channels/${agentChan}`);
      return;
    }
    const bridge = `omni-b-${call.id}-0`;
    try {
      await this.ari.request(call.node, 'POST', `/bridges/${bridge}`, { type: TALK_BRIDGE, name: `call-${call.id}` });
      await this.ari.request(call.node, 'POST', `/bridges/${bridge}/addChannel`, { channel: agentChan });
      await this.ari.quiet(call.node, 'POST', `/channels/${agentChan}/ring`);
    } catch (err) {
      this.logger.warn(`Ligação ${call.id}: ponte não criada: ${(err as Error).message}`);
      await this.ari.quiet(call.node, 'DELETE', `/bridges/${bridge}`);
      return this.finish(call, 'falha na central');
    }
    await this.store.patchCall(call.id, { status: 'dialing', bridge, ringAt: Date.now() });
    await this.calls.update(call.id, { status: 'dialing' });
    const line = await this.channels.findOneBy({ id: call.channelId });
    const { callerId, variables } = callerIdParts(line?.settings?.trunk, call.shown ?? '');
    try {
      await this.ari.request(call.node, 'POST', `/channels/${call.chan}`, {
        endpoint: `PJSIP/${call.dial}@${trunkEndpoint(call.channelId)}`, app: config.voice.app, appArgs: `outc,${call.id}`, timeout: 60, callerId,
      }, variables && { variables });
    } catch (err) {
      // Tronco fora do ar (o Asterisk nem chega a discar).
      this.logger.warn(`Ligação ${call.id}: operadora recusou: ${(err as Error).message}`);
      const dialing: LiveCall = { ...call, status: 'dialing', bridge };
      if (!(await this.dialBackup(dialing))) return this.finish(dialing, 'operadora indisponível');
    }
    this.emitAgent(call.agent, 'oncall', { call: { ...call, status: 'dialing' }, departmentName: '' });
    this.board(call.tenantId);
  }

  /**
   * A operadora da linha falhou antes de o cliente atender: disca uma vez pela linha reserva, se houver.
   * A chamada continua sendo da linha original (gravação, pesquisa e relatórios); só o caminho muda.
   */
  private async dialBackup(call: LiveCall): Promise<boolean> {
    if (call.via) return false;
    const line = await this.channels.findOneBy({ id: call.channelId, tenantId: call.tenantId });
    const backupId = line?.settings?.voice?.outbound?.backupChannelId;
    if (!line || !backupId || backupId === line.id) return false;
    const backup = await this.channels.findOneBy({ id: backupId, tenantId: call.tenantId, type: 'voice', active: true });
    if (!backup?.settings?.trunk?.host) return false;
    const max = backup.settings.trunk.maxCalls;
    if (max && (await this.store.busy(call.tenantId, backup.id)).line >= max) return false;
    let dial: string;
    try {
      // O número já passou pelas regras da linha original; a reserva só muda o formato que a operadora dela espera.
      dial = dialString(parseNumber(call.to, outboundRules(line.settings.voice?.outbound)), outboundRules(backup.settings.voice?.outbound));
    } catch {
      return false;
    }
    // O número do ramal é da linha que falhou: a operadora da reserva só aceita os dela.
    const shown = pickNumber(backup.settings.trunk);
    const { callerId, variables } = callerIdParts(backup.settings.trunk, shown);
    await this.store.patchCall(call.id, { via: backup.id, dial, shown, ringAt: Date.now() });
    try {
      await this.ari.request(call.node, 'POST', `/channels/${call.chan}`, {
        endpoint: `PJSIP/${dial}@${trunkEndpoint(backup.id)}`, app: config.voice.app, appArgs: `outc,${call.id}`, timeout: 60, callerId,
      }, variables && { variables });
    } catch (err) {
      this.logger.warn(`Ligação ${call.id}: linha reserva também recusou: ${(err as Error).message}`);
      return false;
    }
    await this.calls.update(call.id, { fromNumber: shownFrom(backup.settings.trunk, shown, backup.name) });
    const conv = await this.conversations.findOneBy({ id: call.conv, tenantId: call.tenantId });
    if (conv) await this.note(conv, `⚠️ A operadora da linha “${line.name}” falhou: ligando pela linha reserva “${backup.name}”`, { event: 'backup', callId: call.id }, true);
    await this.audit.log({ tenantId: call.tenantId, userId: call.agent, action: 'voice.outbound_backup', entity: 'voice_call', entityId: call.id, meta: { line: line.id, backup: backup.id } });
    return true;
  }

  /** O cliente atendeu: entra na ponte com o atendente e começa a gravar. */
  private async outCustomerAnswered(callId: string, custChan: string) {
    const call = await this.store.getCall(callId);
    if (!call || call.status !== 'dialing' || call.chan !== custChan) {
      await this.ari.quiet(call?.node ?? 0, 'DELETE', `/channels/${custChan}`);
      return;
    }
    try {
      await this.ari.quiet(call.node, 'DELETE', `/channels/${call.achan}/ring`);
      await this.ari.request(call.node, 'POST', `/bridges/${call.bridge}/addChannel`, { channel: custChan });
    } catch (err) {
      this.logger.warn(`Ligação ${call.id}: cliente não entrou na ponte: ${(err as Error).message}`);
      return this.finish(call, 'falha ao conectar');
    }
    const channel = await this.channels.findOneBy({ id: call.channelId });
    const v = this.settings(channel);
    let rec = '';
    const notice = v.record ? await recordingNotice(call.channelId) : '';
    if (notice) {
      rec = `omni_${call.id.replace(/-/g, '')}_0`;
      try {
        // Quem recebe a ligação ouve que ela é gravada (o atendente ouve junto, e o aviso fica na gravação).
        // O aviso vem antes: se o Asterisk recusar o pedido de tocar, não grava.
        await this.ari.request(call.node, 'POST', `/bridges/${call.bridge}/play/omni-p-${randomUUID()}`, { media: notice, lang: 'pt_BR' });
        await this.ari.request(call.node, 'POST', `/bridges/${call.bridge}/record`, { name: rec, format: 'wav', ifExists: 'overwrite', beep: false, terminateOn: 'none' });
      } catch (err) {
        this.logger.warn(`Não foi possível gravar a ligação ${call.id}: ${(err as Error).message}`);
        rec = '';
      }
    }
    const now = Date.now();
    // warned: quem atendeu ouviu o aviso; se a ligação for transferida, o trecho seguinte também é gravado.
    await this.store.patchCall(call.id, { status: 'answered', rec, answered: now, warned: rec ? 1 : 0 });
    await this.calls.update(call.id, { status: 'answered', answeredAt: new Date(now), waitSeconds: Math.round((now - call.started) / 1000) });
    const conv = await this.conversations.findOneBy({ id: call.conv });
    if (conv) {
      await this.conversations.update(conv.id, { firstResponseAt: conv.firstResponseAt ?? new Date(now) });
      await this.note(conv, `📞 ${call.contactName} atendeu`, { event: 'answer', callId: call.id, direction: 'out' });
    }
    this.emitAgent(call.agent, 'oncall', { call: { ...call, status: 'answered', answered: now }, departmentName: '' });
    this.board(call.tenantId);
  }

  /** Servidor Asterisk para a ligação de saída. Sem proxy SIP, o ramal só está registrado no primeiro. */
  private outNode() {
    if (config.voice.agentDial.startsWith('PJSIP/{endpoint}') || this.ari.nodeCount <= 1) return 0;
    this.outRr = (this.outRr + 1) % this.ari.nodeCount;
    return this.outRr;
  }

  private outRr = 0;

  /** Tempo de conversa em ligações de saída nas últimas 24 horas (as em andamento contam até agora). */
  private async outboundSeconds(tenantId: string) {
    const [row] = await this.calls.query(
      `SELECT COALESCE(SUM(COALESCE("talkSeconds", EXTRACT(EPOCH FROM COALESCE("endedAt", now()) - "answeredAt"))), 0)::int AS s
       FROM voice_calls WHERE "tenantId" = $1 AND direction = 'out' AND "answeredAt" IS NOT NULL AND "startedAt" > now() - interval '24 hours'`,
      [tenantId],
    );
    return Number(row?.s ?? 0);
  }

  /**
   * Linha por onde a ligação sai. Com mais de uma linha, o atendente não escolhe a de outro setor (cada uma tem
   * as suas regras: a de um setor pode liberar o que as outras bloqueiam). A da própria conversa sempre pode, e a do
   * número que o administrador deu ao ramal também (é por ela que ele liga, salvo se escolher outra).
   */
  private async outboundLine(user: AuthUser, source: Conversation | null, wanted?: string): Promise<{ channel: Channel; shown: string }> {
    const tenantId = user.tenantId;
    const own = await this.users.findOne({ where: { id: user.id }, select: { id: true, outboundChannelId: true, outboundNumber: true } });
    const all = await this.channels.find({ where: { tenantId, type: 'voice', active: true }, order: { createdAt: 'ASC' } });
    const lines = all.filter((c) => c.settings?.trunk?.host && outboundRules(c.settings.voice?.outbound).enabled);
    const mine = async (c: Channel) => isSupervisor(user) || lines.length < 2 || !c.settings?.defaultDepartmentId || c.id === source?.channelId || c.id === own?.outboundChannelId
      || (await this.members.existsBy({ tenantId, userId: user.id, departmentId: c.settings.defaultDepartmentId }));
    // Linha do ramal desligada ou sem ligação de saída: volta à escolha de sempre.
    let channel = (wanted ? undefined : lines.find((c) => c.id === own?.outboundChannelId)) ?? all.find((c) => c.id === (wanted ?? source?.channelId));
    if (!channel && !wanted) {
      for (const c of lines) if (await mine(c)) { channel = c; break; }
      channel ??= all[0];
    }
    if (!channel) throw new NotFoundException('Sua empresa não tem um canal de voz ativo');
    if (!(await mine(channel))) throw new ForbiddenException('Esta linha é de outro setor. Use a linha do seu setor.');
    return { channel, shown: pickNumber(channel.settings?.trunk, channel.id === own?.outboundChannelId ? own.outboundNumber : null) };
  }

  /** Número que o cliente vê quando este atendente liga por esta linha. */
  private async numberOf(userId: string, line: Channel) {
    const own = await this.users.findOne({ where: { id: userId }, select: { id: true, outboundChannelId: true, outboundNumber: true } });
    return pickNumber(line.settings?.trunk, own?.outboundChannelId === line.id ? own.outboundNumber : null);
  }

  /** Operadora que identifica ligação local sem o DDD: guarda o telefone completo, para reconhecer o cliente. */
  private withLocalDdd(from: string, channel: Channel) {
    const ddd = outboundRules(channel.settings?.voice?.outbound).localDdd;
    return ddd && /^(9\d{8}|[2-5]\d{7})$/.test(from) ? ddd + from : from;
  }

  private sameNumber(a: string, e164: string, dialing: Dialing) {
    try {
      return parseNumber(a, dialing).e164 === e164;
    } catch {
      return false;
    }
  }

  private async canSeeConversation(user: AuthUser, conv: Conversation) {
    if (isSupervisor(user) || conv.assignedUserId === user.id) return true;
    if (!conv.departmentId) return !conv.assignedUserId;
    return this.members.existsBy({ departmentId: conv.departmentId, userId: user.id });
  }

  async monitor(user: AuthUser, callId: string, mode: MonitorMode, ip: string) {
    const call = await this.store.getCall(callId);
    if (!call || call.tenantId !== user.tenantId) throw new NotFoundException('Chamada não encontrada');
    return this.monitors.start(user, call, mode, ip);
  }

  stopMonitor(user: AuthUser) {
    return this.monitors.stop(user);
  }

  /** Supervisor passa uma chamada que está esperando para outra fila (mantém o tempo de chegada). */
  async moveQueued(user: AuthUser, callId: string, queueId: string, ip: string) {
    const call = await this.store.getCall(callId);
    if (!call || call.tenantId !== user.tenantId) throw new NotFoundException('Chamada não encontrada');
    if (!(await this.queues.runtime(user.tenantId)).has(queueId)) throw new NotFoundException('Fila não encontrada');
    let moved = false;
    await this.run(call.chan, async () => {
      const cur = await this.store.getCall(call.id);
      if (!cur || cur.status !== 'queued' || cur.cb || (cur.queue || cur.dept) === queueId) return;
      await this.store.dequeue(user.tenantId, cur.queue || cur.dept, cur.id);
      await this.metrics.leaveQueue(cur.id, 'transfer');
      await this.stopPlayback(cur);
      await this.store.patchCall(cur.id, { visited: '' });
      await this.toQueue(cur.id, queueId, cur.bprio ?? cur.prio, `${user.name} mudou de fila`);
      moved = true;
    });
    if (!moved) throw new ConflictException('A chamada não está mais esperando nesta fila');
    await this.audit.log({ tenantId: user.tenantId, userId: user.id, action: 'voice.move', entity: 'voice_call', entityId: call.id, meta: { queueId }, ip });
    this.board(user.tenantId);
    return { ok: true };
  }

  /** Supervisor tira um atendente da fila (pausa) ou do PABX. */
  async setAgentBySupervisor(sup: AuthUser, userId: string, status: 'available' | 'paused' | 'offline') {
    const u = await this.users.findOneBy({ id: userId, tenantId: sup.tenantId });
    if (!u) throw new NotFoundException('Atendente não encontrado');
    const cur = await this.store.getAgent(userId);
    if (cur && ['ringing', 'oncall'].includes(cur.status)) throw new ConflictException('O atendente está em chamada');
    if (status === 'available' && cur?.status !== 'paused') throw new ConflictException('O atendente não está em pausa');
    await this.setAgentStatus(sup.tenantId, userId, status, status === 'paused' ? `Pausado por ${sup.name}` : '');
    await this.audit.log({ tenantId: sup.tenantId, userId: sup.id, action: 'voice.agent_state', entity: 'user', entityId: userId, meta: { status } });
    return { ok: true };
  }

  async hangup(user: AuthUser, callId: string) {
    const call = await this.accessibleCall(user, callId);
    await this.run(call.chan, async () => {
      const why = `desligada por ${user.name}`;
      // O próprio atendente encerrando vale como desligar o telefone: o cliente ainda responde a pesquisa.
      if (call.agent === user.id && (await this.startSurvey(call, why))) return;
      await this.hangupCustomer(call, why);
    });
    return { ok: true };
  }

  async hold(user: AuthUser, callId: string, on: boolean) {
    const call = await this.accessibleCall(user, callId);
    if (call.status !== 'answered') throw new BadRequestException('A chamada não está em conversa');
    if (on) {
      // Cliente deixa de ouvir o atendente e ouve a música/aviso de espera; o atendente não ouve o cliente.
      await this.ari.quiet(call.node, 'POST', `/channels/${call.achan}/mute`, { direction: 'in' });
      await this.ari.quiet(call.node, 'POST', `/channels/${call.chan}/mute`, { direction: 'in' });
      await this.store.patchCall(call.id, { held: Date.now() });
      await this.holdAudio({ ...call, held: Date.now() });
    } else {
      await this.store.patchCall(call.id, { held: 0, holdMs: (call.holdMs ?? 0) + (call.held ? Date.now() - call.held : 0) });
      if (call.playback) await this.ari.quiet(call.node, 'DELETE', `/playbacks/${call.playback}`);
      await this.ari.quiet(call.node, 'DELETE', `/channels/${call.chan}/moh`);
      await this.ari.quiet(call.node, 'DELETE', `/channels/${call.achan}/mute`, { direction: 'in' });
      await this.ari.quiet(call.node, 'DELETE', `/channels/${call.chan}/mute`, { direction: 'in' });
    }
    this.emitAgent(call.agent);
    return { ok: true, held: on };
  }

  /** Transfere a chamada em conversa para outra fila (ou setor) ou para um atendente específico. */
  async transfer(user: AuthUser, callId: string, dto: { departmentId?: string; queueId?: string; userId?: string }) {
    const call = await this.accessibleCall(user, callId);
    if (call.status !== 'answered') throw new BadRequestException('Só é possível transferir chamada em conversa');
    const queues = await this.queues.runtime(user.tenantId);
    let queueId = call.queue || call.dept;
    if (dto.queueId || dto.departmentId) {
      const found = queues.get(dto.queueId || dto.departmentId!);
      if (!found) throw new NotFoundException(dto.queueId ? 'Fila não encontrada' : 'Setor não encontrado');
      queueId = found.id;
    }
    let target = '';
    if (dto.userId) {
      if (dto.userId === call.agent) throw new BadRequestException('A chamada já está com este atendente');
      const t = await this.users.findOneBy({ id: dto.userId, tenantId: user.tenantId, active: true });
      if (!t) throw new NotFoundException('Atendente não encontrado');
      const st = await this.store.getAgent(t.id);
      if (st?.status !== 'available') throw new ConflictException(`${t.name} não está disponível no telefone agora`);
      target = t.id;
      if (!dto.departmentId && !dto.queueId) {
        const mine = [...queues.values()].find((q) => q.members.has(t.id));
        queueId = mine?.id ?? queueId;
      }
    }
    if (!dto.departmentId && !dto.queueId && !dto.userId) throw new BadRequestException('Informe a fila, o setor ou o atendente de destino');
    const rt = queues.get(queueId) ?? [...queues.values()][0];
    if (!rt) throw new NotFoundException('Nenhuma fila cadastrada');

    await this.run(call.chan, async () => {
      const cur = await this.store.getCall(callId);
      if (!cur || cur.status !== 'answered') return;
      const oldAgent = cur.agent;
      const oldChan = cur.achan;
      // Ordem importa: a chamada já volta para a fila antes de derrubar a perna do atendente,
      // assim o fim da perna não é entendido como "atendente desligou".
      // Ligação de saída transferida passa a se comportar como recebida (fila, oferta, devolução).
      const prio = Math.min(9, (cur.bprio ?? cur.prio) + 1);
      const moved = { dept: rt.departmentId, queue: rt.id, visited: rt.id, qenq: Date.now(), prio, bprio: prio, preferred: '', announcedAt: 0, cb: '' };
      await this.store.patchCall(cur.id, { status: 'queued', agent: '', achan: '', bridge: '', rec: '', transfers: cur.transfers + 1, target, held: 0, playback: '', dir: '', enq: cur.enq || Date.now(), ...moved });
      await this.monitors.endForCall(cur.id);
      await this.ari.quiet(cur.node, 'POST', `/bridges/${cur.bridge}/removeChannel`, { channel: cur.chan });
      await this.ari.quiet(cur.node, 'DELETE', `/channels/${oldChan}`);
      await this.ari.quiet(cur.node, 'DELETE', `/bridges/${cur.bridge}`);
      if (cur.playback) await this.ari.quiet(cur.node, 'DELETE', `/playbacks/${cur.playback}`);
      await this.ari.quiet(cur.node, 'DELETE', `/channels/${cur.chan}/moh`);
      await this.ari.quiet(cur.node, 'DELETE', `/channels/${cur.chan}/mute`, { direction: 'in' });
      await this.wrapUp(cur);
      this.emitAgent(oldAgent);
      await this.calls.update(cur.id, { transfers: cur.transfers + 1, departmentId: rt.departmentId, queueId: rt.id });
      const targetUser = target ? await this.users.findOneBy({ id: target }) : null;
      const conv = await this.conversations.findOneByOrFail({ id: cur.conv });
      await this.conversations.update(conv.id, { status: 'queued', assignedUserId: null, departmentId: rt.departmentId, queuedAt: new Date() });
      const where = rt.id === rt.departmentId ? `o setor ${rt.name}` : `a fila ${rt.name}`;
      await this.note(conv, `${user.name} transferiu a chamada para ${targetUser ? targetUser.name : where}`, { event: 'transfer', callId: cur.id }, true);
      const fresh = (await this.store.getCall(cur.id))!;
      await this.store.enqueue(fresh);
      await this.metrics.enterQueue(user.tenantId, cur.id, rt.id);
      await this.queueAudio(fresh, rt);
      await this.messaging.emitConversation(conv.id);
    });
    await this.audit.log({ tenantId: user.tenantId, userId: user.id, action: 'voice.transfer', entity: 'voice_call', entityId: callId, meta: dto });
    await this.dispatch(user.tenantId);
    return { ok: true };
  }

  /** Painel ao vivo do supervisor: atendentes, filas, chamadas em curso e números do dia. */
  async board(tenantId: string): Promise<void>;
  async board(tenantId: string, build: true): Promise<unknown>;
  async board(tenantId: string, build?: true): Promise<unknown> {
    if (!build) {
      // Agrupa as atualizações: no máximo uma por segundo por empresa.
      if (this.boardTimers.has(tenantId)) return;
      this.boardTimers.set(tenantId, setTimeout(() => {
        this.boardTimers.delete(tenantId);
        void this.board(tenantId, true).then((b) => this.realtime.toAgents([rooms.supervisors(tenantId)], 'voice_board', b)).catch(() => undefined);
      }, 1_000).unref());
      return;
    }
    const now = Date.now();
    const [agents, calls, queues] = await Promise.all([
      this.store.getAgents(tenantId),
      this.store.activeCallIds(tenantId).then((ids) => this.store.getCalls(ids)),
      this.queues.runtime(tenantId),
    ]);
    // Nomes e setores só de quem aparece no painel.
    const people = [...new Set([...agents.map((a) => a.userId), ...calls.map((c) => c.agent)])].filter(Boolean);
    const users: { id: string; name: string; departmentIds: string[] }[] = people.length ? await this.users.query(
      `SELECT u.id, u.name, coalesce(array_agg(m."departmentId"::text) FILTER (WHERE m."departmentId" IS NOT NULL), '{}') AS "departmentIds"
       FROM users u LEFT JOIN department_members m ON m."userId" = u.id AND m."tenantId" = u."tenantId"
       WHERE u."tenantId" = $1 AND u.active AND u.id = ANY($2::uuid[]) GROUP BY u.id, u.name`, [tenantId, people]) : [];
    const names = new Map(users.map((u) => [u.id, u.name]));
    const departmentsOf = new Map(users.map((u) => [u.id, u.departmentIds]));
    // "Hoje" começa à meia-noite no fuso da empresa (o servidor costuma estar em UTC).
    const tz = await this.reportsService.timezone(tenantId);
    // Nível de serviço (padrão 80/20): atendidas no prazo do canal (20 s) ÷ (atendidas + abandonadas após 5 s).
    const sla = await this.reportsService.slaSeconds(tenantId);
    // Números do dia somados no banco, por atendente (o painel é refeito a cada segundo, e o dia tem milhares de ligações).
    type Sums = Record<'received' | 'answered' | 'abandoned' | 'inSla' | 'late' | 'wait' | 'talk' | 'talked' | 'outbound' | 'outConnected' | 'outTalk' | 'outTalked', number>;
    const rows: (Sums & { agent: string | null })[] = await this.calls.query(
      `SELECT "agentUserId" AS agent,
         count(*) FILTER (WHERE i)::int AS received,
         count(*) FILTER (WHERE i AND a)::int AS answered,
         count(*) FILTER (WHERE i AND l)::int AS abandoned,
         count(*) FILTER (WHERE i AND a AND w <= $3)::int AS "inSla",
         count(*) FILTER (WHERE i AND l AND w > 5)::int AS late,
         coalesce(sum(w) FILTER (WHERE i AND a), 0)::float8 AS wait,
         coalesce(sum("talkSeconds") FILTER (WHERE i), 0)::float8 AS talk,
         count("talkSeconds") FILTER (WHERE i)::int AS talked,
         count(*) FILTER (WHERE NOT i)::int AS outbound,
         count(*) FILTER (WHERE NOT i AND a)::int AS "outConnected",
         coalesce(sum("talkSeconds") FILTER (WHERE NOT i), 0)::float8 AS "outTalk",
         count("talkSeconds") FILTER (WHERE NOT i)::int AS "outTalked"
       FROM (
         SELECT "agentUserId", "talkSeconds", coalesce("waitSeconds", 0) AS w, direction = 'in' AS i, "answeredAt" IS NOT NULL AS a,
           status IN ('abandoned', 'unanswered') AS l
         FROM voice_calls WHERE "tenantId" = $1 AND "startedAt" >= (date_trunc('day', now() AT TIME ZONE $2) AT TIME ZONE $2)
       ) c GROUP BY 1`, [tenantId, tz, sla]);
    const sum = (k: keyof Sums) => rows.reduce((n, r) => n + r[k], 0);
    const avg = (total: number, n: number) => (n ? Math.round(total / n) : 0);
    const answeredBy = new Map(rows.map((r) => [r.agent, r.answered]));
    const answered = sum('answered');
    const slaBase = answered + sum('late');
    const [perQueue, monitors] = await Promise.all([
      this.metrics.todayByQueue(tenantId, tz, sla),
      this.monitors.forCalls(calls.map((c) => c.id)),
    ]);
    return {
      enabled: this.ari.enabled, connected: await this.ari.connected(),
      agents: agents.map((a) => ({
        userId: a.userId, name: names.get(a.userId) ?? a.name, status: a.status, since: a.since, reason: a.reason, callId: a.call || null,
        answeredToday: answeredBy.get(a.userId) ?? 0,
        departmentIds: departmentsOf.get(a.userId) ?? [],
        queueIds: [...queues.values()].filter((q) => q.members.has(a.userId)).map((q) => q.id),
      })),
      queues: [...queues.values()].map((q) => {
        const waiting = calls.filter((c) => (c.queue || c.dept) === q.id && c.status === 'queued');
        const holding = waiting.filter((c) => !c.cb); // quem pediu retorno não está esperando na linha
        return {
          queueId: q.id, departmentId: q.departmentId, name: q.name, waiting: waiting.length,
          callbacks: waiting.filter((c) => c.cb).length,
          longestWaitSeconds: holding.length ? Math.round((now - Math.min(...holding.map((c) => c.enq))) / 1000) : 0,
          agentsAvailable: agents.filter((a) => a.status === 'available' && q.members.has(a.userId)).length,
          agentsBusy: agents.filter((a) => ['ringing', 'oncall', 'wrapup'].includes(a.status) && q.members.has(a.userId)).length,
          agentsPaused: agents.filter((a) => a.status === 'paused' && q.members.has(a.userId)).length,
          agentsOnline: agents.filter((a) => a.status !== 'offline' && q.members.has(a.userId)).length,
          oldestQueuedAt: holding.length ? Math.min(...holding.map((c) => c.enq)) : null,
          slaSeconds: q.queue.slaSeconds ?? sla, slaTarget: q.queue.slaTarget, alertWaitSeconds: q.queue.alertWaitSeconds,
          today: perQueue.get(q.id) ?? { answered: 0, abandoned: 0, serviceLevel: null },
        };
      }),
      calls: calls.map((c) => ({
        ...this.callView(c, queues.get(c.queue ?? '')?.name ?? ''), agentName: c.agent ? names.get(c.agent) ?? '' : '',
        queueId: c.queue || c.dept || null, callback: !!c.cb, monitors: monitors.get(c.id) ?? [],
      })),
      today: {
        received: sum('received'), answered, abandoned: sum('abandoned'),
        averageWaitSeconds: avg(sum('wait'), answered),
        averageTalkSeconds: avg(sum('talk'), sum('talked')),
        serviceLevel: slaBase ? Math.round((sum('inSla') / slaBase) * 100) : null, slaSeconds: sla,
        outbound: sum('outbound'), outboundConnected: sum('outConnected'),
        averageOutboundTalkSeconds: avg(sum('outTalk'), sum('outTalked')),
      },
    };
  }

  async history(user: AuthUser, limit = 100) {
    const rows = await this.calls.find({ where: { tenantId: user.tenantId, ...(isSupervisor(user) ? {} : { agentUserId: user.id }) }, order: { startedAt: 'DESC' }, take: Math.min(Math.max(Math.trunc(limit), 1), 500) });
    return rows;
  }

  // =====================================================================================
  // Auxiliares
  // =====================================================================================

  settings(channel: Channel | null | undefined): Required<Pick<VoiceSettings, 'ivrTimeoutSeconds' | 'maxWaitSeconds' | 'wrapUpSeconds' | 'ringSeconds' | 'record'>> & VoiceSettings {
    const v = channel?.settings?.voice ?? {};
    return {
      ...v,
      ivrTimeoutSeconds: v.ivrTimeoutSeconds ?? DEFAULTS.ivrTimeoutSeconds,
      maxWaitSeconds: v.maxWaitSeconds ?? DEFAULTS.maxWaitSeconds,
      wrapUpSeconds: v.wrapUpSeconds ?? DEFAULTS.wrapUpSeconds,
      ringSeconds: v.ringSeconds ?? DEFAULTS.ringSeconds,
      record: v.record ?? DEFAULTS.record,
    };
  }

  private async hasPrompt(channelId: string, name: PromptName) {
    try {
      await access(join(config.voice.soundsDir, channelId, `${name}.wav`));
      return true;
    } catch {
      return false;
    }
  }

  /** Toca um áudio enviado pelo administrador. Devolve false se o áudio não existe. */
  private async play(call: LiveCall, name: PromptName): Promise<boolean> {
    if (!(await this.hasPrompt(call.channelId, name))) return false;
    return !!(await this.playMedia(call, `sound:omnidesk/${call.channelId}/${name}`));
  }

  /**
   * Aviso obrigatório: a linha grava, então o cliente ouve que vai ser gravado antes de a chamada tocar em alguém.
   * A gravação só começa para quem ouviu o aviso até o fim (warned).
   */
  private async warnRecording(call: LiveCall) {
    const media = await recordingNotice(call.channelId);
    const id = media ? await this.playMedia(call, media) : '';
    // O prazo é só para o caso de o aviso do fim da reprodução se perder: a chamada toca, sem gravar.
    if (id) await this.store.patchCall(call.id, { notice: id, noticeUntil: Date.now() + 120_000 });
    else this.logger.warn(`Chamada ${call.id}: aviso de gravação indisponível; a chamada não será gravada`);
  }

  private async playMedia(call: LiveCall, media: string): Promise<string> {
    const id = `omni-p-${randomUUID()}`;
    try {
      await this.ari.request(call.node, 'POST', `/channels/${call.chan}/play/${id}`, { media, lang: 'pt_BR' });
      await this.store.patchCall(call.id, { playback: id });
      return id;
    } catch {
      return '';
    }
  }

  /** Retorno ainda esperando atendente: não ocupa linha da operadora. */
  private isWaitingCallback(c: LiveCall) {
    return !!c.cb && (c.status === 'queued' || c.status === 'ringing');
  }

  private async wrapUpFor(call: LiveCall) {
    const rt = (await this.queues.runtime(call.tenantId)).get(call.queue ?? '');
    return rt?.queue.wrapUpSeconds ?? this.settings(await this.channels.findOneBy({ id: call.channelId })).wrapUpSeconds;
  }

  private async offlineMessage(userId: string) {
    return (await this.asteriskConfig.endpointFor(userId)).startsWith('d_')
      ? 'O telefone de mesa não está registrado no servidor. Confira o aparelho, ou volte a atender pelo navegador (aba Áudio do telefone).'
      : 'Seu ramal não está conectado. Abra o telefone do painel e permita o microfone.';
  }

  private async endpointOnline(userId: string) {
    // Com proxy SIP na frente (VOIP_AGENT_DIAL apontando para o Kamailio), o registro do ramal fica no proxy:
    // quem cuida do ramal fora do ar é a própria oferta (falha ao ligar = atendente sai do PABX).
    if (!config.voice.agentDial.startsWith('PJSIP/{endpoint}')) return true;
    try {
      const ep = await this.ari.request<{ state?: string }>(0, 'GET', `/endpoints/PJSIP/${await this.asteriskConfig.endpointFor(userId)}`);
      return ep.state === 'online';
    } catch {
      return false;
    }
  }

  private async memberOfAny(user: AuthUser) {
    return this.queues.memberOfAny(user.tenantId, user.id);
  }

  invalidateSkills(tenantId: string) {
    this.queues.invalidate(tenantId);
  }

  private async setAgentStatus(tenantId: string, userId: string, status: AgentVoiceStatus, reason: string, expect?: AgentVoiceStatus[]) {
    const u = await this.users.findOneBy({ id: userId });
    const ok = await this.store.setAgent({ userId, tenantId, name: u?.name }, status, { reason, expect });
    if (ok) {
      this.emitAgent(userId);
      this.board(tenantId);
    }
    return ok;
  }

  private async accessibleCall(user: AuthUser, callId: string): Promise<LiveCall> {
    const call = await this.store.getCall(callId);
    if (!call || call.tenantId !== user.tenantId) throw new NotFoundException('Chamada não encontrada');
    if (call.agent !== user.id && !isSupervisor(user)) throw new ForbiddenException('A chamada não é sua');
    return call;
  }

  private callView(c: LiveCall, departmentName?: string) {
    return {
      id: c.id, conversationId: c.conv, from: c.dir === 'out' ? c.to : c.from, contactName: c.contactName, status: c.status,
      direction: c.dir === 'out' ? 'out' : 'in', departmentId: c.dept || null,
      departmentName: departmentName ?? '', agentId: c.agent || null, startedAt: c.started, queuedAt: c.enq || null,
      answeredAt: c.answered || null, held: !!c.held, transfers: c.transfers, shown: c.dir === 'out' ? c.shown ?? '' : '',
    };
  }

  private emitAgent(userId: string, ..._unused: unknown[]) {
    void this.myState({ id: userId } as AuthUser)
      .then((s) => this.realtime.toAgents([rooms.user(userId)], 'voice_state', s))
      .catch(() => undefined);
  }

  /** Registro da chamada na linha do tempo da conversa (o cliente não recebe nada: é telefone). */
  private async note(conv: Conversation, body: string, meta: Record<string, unknown>, internal = false) {
    const msg = await this.messaging.save(conv, { senderType: 'system', type: 'call', body, meta, internal });
    await this.messaging.publish(conv, msg);
    return msg as Message;
  }
}

export { queueScore };
