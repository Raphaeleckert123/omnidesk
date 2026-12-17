import { BadRequestException, ConflictException, ForbiddenException, HttpException, HttpStatus, Injectable, Logger, NotFoundException, OnApplicationBootstrap, OnApplicationShutdown } from '@nestjs/common';
import { TranscriptionService } from '../ai/transcription.service.js';
import { InjectRepository } from '@nestjs/typeorm';
import { randomUUID } from 'node:crypto';
import { access } from 'node:fs/promises';
import { join } from 'node:path';
import { In, IsNull, LessThan, MoreThanOrEqual, Not, Repository } from 'typeorm';
import { AuditService } from '../audit/audit.service.js';
import { isOpen } from '../common/business-hours.js';
import { isSupervisor, type AuthUser } from '../common/types.js';
import { config } from '../config.js';
import { MessagingService } from '../conversations/messaging.service.js';
import { Channel, Contact, Conversation, Department, DepartmentMember, Message, Tenant, User, VoiceCall } from '../entities/index.js';
import type { CallStatus } from '../entities/voice-call.entity.js';
import type { VoiceSettings } from '../entities/channel.entity.js';
import { MediaService } from '../media/media.service.js';
import { RealtimeService, rooms } from '../realtime/realtime.service.js';
import { CustomersService } from '../customers/customers.service.js';
import { cleanDocument, maskDocument } from '../common/documents.js';
import { InternalCallsService } from './internal-calls.service.js';
import { AcdStore, queueScore, type AgentState, type AgentVoiceStatus, type LiveCall } from './acd.store.js';
import { AriClient, AriError, type AriChannel, type AriEvent } from './ari.client.js';
import { agentEndpoint, agentSipPassword, AsteriskConfigService, kamailioCredentials, channelIdFromEndpoint, intercomEndpoint, intercomSipPassword, trunkEndpoint } from './asterisk-config.service.js';
import { checkAllowed, dialString, failureText, NumberError, numberVariants, outboundRules, parseNumber } from './outbound.js';
import type { PromptName } from './prompts.js';

/** Segundos para digitar o documento (renova a cada tecla). */
const DOC_SECONDS = 10;
const DEFAULTS = { ivrTimeoutSeconds: 6, maxWaitSeconds: 600, wrapUpSeconds: 10, ringSeconds: 20, record: true } as const;
/** Gravações de chamada podem ser longas: WAV 8 kHz ≈ 58 MB por hora. */
const MAX_RECORDING_BYTES = 300 * 1024 * 1024;

const fmtDuration = (s: number) => (s >= 60 ? `${Math.floor(s / 60)}min ${String(s % 60).padStart(2, '0')}s` : `${s}s`);
/** Normaliza o número de quem liga (só dígitos e +). */
const cleanNumber = (n?: string) => (n ?? '').replace(/[^\d+]/g, '').slice(0, 30) || 'anonimo';

/**
 * PABX virtual: chamadas de voz como mais um canal do OmniDesk.
 *
 * O Asterisk só cuida da mídia (áudio, SIP, gravação). Toda a lógica de call center fica aqui:
 * URA, filas por setor com prioridade, distribuição para o atendente livre há mais tempo com maior habilidade,
 * toque com tempo limite (não atendeu → próximo), pós-atendimento, transferência, gravação e histórico na conversa.
 * O estado ao vivo fica no Redis, então várias instâncias da API trabalham juntas.
 */
@Injectable()
export class VoiceService implements OnApplicationBootstrap, OnApplicationShutdown {
  private readonly logger = new Logger(VoiceService.name);
  private readonly serial = new Map<string, Promise<void>>();
  private tick: NodeJS.Timeout | null = null;
  private readonly boardTimers = new Map<string, NodeJS.Timeout>();
  private membersCache = new Map<string, { at: number; byDept: Map<string, Map<string, number>> }>();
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
    private readonly customers: CustomersService,
    private readonly transcription: TranscriptionService,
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
    if (!this.ari.enabled) return;
    this.ari.onEvent((e) => this.onEvent(e));
    // Asterisk reconectado ou nova instância líder: confere as chamadas guardadas (eventos podem ter se perdido).
    this.ari.onConnect((node) => void this.reconcile(node));
    // Relógio da central (só na instância líder): URA sem tecla, espera máxima, toque sem resposta, fim do pós-atendimento.
    this.tick = setInterval(() => { if (this.ari.isLeader) void this.onTick(); }, 1_000);
    this.tick.unref();
    // Prazo de guarda das gravações (LGPD: não guardar mais que o necessário). Roda na líder, de hora em hora.
    const every = Math.max(1_000, Number(process.env.VOIP_RETENTION_CHECK_MS) || 3_600_000);
    this.retention = setInterval(() => { if (this.ari.isLeader) void this.purgeRecordings().catch((e) => this.logger.error(`Prazo de guarda: ${(e as Error).message}`)); }, every);
    this.retention.unref();
  }

  private retention?: NodeJS.Timeout;
  private purging = false;

  /** Apaga as gravações mais antigas que o prazo de guarda do canal. A chamada e o histórico continuam. */
  async purgeRecordings() {
    if (this.purging) return 0;
    this.purging = true;
    let removed = 0;
    try {
      const chans = await this.channels.find({ where: { type: 'voice' } });
      for (const ch of chans) {
        const days = ch.settings?.voice?.recordingRetentionDays ?? 0;
        if (!days) continue;
        const cutoff = new Date(Date.now() - days * 86_400_000);
        const old = await this.calls.find({ where: { channelId: ch.id, recordingMediaId: Not(IsNull()), startedAt: LessThan(cutoff) }, take: 500 });
        for (const call of old) {
          // Uma chamada transferida tem uma gravação por trecho: todas as mensagens com áudio dela.
          const msgs = await this.messageRepo.createQueryBuilder('m')
            .where('m.conversationId = :conv', { conv: call.conversationId })
            .andWhere(`m.meta->>'callId' = :id`, { id: call.id })
            .andWhere(`m.meta->>'recording' = 'true'`)
            .andWhere('m.mediaId IS NOT NULL')
            .getMany();
          const ids = new Set([call.recordingMediaId!, ...msgs.map((m) => m.mediaId!)]);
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
        if (['in', 'out', 'outc', 'agent'].includes(e.args?.[0] ?? '') && chan.dialplan?.exten !== 'h') void this.smoothAudio(e.node, chan.id);
        // "h" = extensão de fim de chamada do Asterisk: nunca é uma chamada nova.
        if (e.args?.[0] === 'int' && e.args[1] && chan.dialplan?.exten !== 'h') return this.run(chan.id, () => this.internal.start(e.node, chan, e.args![1]!));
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
        if (ref?.leg === 'c') return this.run(target.slice(8), () => this.playbackDone(ref.callId, e.playback!.id));
        return;
      }
      case 'RecordingFinished': {
        const name = e.recording?.name;
        if (name?.startsWith('omni_i_')) { void this.internal.saveRecording(e.node, name); return; }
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
    for (const tenantId of await this.store.tenantsWithCalls()) {
      for (const c of await this.store.getCalls(await this.store.activeCallIds(tenantId))) {
        if (c.node !== node) continue;
        await this.run(c.chan, async () => {
          const call = await this.store.getCall(c.id);
          if (!call) return;
          if (call.dir === 'out' && call.status === 'ringing') {
            // Saída ainda tocando no atendente: o canal do cliente nem existe ainda.
            if (!(await exists(call.achan))) return this.finish(call, 'atendente não atendeu');
            return;
          }
          if (!(await exists(call.chan))) return this.finish(call, 'canal encerrado enquanto a central estava fora');
          if (call.status === 'ringing' && call.achan && !(await exists(call.achan))) {
            return this.agentLegGone(call.id, call.achan, 19, 'sem resposta');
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
    if (!channel) {
      this.logger.warn(`Chamada em ${chan.name} sem canal de voz ativo: recusada`);
      await this.ari.quiet(node, 'DELETE', `/channels/${chan.id}`, { reason_code: '21' });
      return;
    }
    const tenantId = channel.tenantId;
    const maxCalls = channel.settings?.intercom ? 1 : channel.settings?.trunk?.maxCalls;
    if (maxCalls && (await this.activeOnChannel(tenantId, channel.id)) >= maxCalls) {
      // Limite do tronco: protege contra inundação de chamadas e mantém a central dentro do que ela aguenta.
      this.logger.warn(`Canal ${channel.name}: ${maxCalls} chamadas simultâneas (limite); chamada recusada`);
      await this.ari.quiet(node, 'DELETE', `/channels/${chan.id}`, { reason_code: '34' });
      return;
    }
    const v = this.settings(channel);
    const from = cleanNumber(chan.caller?.number);
    const to = cleanNumber(chan.dialplan?.exten);

    let contact = await this.contacts.findOneBy({ tenantId, channelType: 'voice', externalId: from });
    if (!contact && from !== 'anonimo') {
      // A operadora pode mandar o número em outro formato (+55, 0 + DDD...): acha o contato de ligações anteriores.
      try {
        contact = await this.contacts.findOne({ where: { tenantId, channelType: 'voice', externalId: In(numberVariants(parseNumber(from))) } });
      } catch { /* número fora do padrão brasileiro: segue com o formato recebido */ }
    }
    if (!contact) {
      contact = await this.contacts.save(this.contacts.create({
        tenantId, channelType: 'voice', externalId: from, phone: from === 'anonimo' ? null : from,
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
    await this.toQueue(call.id, channel.settings?.defaultDepartmentId ?? null, 0);
  }

  private async dtmf(callId: string, digit: string) {
    const call = await this.store.getCall(callId);
    if (!call || call.status !== 'ivr') return;
    const channel = await this.channels.findOneBy({ id: call.channelId });
    if (call.step === 'doc') {
      if (call.playback) {
        await this.store.patchCall(call.id, { playback: '' });
        await this.ari.quiet(call.node, 'DELETE', `/playbacks/${call.playback}`);
      }
      if (digit === '#') return this.documentEntered(call.id);
      if (!/^[0-9]$/.test(digit)) return;
      const digits = `${call.digits ?? ''}${digit}`;
      await this.store.patchCall(call.id, { digits, ivrUntil: Date.now() + DOC_SECONDS * 1000 });
      if (digits.length >= 14) return this.documentEntered(call.id);
      return;
    }
    const opt = (this.settings(channel).ivr ?? []).find((o) => o.digit === digit);
    if (!opt) return; // tecla sem opção: continua esperando
    if (call.playback) {
      await this.store.patchCall(call.id, { playback: '' });
      await this.ari.quiet(call.node, 'DELETE', `/playbacks/${call.playback}`);
    }
    await this.toQueue(call.id, opt.departmentId, opt.priority ?? 0, `URA: tecla ${digit}`);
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
        await this.contacts.update(call.contact, { customerId: found.id });
        await this.note(conv, `👤 Cliente identificado pelo documento na URA: ${found.name}`, { event: 'customer', callId: call.id, customerId: found.id, by: 'document' }, true);
        await this.messaging.emitConversation(conv.id);
      } else {
        await this.note(conv, doc ? `Documento informado na URA sem cadastro: ${maskDocument(doc)}` : 'Documento informado na URA é inválido', { event: 'customer', callId: call.id, by: 'document', found: false }, true);
      }
    } else {
      await this.note(conv, 'URA: o cliente não informou o documento', { event: 'customer', callId: call.id, by: 'document', found: false }, true);
    }
    const channel = await this.channels.findOneBy({ id: call.channelId });
    if (!channel) return;
    await this.menuOrQueue({ ...call, step: '', digits: '', ivrUntil: 0 }, channel);
  }

  /** Coloca a chamada na fila do setor (ou do setor padrão / primeiro setor). */
  private async toQueue(callId: string, departmentId: string | null, prio: number, why?: string) {
    const call = await this.store.getCall(callId);
    if (!call || !['ivr', 'queued'].includes(call.status)) return;
    const depts = await this.departments.find({ where: { tenantId: call.tenantId }, order: { position: 'ASC', name: 'ASC' } });
    const dept = depts.find((d) => d.id === departmentId) ?? depts[0];
    if (!dept) {
      await this.play(call, 'sem_atendimento');
      await this.hangupCustomer(call, 'sem setores');
      return;
    }
    const enq = call.enq || Date.now();
    await this.store.patchCall(call.id, { status: 'queued', dept: dept.id, prio, enq, ivrUntil: 0 });
    await this.store.enqueue({ id: call.id, tenantId: call.tenantId, dept: dept.id, prio, enq });
    await this.calls.update(call.id, { status: 'queued', departmentId: dept.id, priority: prio, queuedAt: new Date(enq) });
    const conv = await this.conversations.findOneByOrFail({ id: call.conv });
    await this.conversations.update(conv.id, { status: 'queued', departmentId: dept.id, queuedAt: new Date() });
    await this.note(conv, `${why ? `${why}. ` : ''}Na fila do setor ${dept.name}`, { event: 'queued', callId: call.id }, true);
    await this.messaging.emitConversation(conv.id);
    await this.waitingAudio({ ...call, status: 'queued', dept: dept.id });
    await this.dispatch(call.tenantId);
  }

  /** Enquanto espera: áudio de espera em repetição (se enviado) ou o tom de chamando. */
  private async waitingAudio(call: LiveCall) {
    if (!(await this.play(call, 'espera'))) await this.ari.quiet(call.node, 'POST', `/channels/${call.chan}/ring`);
  }

  /** Em espera (hold): o áudio de espera do canal em repetição; sem ele, a música de espera do servidor. */
  private async holdAudio(call: LiveCall) {
    if (!(await this.play(call, 'espera'))) await this.ari.quiet(call.node, 'POST', `/channels/${call.chan}/moh`);
  }

  private async playbackDone(callId: string, playbackId: string) {
    const call = await this.store.getCall(callId);
    if (!call || call.playback !== playbackId) return;
    await this.store.patchCall(callId, { playback: '' });
    if (call.status === 'queued') await this.waitingAudio(call);
    else if (call.status === 'answered' && call.held) await this.holdAudio(call);
    else if (call.status === 'ivr' && call.ivrUntil) {
      // Fim do áudio da URA: a partir de agora o cliente tem o prazo para teclar.
      const v = this.settings(await this.channels.findOneBy({ id: call.channelId }));
      await this.store.patchCall(callId, { ivrUntil: Date.now() + (call.step === 'doc' ? DOC_SECONDS : v.ivrTimeoutSeconds) * 1000 });
    }
    else if (call.status === 'closed_hours' || call.status === 'unanswered') await this.hangupCustomer(call, call.status);
  }

  // ---------------- Distribuição (ACD) ----------------

  /**
   * Distribui as filas da empresa: a chamada mais prioritária/antiga vai para o atendente livre do setor com maior
   * habilidade (empate: quem está livre há mais tempo). Trava por empresa no Redis para duas instâncias não
   * oferecerem a mesma chamada; a ligação para o ramal é feita fora da trava.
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
    const offers: { call: LiveCall; agent: string }[] = [];
    let refreshed = false;
    try {
      for (let guard = 0; guard < 500; guard++) {
        const heads = await this.store.queueHeads(tenantId);
        if (!heads.length) break;
        const avail = await this.store.available(tenantId);
        if (!avail.length) break;
        const skills = await this.skills(tenantId);
        let progressed = false;
        for (const h of heads) {
          const call = await this.store.getCall(h.callId);
          if (!call || call.status !== 'queued') {
            await this.store.dequeue(tenantId, h.dept, h.callId);
            progressed = true;
            break;
          }
          const inDept = skills.get(h.dept) ?? new Map<string, number>();
          const candidates = avail
            .filter((a) => (call.target ? a.userId === call.target : inDept.has(a.userId)))
            .sort((a, b) => (inDept.get(b.userId) ?? 0) - (inDept.get(a.userId) ?? 0) || a.idleSince - b.idleSince);
          const agent = candidates[0];
          if (!agent) continue;
          if (!(await this.store.claimAgent(tenantId, agent.userId))) { progressed = true; break; }
          if (!(await this.store.dequeue(tenantId, h.dept, call.id))) {
            await this.store.setAgent({ userId: agent.userId, tenantId }, 'available');
            progressed = true;
            break;
          }
          const ok = await this.store.setAgent({ userId: agent.userId, tenantId }, 'ringing', { call: call.id, expect: ['available'] });
          if (!ok) {
            await this.store.enqueue(call);
            progressed = true;
            break;
          }
          const achan = `omni-${randomUUID()}`;
          await this.store.patchCall(call.id, { status: 'ringing', agent: agent.userId, achan, ringAt: Date.now() });
          await this.store.mapChannel(achan, `a:${call.id}`);
          offers.push({ call: { ...call, status: 'ringing', agent: agent.userId, achan }, agent: agent.userId });
          progressed = true;
          break;
        }
        if (!progressed) {
          // Ninguém do setor livre segundo o cache de membros. Se o cache tem mais de 1 s, confere no banco uma vez
          // (alguém pode ter acabado de entrar no setor) antes de desistir.
          const hit = this.membersCache.get(tenantId);
          if (!refreshed && hit && Date.now() - hit.at > 1_000) { this.membersCache.delete(tenantId); refreshed = true; continue; }
          break;
        }
      }
    } finally {
      await release();
    }
    // Sem await: quem chamou a distribuição pode estar dentro da fila de eventos desta mesma chamada.
    for (const o of offers) void this.run(o.call.chan, () => this.offer(o.call));
    if (offers.length) this.board(tenantId);
  }

  /** Liga para o ramal do atendente. Quando ele atender, o Asterisk avisa (StasisStart "agent"). */
  private async offer(call: LiveCall) {
    const channel = await this.channels.findOneBy({ id: call.channelId });
    const v = this.settings(channel);
    const dept = await this.departments.findOneBy({ id: call.dept });
    const endpoint = config.voice.agentDial.replace('{endpoint}', agentEndpoint(call.agent));
    try {
      await this.ari.request(call.node, 'POST', `/channels/${call.achan}`, {
        endpoint, app: config.voice.app, appArgs: `agent,${call.id}`, timeout: v.ringSeconds,
        callerId: `"${(dept?.name ?? 'Fila').replace(/"/g, '')}: ${call.contactName.replace(/"/g, '')}" <${call.from}>`,
      });
    } catch (err) {
      // Ramal fora do ar (softphone fechado, internet caiu): tira o atendente do PABX e oferece a outro.
      this.logger.warn(`Ramal de ${call.agent} indisponível: ${(err as Error).message}`);
      await this.setAgentStatus(call.tenantId, call.agent, 'offline', 'Ramal desconectado');
      await this.backToQueue(call, false);
      return;
    }
    const agentUser = await this.users.findOneBy({ id: call.agent });
    await this.calls.update(call.id, { status: 'ringing' });
    this.emitAgent(call.agent, 'ringing', { call, departmentName: dept?.name ?? '' });
    if (agentUser) this.realtime.toAgents([rooms.user(agentUser.id)], 'voice_ring', this.callView(call, dept?.name));
  }

  /** O atendente atendeu: junta cliente e atendente numa ponte e começa a gravar. */
  private async agentAnswered(callId: string, agentChan: string) {
    const call = await this.store.getCall(callId);
    if (!call || call.status !== 'ringing' || call.achan !== agentChan) {
      // Chegou tarde (cliente desligou ou já foi oferecida a outro).
      await this.ari.quiet(call?.node ?? 0, 'DELETE', `/channels/${agentChan}`);
      return;
    }
    const bridge = `omni-b-${call.id}-${call.transfers}`;
    try {
      await this.ari.request(call.node, 'POST', `/bridges/${bridge}`, { type: 'mixing', name: `call-${call.id}` });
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
    let rec = '';
    if (v.record) {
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
    if (!call || call.achan !== agentChan) return;
    if (call.dir === 'out') {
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
    if (call.status === 'answered') await this.finish(call, `atendente desligou${causeTxt ? ` (${causeTxt})` : ''}`);
  }

  private async customerGone(callId: string, cause: string, code = 0) {
    const call = await this.store.getCall(callId);
    if (!call) return;
    if (call.dir === 'out' && call.status !== 'answered') return this.finish(call, failureText(code, cause));
    await this.finish(call, call.dir === 'out' ? 'cliente desligou' : cause);
  }

  /** Devolve a chamada para a fila (não atendida pelo atendente oferecido). */
  private async backToQueue(call: LiveCall, keepAgentState: boolean) {
    const fresh = await this.store.getCall(call.id);
    if (!fresh || fresh.status !== 'ringing') return;
    if (!keepAgentState) await this.store.setAgent({ userId: call.agent, tenantId: call.tenantId }, 'available', { expect: ['ringing'] });
    await this.store.patchCall(call.id, { status: 'queued', agent: '', achan: '', ringAt: 0 });
    await this.store.enqueue(fresh);
    await this.calls.update(call.id, { status: 'queued' });
    this.emitAgent(call.agent);
    await this.dispatch(call.tenantId);
  }

  /** Encerramento da chamada (uma vez só, venha de onde vier). */
  private async finish(call: LiveCall, cause: string) {
    if (!(await this.store.claimEnd(call.id))) return;
    const now = Date.now();
    const out = call.dir === 'out';
    const final: CallStatus = call.status === 'answered' ? 'completed'
      : out ? 'failed'
      : call.status === 'closed_hours' || call.status === 'unanswered' ? call.status : 'abandoned';
    await this.store.patchCall(call.id, { status: final });
    await this.store.dropCall(call);

    await this.ari.quiet(call.node, 'DELETE', `/channels/${call.chan}`);
    if (call.achan) await this.ari.quiet(call.node, 'DELETE', `/channels/${call.achan}`);
    if (call.bridge) await this.ari.quiet(call.node, 'DELETE', `/bridges/${call.bridge}`);

    if (call.agent) {
      if (call.status === 'answered') {
        const channel = await this.channels.findOneBy({ id: call.channelId });
        const wrap = this.settings(channel).wrapUpSeconds;
        if (wrap > 0) {
          await this.store.setAgent({ userId: call.agent, tenantId: call.tenantId }, 'wrapup', { endedCall: true, expect: ['oncall'] });
          await this.store.scheduleWrapUp(call.agent, now + wrap * 1000);
        } else {
          await this.store.setAgent({ userId: call.agent, tenantId: call.tenantId }, 'available', { endedCall: true, expect: ['oncall'] });
        }
      } else if (out) {
        // Ligação de saída que não completou: o atendente volta para onde estava (livre ou na pausa).
        const back = call.prev === 'paused' ? 'paused' : 'available';
        await this.store.setAgent({ userId: call.agent, tenantId: call.tenantId }, back, { reason: back === 'paused' ? call.prevReason || 'Pausa' : '', expect: ['oncall'] });
      } else if (call.status === 'ringing') {
        await this.store.setAgent({ userId: call.agent, tenantId: call.tenantId }, 'available', { expect: ['ringing'] });
      }
      this.emitAgent(call.agent);
    }

    const talk = call.answered ? Math.round((now - call.answered) / 1000) : null;
    const waited = call.enq ? Math.round(((call.answered || now) - call.enq) / 1000) : null;
    await this.calls.update(call.id, {
      status: final, endedAt: new Date(now), talkSeconds: talk, ...(call.answered ? {} : { waitSeconds: waited }),
      hangupCause: cause.slice(0, 60),
    });
    const conv = await this.conversations.findOneBy({ id: call.conv });
    if (conv) {
      const text = out ? (final === 'completed' ? `Ligação encerrada. Duração: ${fmtDuration(talk ?? 0)}` : `Ligação não completada: ${cause}`)
        : final === 'completed' ? `Chamada encerrada. Duração: ${fmtDuration(talk ?? 0)}`
        : final === 'closed_hours' ? 'Chamada fora do horário de atendimento'
        : final === 'unanswered' ? `Chamada encerrada sem atendimento após ${fmtDuration(waited ?? 0)} na fila`
        : call.enq ? `Chamada abandonada após ${fmtDuration(waited ?? 0)} na fila` : 'Cliente desligou na URA';
      await this.note(conv, `📞 ${text}`, { event: 'end', callId: call.id, status: final, talkSeconds: talk, waitSeconds: waited });
      await this.conversations.update(conv.id, { status: 'closed', closedAt: new Date(now), ...(conv.departmentId || !call.dept ? {} : { departmentId: call.dept }) });
      await this.messaging.emitConversation(conv.id);
    }
    await this.store.forgetTenant(call.tenantId);
    this.board(call.tenantId);
    // Atendente liberado (sem pós-atendimento) ou oferta desfeita: a próxima da fila já pode ir para alguém.
    if (call.agent || call.status === 'queued') await this.dispatch(call.tenantId);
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
    try {
      const file = await this.ari.request<Buffer>(node, 'GET', `/recordings/stored/${name}/file`);
      if (!Buffer.isBuffer(file) || file.length < 44) throw new Error('arquivo vazio');
      const { media } = await this.media.save(
        { tenantId: call.tenantId, conversationId: call.conversationId, buffer: file, mimeType: 'audio/wav', fileName: `gravacao-${call.direction === 'out' ? call.toNumber : call.fromNumber}-${call.startedAt.toISOString().slice(0, 10)}.wav` },
        undefined, MAX_RECORDING_BYTES, 'recording',
      );
      if (!call.recordingMediaId) await this.calls.update(call.id, { recordingMediaId: media.id });
      const conv = await this.conversations.findOneBy({ id: call.conversationId });
      if (conv) {
        const msg = await this.messaging.save(conv, {
          senderType: 'system', type: 'audio', mediaId: media.id, internal: true,
          body: `Gravação da chamada${duration ? ` (${fmtDuration(Math.round(duration))})` : ''}`, meta: { callId: call.id, recording: true },
        });
        await this.messaging.publish(conv, msg);
      }
      void this.transcription.enqueue(media.id, 'call').catch(() => undefined);
      await this.ari.quiet(node, 'DELETE', `/recordings/stored/${name}`);
    } catch (err) {
      this.logger.error(`Gravação ${name} não foi salva (continua no Asterisk): ${(err as Error).message}`);
    }
  }

  // ---------------- Relógio da central ----------------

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
      for (const tenantId of await this.store.tenantsWithCalls()) {
        const calls = await this.store.getCalls(await this.store.activeCallIds(tenantId));
        if (!calls.length) { await this.store.forgetTenant(tenantId); continue; }
        // Rede de segurança: chamada esperando e alguém livre, mas nenhum evento disparou a distribuição.
        if (calls.some((c) => c.status === 'queued')) await this.dispatch(tenantId);
        const channelIds = [...new Set(calls.map((c) => c.channelId))];
        const chans = new Map((await this.channels.findBy({ id: In(channelIds) })).map((c) => [c.id, c]));
        for (const c of calls) {
          const v = this.settings(chans.get(c.channelId));
          if (c.dir === 'out') {
            // Segurança das ligações de saída: o Asterisk não avisou o fim do toque.
            if (c.status === 'ringing' && now - c.ringAt > 45_000) void this.run(c.chan, () => this.finish(c, 'atendente não atendeu'));
            else if (c.status === 'dialing' && now - c.ringAt > 100_000) void this.run(c.chan, () => this.finish(c, 'não atendeu'));
            else if (now - c.started > 12 * 3600_000) void this.run(c.chan, () => this.finish(c, 'limite de 12 h'));
            continue;
          }
          if (c.status === 'ivr' && c.step === 'doc' && c.ivrUntil && now > c.ivrUntil) {
            void this.run(c.chan, () => this.documentEntered(c.id));
          } else if (c.status === 'ivr' && c.ivrUntil && now > c.ivrUntil) {
            void this.run(c.chan, () => this.toQueue(c.id, chans.get(c.channelId)?.settings?.defaultDepartmentId ?? null, 0, 'URA: nenhuma tecla'));
          } else if (c.status === 'queued' && c.enq && now - c.enq > v.maxWaitSeconds * 1000) {
            void this.run(c.chan, () => this.overflow(c.id));
          } else if (c.status === 'ringing' && c.ringAt && now - c.ringAt > (v.ringSeconds + 10) * 1000) {
            // Segurança: o Asterisk não avisou o fim do toque. Desliga a perna e segue para o próximo.
            void this.run(c.chan, async () => {
              await this.ari.quiet(c.node, 'DELETE', `/channels/${c.achan}`);
              await this.agentLegGone(c.id, c.achan, 19, 'sem resposta');
            });
          } else if (now - c.started > 12 * 3600_000) {
            void this.run(c.chan, () => this.finish(c, 'limite de 12 h'));
          }
        }
      }
    } catch (err) {
      this.logger.warn(`Relógio da central: ${(err as Error).message}`);
    }
  }

  /** Espera máxima: vai para o setor de transbordo (uma vez) ou encerra com aviso. */
  private async overflow(callId: string) {
    const call = await this.store.getCall(callId);
    if (!call || call.status !== 'queued') return;
    const channel = await this.channels.findOneBy({ id: call.channelId });
    const v = this.settings(channel);
    if (v.overflowDepartmentId && v.overflowDepartmentId !== call.dept && call.transfers === 0) {
      await this.store.dequeue(call.tenantId, call.dept, call.id);
      await this.store.patchCall(call.id, { transfers: 1, enq: Date.now() });
      await this.toQueue(call.id, v.overflowDepartmentId, call.prio, 'Tempo de espera esgotado: transbordo');
      return;
    }
    await this.store.dequeue(call.tenantId, call.dept, call.id);
    if (call.playback) await this.ari.quiet(call.node, 'DELETE', `/playbacks/${call.playback}`);
    await this.store.patchCall(call.id, { status: 'unanswered', playback: '' });
    if (!(await this.play({ ...call, status: 'unanswered' }, 'sem_atendimento'))) await this.hangupCustomer({ ...call, status: 'unanswered' }, 'espera máxima');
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
    return {
      enabled: this.ari.enabled, connected: await this.ari.connected(),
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
      if (!(await this.endpointOnline(user.id))) throw new BadRequestException('Seu ramal não está conectado. Abra o telefone do painel e permita o microfone.');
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
   */
  async dial(user: AuthUser, dto: { conversationId?: string; number?: string; channelId?: string }) {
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
    const contactNumber = sourceContact?.phone || (sourceContact?.channelType === 'voice' || sourceContact?.channelType === 'whatsapp' ? sourceContact.externalId : '');
    const typed = (dto.number ?? '').trim();
    const input = typed || contactNumber || '';
    if (!input) throw new BadRequestException('Este contato não tem telefone. Digite o número.');

    // 2) Canal de voz (tronco) usado para sair.
    const channel = dto.channelId
      ? await this.channels.findOneBy({ id: dto.channelId, tenantId, type: 'voice', active: true })
      : (source && (await this.channels.findOneBy({ id: source.channelId, tenantId, type: 'voice', active: true })))
        || (await this.channels.findOne({ where: { tenantId, type: 'voice', active: true }, order: { createdAt: 'ASC' } }));
    if (!channel) throw new NotFoundException('Sua empresa não tem um canal de voz ativo');
    const rules = outboundRules(channel.settings?.voice?.outbound);
    if (!rules.enabled) throw new ForbiddenException('Ligações de saída estão desligadas neste canal. O administrador libera em Canais › Voz.');
    if (!channel.settings?.trunk?.host) throw new BadRequestException('O canal de voz não tem operadora (tronco) configurada');

    // 3) Número: formato, tipo liberado, discagem livre.
    let num;
    try {
      num = parseNumber(input, rules.countryCodes);
    } catch (err) {
      if (err instanceof NumberError) throw new BadRequestException(err.message);
      throw err;
    }
    const fromContact = !!contactNumber && !!sourceContact && (!typed || numberVariants(num).includes(contactNumber.replace(/[^\d+]/g, '')) || this.sameNumber(contactNumber, num.e164, rules.countryCodes));
    if (!fromContact) {
      const allowed = rules.manualDial === 'everyone' || (rules.manualDial === 'supervisors' && isSupervisor(user));
      if (!allowed) throw new ForbiddenException('Você só pode ligar para contatos das suas conversas. Peça ao supervisor para liberar a discagem livre.');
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
    if (!['available', 'paused', 'wrapup'].includes(prev)) {
      throw new ConflictException(prev === 'offline' ? 'Entre no PABX (telefone do painel) antes de ligar' : 'Você já está em uma chamada');
    }
    if (!(await this.endpointOnline(user.id))) throw new BadRequestException('Seu ramal não está conectado. Abra o telefone do painel e permita o microfone.');

    // 5) Limites (trava por empresa para os simultâneos não passarem do teto com cliques ao mesmo tempo).
    const release = await this.store.lock(`out:${tenantId}`, 5_000);
    if (!release) throw new HttpException('Muitas ligações sendo iniciadas agora. Tente de novo.', HttpStatus.TOO_MANY_REQUESTS);
    const hourKey = `out:a:${user.id}:${Math.floor(Date.now() / 3_600_000)}`;
    const dayKey = `out:d:${tenantId}:${new Date().toISOString().slice(0, 10)}`;
    let counted = false;
    let call: LiveCall;
    let source2 = source;
    try {
      const live = await this.store.getCalls(await this.store.activeCallIds(tenantId));
      if (live.filter((c) => c.dir === 'out').length >= rules.maxConcurrent) {
        throw new HttpException(`Limite de ${rules.maxConcurrent} ligações de saída ao mesmo tempo atingido`, HttpStatus.TOO_MANY_REQUESTS);
      }
      const maxCalls = channel.settings?.trunk?.maxCalls;
      if (maxCalls && live.filter((c) => c.channelId === channel.id).length >= maxCalls) {
        throw new HttpException('Todas as linhas da operadora estão ocupadas', HttpStatus.TOO_MANY_REQUESTS);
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
      const variants = numberVariants(num);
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
      const node = this.outNode();
      call = {
        id: randomUUID(), tenantId, channelId: channel.id, node, chan: `omni-c-${randomUUID()}`, conv: conv.id, contact: contact.id,
        contactName: contact.name, from: '', to: num.e164, status: 'ringing', dept: source?.departmentId ?? '', prio: 0, enq: 0,
        started: now.getTime(), answered: 0, agent: user.id, achan: `omni-a-${randomUUID()}`, bridge: '', rec: '', ivrUntil: 0,
        ringAt: now.getTime(), playback: '', held: 0, transfers: 0, missed: 0, target: '',
        dir: 'out', dial: dialString(num, rules), prev, prevReason: agent?.reason ?? '',
      };
      await this.store.createCall(call);
      await this.store.mapChannel(call.achan, `a:${call.id}`);
      await this.store.setAgent({ userId: user.id, tenantId, name: user.name }, 'oncall', { call: call.id, expect: ['oncall'] });
      await this.calls.insert({
        id: call.id, tenantId, channelId: channel.id, conversationId: conv.id, contactId: contact.id, direction: 'out',
        fromNumber: (channel.settings?.trunk?.username || channel.name).slice(0, 30), toNumber: num.e164, status: 'ringing',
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
    await this.audit.log({ tenantId, userId: user.id, action: 'voice.outbound', entity: 'voice_call', entityId: call.id, meta: { number: num.e164, kind: num.kind } });
    this.emitAgent(user.id, 'oncall', { call, departmentName: '' });
    this.board(tenantId);

    // 7) Toca o ramal do atendente. O telefone do painel reconhece o cabeçalho e atende sozinho.
    const endpoint = config.voice.agentDial.replace('{endpoint}', agentEndpoint(user.id));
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

  /** O atendente atendeu a própria ligação: põe ele numa ponte (ouvindo o toque) e liga para o cliente. */
  private async outAgentAnswered(callId: string, agentChan: string) {
    const call = await this.store.getCall(callId);
    if (!call || call.status !== 'ringing' || call.achan !== agentChan) {
      await this.ari.quiet(call?.node ?? 0, 'DELETE', `/channels/${agentChan}`);
      return;
    }
    const bridge = `omni-b-${call.id}-0`;
    try {
      await this.ari.request(call.node, 'POST', `/bridges/${bridge}`, { type: 'mixing', name: `call-${call.id}` });
      await this.ari.request(call.node, 'POST', `/bridges/${bridge}/addChannel`, { channel: agentChan });
      await this.ari.quiet(call.node, 'POST', `/channels/${agentChan}/ring`);
    } catch (err) {
      this.logger.warn(`Ligação ${call.id}: ponte não criada: ${(err as Error).message}`);
      await this.ari.quiet(call.node, 'DELETE', `/bridges/${bridge}`);
      return this.finish(call, 'falha na central');
    }
    await this.store.patchCall(call.id, { status: 'dialing', bridge, ringAt: Date.now() });
    await this.calls.update(call.id, { status: 'dialing' });
    try {
      await this.ari.request(call.node, 'POST', `/channels/${call.chan}`, {
        endpoint: `PJSIP/${call.dial}@${trunkEndpoint(call.channelId)}`, app: config.voice.app, appArgs: `outc,${call.id}`, timeout: 60,
      });
    } catch (err) {
      this.logger.warn(`Ligação ${call.id}: operadora recusou: ${(err as Error).message}`);
      return this.finish({ ...call, status: 'dialing', bridge }, 'operadora indisponível');
    }
    this.emitAgent(call.agent, 'oncall', { call: { ...call, status: 'dialing' }, departmentName: '' });
    this.board(call.tenantId);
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
    if (v.record) {
      rec = `omni_${call.id.replace(/-/g, '')}_0`;
      try {
        await this.ari.request(call.node, 'POST', `/bridges/${call.bridge}/record`, { name: rec, format: 'wav', ifExists: 'overwrite', beep: false, terminateOn: 'none' });
      } catch (err) {
        this.logger.warn(`Não foi possível gravar a ligação ${call.id}: ${(err as Error).message}`);
        rec = '';
      }
    }
    const now = Date.now();
    await this.store.patchCall(call.id, { status: 'answered', rec, answered: now });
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

  private sameNumber(a: string, e164: string, countryCodes: string[]) {
    try {
      return parseNumber(a, countryCodes).e164 === e164;
    } catch {
      return false;
    }
  }

  private async canSeeConversation(user: AuthUser, conv: Conversation) {
    if (isSupervisor(user) || conv.assignedUserId === user.id) return true;
    if (!conv.departmentId) return !conv.assignedUserId;
    return this.members.existsBy({ departmentId: conv.departmentId, userId: user.id });
  }

  /** Supervisor tira um atendente da fila (pausa) ou do PABX. */
  async setAgentBySupervisor(sup: AuthUser, userId: string, status: 'paused' | 'offline') {
    const u = await this.users.findOneBy({ id: userId, tenantId: sup.tenantId });
    if (!u) throw new NotFoundException('Atendente não encontrado');
    const cur = await this.store.getAgent(userId);
    if (cur && ['ringing', 'oncall'].includes(cur.status)) throw new ConflictException('O atendente está em chamada');
    await this.setAgentStatus(sup.tenantId, userId, status, status === 'paused' ? `Pausado por ${sup.name}` : '');
    await this.audit.log({ tenantId: sup.tenantId, userId: sup.id, action: 'voice.agent_state', entity: 'user', entityId: userId, meta: { status } });
    return { ok: true };
  }

  async hangup(user: AuthUser, callId: string) {
    const call = await this.accessibleCall(user, callId);
    await this.run(call.chan, () => this.hangupCustomer(call, `desligada por ${user.name}`));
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
      await this.store.patchCall(call.id, { held: 0 });
      if (call.playback) await this.ari.quiet(call.node, 'DELETE', `/playbacks/${call.playback}`);
      await this.ari.quiet(call.node, 'DELETE', `/channels/${call.chan}/moh`);
      await this.ari.quiet(call.node, 'DELETE', `/channels/${call.achan}/mute`, { direction: 'in' });
      await this.ari.quiet(call.node, 'DELETE', `/channels/${call.chan}/mute`, { direction: 'in' });
    }
    this.emitAgent(call.agent);
    return { ok: true, held: on };
  }

  /** Transfere a chamada em conversa para outro setor (fila) ou para um atendente específico. */
  async transfer(user: AuthUser, callId: string, dto: { departmentId?: string; userId?: string }) {
    const call = await this.accessibleCall(user, callId);
    if (call.status !== 'answered') throw new BadRequestException('Só é possível transferir chamada em conversa');
    let deptId = call.dept;
    if (dto.departmentId) {
      if (!(await this.departments.existsBy({ id: dto.departmentId, tenantId: user.tenantId }))) throw new NotFoundException('Setor não encontrado');
      deptId = dto.departmentId;
    }
    let target = '';
    if (dto.userId) {
      if (dto.userId === call.agent) throw new BadRequestException('A chamada já está com este atendente');
      const t = await this.users.findOneBy({ id: dto.userId, tenantId: user.tenantId, active: true });
      if (!t) throw new NotFoundException('Atendente não encontrado');
      const st = await this.store.getAgent(t.id);
      if (st?.status !== 'available') throw new ConflictException(`${t.name} não está disponível no telefone agora`);
      target = t.id;
      if (!dto.departmentId) {
        const m = await this.members.findOneBy({ tenantId: user.tenantId, userId: t.id });
        deptId = m?.departmentId ?? deptId;
      }
    }
    if (!dto.departmentId && !dto.userId) throw new BadRequestException('Informe o setor ou o atendente de destino');

    await this.run(call.chan, async () => {
      const cur = await this.store.getCall(callId);
      if (!cur || cur.status !== 'answered') return;
      const oldAgent = cur.agent;
      const oldChan = cur.achan;
      // Ordem importa: a chamada já volta para a fila antes de derrubar a perna do atendente,
      // assim o fim da perna não é entendido como "atendente desligou".
      // Ligação de saída transferida passa a se comportar como recebida (fila, oferta, devolução).
      await this.store.patchCall(cur.id, { status: 'queued', agent: '', achan: '', bridge: '', rec: '', transfers: cur.transfers + 1, target, prio: Math.min(9, cur.prio + 1), held: 0, playback: '', dir: '', enq: cur.enq || Date.now() });
      await this.ari.quiet(cur.node, 'POST', `/bridges/${cur.bridge}/removeChannel`, { channel: cur.chan });
      await this.ari.quiet(cur.node, 'DELETE', `/channels/${oldChan}`);
      await this.ari.quiet(cur.node, 'DELETE', `/bridges/${cur.bridge}`);
      if (cur.playback) await this.ari.quiet(cur.node, 'DELETE', `/playbacks/${cur.playback}`);
      await this.ari.quiet(cur.node, 'DELETE', `/channels/${cur.chan}/moh`);
      await this.ari.quiet(cur.node, 'DELETE', `/channels/${cur.chan}/mute`, { direction: 'in' });
      const wrap = this.settings(await this.channels.findOneBy({ id: cur.channelId })).wrapUpSeconds;
      await this.store.setAgent({ userId: oldAgent, tenantId: cur.tenantId }, wrap > 0 ? 'wrapup' : 'available', { endedCall: true, expect: ['oncall'] });
      if (wrap > 0) await this.store.scheduleWrapUp(oldAgent, Date.now() + wrap * 1000);
      this.emitAgent(oldAgent);
      await this.calls.update(cur.id, { transfers: cur.transfers + 1, departmentId: deptId });
      const dept = await this.departments.findOneBy({ id: deptId });
      const targetUser = target ? await this.users.findOneBy({ id: target }) : null;
      const conv = await this.conversations.findOneByOrFail({ id: cur.conv });
      await this.conversations.update(conv.id, { status: 'queued', assignedUserId: null, departmentId: deptId, queuedAt: new Date() });
      await this.note(conv, `${user.name} transferiu a chamada para ${targetUser ? targetUser.name : `o setor ${dept?.name}`}`, { event: 'transfer', callId: cur.id }, true);
      const fresh = (await this.store.getCall(cur.id))!;
      await this.store.patchCall(cur.id, { dept: deptId });
      await this.store.enqueue({ ...fresh, dept: deptId });
      await this.waitingAudio({ ...fresh, dept: deptId });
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
    const [agents, calls, depts, users, members] = await Promise.all([
      this.store.getAgents(tenantId),
      this.store.activeCallIds(tenantId).then((ids) => this.store.getCalls(ids)),
      this.departments.find({ where: { tenantId }, order: { position: 'ASC', name: 'ASC' } }),
      this.users.find({ where: { tenantId, active: true }, select: { id: true, name: true } }),
      this.members.findBy({ tenantId }),
    ]);
    const names = new Map(users.map((u) => [u.id, u.name]));
    const start = new Date(); start.setHours(0, 0, 0, 0);
    const all = await this.calls.find({ where: { tenantId, startedAt: MoreThanOrEqual(start) }, select: { status: true, waitSeconds: true, talkSeconds: true, answeredAt: true, direction: true } });
    const today = all.filter((c) => c.direction === 'in');
    const outToday = all.filter((c) => c.direction === 'out');
    const answered = today.filter((c) => c.answeredAt);
    const abandoned = today.filter((c) => c.status === 'abandoned' || c.status === 'unanswered');
    const avg = (xs: number[]) => (xs.length ? Math.round(xs.reduce((a, b) => a + b, 0) / xs.length) : 0);
    // Nível de serviço (padrão 80/20): atendidas no prazo do canal (20 s) ÷ (atendidas + abandonadas após 5 s).
    const sla = await this.slaSeconds(tenantId);
    const inSla = answered.filter((c) => (c.waitSeconds ?? 0) <= sla).length;
    const slaBase = answered.length + abandoned.filter((c) => (c.waitSeconds ?? 0) > 5).length;
    return {
      enabled: this.ari.enabled, connected: await this.ari.connected(),
      agents: agents.map((a) => ({
        userId: a.userId, name: names.get(a.userId) ?? a.name, status: a.status, since: a.since, reason: a.reason, callId: a.call || null,
        departmentIds: members.filter((m) => m.userId === a.userId).map((m) => m.departmentId),
      })),
      queues: depts.map((d) => {
        const waiting = calls.filter((c) => c.dept === d.id && c.status === 'queued');
        return {
          departmentId: d.id, name: d.name, waiting: waiting.length,
          longestWaitSeconds: waiting.length ? Math.round((now - Math.min(...waiting.map((c) => c.enq))) / 1000) : 0,
          agentsAvailable: agents.filter((a) => a.status === 'available' && members.some((m) => m.userId === a.userId && m.departmentId === d.id)).length,
        };
      }),
      calls: calls.map((c) => ({ ...this.callView(c, depts.find((d) => d.id === c.dept)?.name), agentName: c.agent ? names.get(c.agent) ?? '' : '' })),
      today: {
        received: today.length, answered: answered.length, abandoned: abandoned.length,
        averageWaitSeconds: avg(answered.map((c) => c.waitSeconds ?? 0)),
        averageTalkSeconds: avg(today.filter((c) => c.talkSeconds != null).map((c) => c.talkSeconds!)),
        serviceLevel: slaBase ? Math.round((inSla / slaBase) * 100) : null, slaSeconds: sla,
        outbound: outToday.length, outboundConnected: outToday.filter((c) => c.answeredAt).length,
        averageOutboundTalkSeconds: avg(outToday.filter((c) => c.talkSeconds != null).map((c) => c.talkSeconds!)),
      },
    };
  }

  async history(user: AuthUser, limit = 100) {
    const rows = await this.calls.find({ where: { tenantId: user.tenantId, ...(isSupervisor(user) ? {} : { agentUserId: user.id }) }, order: { startedAt: 'DESC' }, take: Math.min(limit, 500) });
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
    const id = `omni-p-${randomUUID()}`;
    try {
      await this.ari.request(call.node, 'POST', `/channels/${call.chan}/play/${id}`, { media: `sound:omnidesk/${call.channelId}/${name}`, lang: 'pt_BR' });
      await this.store.patchCall(call.id, { playback: id });
      return true;
    } catch {
      return false;
    }
  }

  private async slaSeconds(tenantId: string) {
    const ch = await this.channels.findOne({ where: { tenantId, type: 'voice' }, order: { createdAt: 'ASC' } });
    return ch?.settings?.voice?.slaSeconds ?? 20;
  }

  /**
   * Relatório de telefonia do período (datas no fuso da empresa): totais, por dia, por hora, por setor e por
   * atendente. Recebidas: atendidas, abandonadas, nível de serviço, TME e TMA. Saída: tentativas, completadas, TMA.
   */
  async reports(user: AuthUser, fromDay: string, toDay: string) {
    const day = /^\d{4}-\d{2}-\d{2}$/;
    if (!day.test(fromDay) || !day.test(toDay)) throw new BadRequestException('Use datas no formato AAAA-MM-DD');
    const span = (Date.parse(toDay) - Date.parse(fromDay)) / 86_400_000;
    if (!(span >= 0) || span > 366) throw new BadRequestException('Período inválido (máximo de 1 ano)');
    const tenantId = user.tenantId;
    const tenant = await this.tenants.findOneBy({ id: tenantId });
    const tz = tenant?.settings?.businessHours?.timezone || 'America/Sao_Paulo';
    const sla = await this.slaSeconds(tenantId);
    // Agregado no banco: um relatório de um ano de call center não cabe na memória linha a linha.
    const metrics = `
      count(*) FILTER (WHERE direction = 'in')::int AS received,
      count(*) FILTER (WHERE direction = 'in' AND "answeredAt" IS NOT NULL)::int AS answered,
      count(*) FILTER (WHERE direction = 'in' AND status IN ('abandoned', 'unanswered'))::int AS abandoned,
      count(*) FILTER (WHERE direction = 'in' AND status = 'closed_hours')::int AS "closedHours",
      count(*) FILTER (WHERE direction = 'in' AND "answeredAt" IS NOT NULL AND coalesce("waitSeconds", 0) <= $4)::int AS "inSla",
      count(*) FILTER (WHERE direction = 'in' AND status IN ('abandoned', 'unanswered') AND coalesce("waitSeconds", 0) > 5)::int AS "lateAbandoned",
      coalesce(round(avg("waitSeconds") FILTER (WHERE direction = 'in' AND "answeredAt" IS NOT NULL)), 0)::int AS "averageWaitSeconds",
      coalesce(round(avg("talkSeconds") FILTER (WHERE direction = 'in' AND "talkSeconds" IS NOT NULL)), 0)::int AS "averageTalkSeconds",
      coalesce(max("waitSeconds") FILTER (WHERE direction = 'in'), 0)::int AS "longestWaitSeconds",
      count(*) FILTER (WHERE direction = 'out')::int AS outbound,
      count(*) FILTER (WHERE direction = 'out' AND "answeredAt" IS NOT NULL)::int AS "outboundConnected",
      coalesce(round(avg("talkSeconds") FILTER (WHERE direction = 'out' AND "talkSeconds" IS NOT NULL)), 0)::int AS "averageOutboundTalkSeconds",
      coalesce(sum("talkSeconds"), 0)::int AS "totalTalkSeconds"`;
    const where = `"tenantId" = $1 AND "startedAt" >= ($2::date::timestamp AT TIME ZONE $5) AND "startedAt" < (($3::date + 1)::timestamp AT TIME ZONE $5)`;
    const args = [tenantId, fromDay, toDay, sla, tz];
    const q = (group: string, key: string) => this.calls.query(
      `SELECT ${key} AS key, ${metrics} FROM voice_calls WHERE ${where} ${group ? `GROUP BY 1 ORDER BY 1` : ''}`, args,
    ) as Promise<Record<string, string | number | null>[]>;
    const [[total], byDay, byHour, byDept, byAgent, depts, users] = await Promise.all([
      q('', 'NULL'),
      q('g', `to_char("startedAt" AT TIME ZONE $5, 'YYYY-MM-DD')`),
      q('g', `extract(hour FROM "startedAt" AT TIME ZONE $5)::int`),
      q('g', `"departmentId"`),
      q('g', `"agentUserId"`),
      this.departments.find({ where: { tenantId }, select: { id: true, name: true } }),
      this.users.find({ where: { tenantId }, select: { id: true, name: true } }),
    ]);
    const finish = (r: Record<string, string | number | null>): Record<string, string | number | null> => {
      const n = (k: string) => Number(r[k] ?? 0);
      const base = n('answered') + n('lateAbandoned');
      const { key: _key, ...rest } = r;
      return { ...rest, serviceLevel: base ? Math.round((n('inSla') / base) * 100) : null, abandonRate: n('received') ? Math.round((n('abandoned') / n('received')) * 100) : null };
    };
    const dn = new Map(depts.map((d) => [d.id, d.name]));
    const un = new Map(users.map((u) => [u.id, u.name]));
    return {
      from: fromDay, to: toDay, timezone: tz, slaSeconds: sla,
      total: finish(total!),
      byDay: byDay.map((r) => finish({ ...r, day: r.key })),
      byHour: byHour.map((r) => finish({ ...r, hour: r.key })),
      byDepartment: byDept.map((r) => finish({ ...r, departmentId: r.key, name: r.key ? dn.get(String(r.key)) ?? 'Setor removido' : 'Sem setor' })),
      byAgent: byAgent.filter((r) => r.key).map((r) => finish({ ...r, userId: r.key, name: un.get(String(r.key)) ?? 'Usuário removido' })),
    };
  }

  /** O mesmo relatório em CSV (planilha), uma linha por dia, setor e atendente. */
  async reportsCsv(user: AuthUser, fromDay: string, toDay: string) {
    const r = await this.reports(user, fromDay, toDay);
    const cols = ['received', 'answered', 'abandoned', 'abandonRate', 'serviceLevel', 'averageWaitSeconds', 'averageTalkSeconds', 'longestWaitSeconds', 'closedHours', 'outbound', 'outboundConnected', 'averageOutboundTalkSeconds', 'totalTalkSeconds'] as const;
    const head = ['tipo', 'item', 'recebidas', 'atendidas', 'abandonadas', 'abandono_%', 'nivel_servico_%', 'tme_s', 'tma_s', 'maior_espera_s', 'fora_horario', 'saida_tentativas', 'saida_completadas', 'saida_tma_s', 'tempo_total_falado_s'];
    // Texto vindo de cadastro (nome de setor/atendente) não pode virar fórmula na planilha.
    const cell = (v: unknown) => {
      let t = v == null ? '' : String(v);
      if (/^[=+\-@\t\r]/.test(t)) t = `'${t}`;
      return /[";\n,]/.test(t) ? `"${t.replace(/"/g, '""')}"` : t;
    };
    const line = (kind: string, item: unknown, row: Record<string, unknown>) => [kind, item, ...cols.map((c) => row[c])].map(cell).join(',');
    return [
      head.join(','),
      line('total', `${r.from} a ${r.to}`, r.total),
      ...r.byDay.map((x) => line('dia', x.day, x)),
      ...r.byDepartment.map((x) => line('setor', x.name, x)),
      ...r.byAgent.map((x) => line('atendente', x.name, x)),
    ].join('\r\n') + '\r\n';
  }

  private async activeOnChannel(tenantId: string, channelId: string) {
    return (await this.store.getCalls(await this.store.activeCallIds(tenantId))).filter((c) => c.channelId === channelId).length;
  }

  private async endpointOnline(userId: string) {
    // Com proxy SIP na frente (VOIP_AGENT_DIAL apontando para o Kamailio), o registro do ramal fica no proxy:
    // quem cuida do ramal fora do ar é a própria oferta (falha ao ligar = atendente sai do PABX).
    if (!config.voice.agentDial.startsWith('PJSIP/{endpoint}')) return true;
    try {
      const ep = await this.ari.request<{ state?: string }>(0, 'GET', `/endpoints/PJSIP/${agentEndpoint(userId)}`);
      return ep.state === 'online';
    } catch {
      return false;
    }
  }

  private async memberOfAny(user: AuthUser) {
    return this.members.existsBy({ tenantId: user.tenantId, userId: user.id });
  }

  /** Habilidade de cada atendente em cada fila (cache de 10 s). */
  private async skills(tenantId: string) {
    const hit = this.membersCache.get(tenantId);
    if (hit && Date.now() - hit.at < 10_000) return hit.byDept;
    const rows = await this.members.findBy({ tenantId });
    const byDept = new Map<string, Map<string, number>>();
    for (const r of rows) {
      if (!byDept.has(r.departmentId)) byDept.set(r.departmentId, new Map());
      byDept.get(r.departmentId)!.set(r.userId, r.voiceSkill ?? 5);
    }
    this.membersCache.set(tenantId, { at: Date.now(), byDept });
    return byDept;
  }

  invalidateSkills(tenantId: string) {
    this.membersCache.delete(tenantId);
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
      answeredAt: c.answered || null, held: !!c.held, transfers: c.transfers,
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
