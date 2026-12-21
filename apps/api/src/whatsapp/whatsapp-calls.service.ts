import { BadRequestException, ConflictException, ForbiddenException, Injectable, Logger, NotFoundException, type OnModuleDestroy, type OnModuleInit } from '@nestjs/common';
import { InjectDataSource, InjectRepository } from '@nestjs/typeorm';
import { DataSource, Repository } from 'typeorm';
import { AuditService } from '../audit/audit.service.js';
import { findWhatsAppContact } from '../channels/channel-common.js';
import { isSupervisor, type AuthUser } from '../common/types.js';
import { config } from '../config.js';
import { ConversationsService } from '../conversations/conversations.service.js';
import { protocolOf } from '../conversations/conversation-view.js';
import { MessagingService } from '../conversations/messaging.service.js';
import { RoutingService } from '../conversations/routing.service.js';
import { Channel, Contact, Conversation, Department, WhatsAppCall } from '../entities/index.js';
import type { WhatsAppCallStatus } from '../entities/whatsapp-call.entity.js';
import { RealtimeService, rooms } from '../realtime/realtime.service.js';
import { WhatsAppClient } from './whatsapp.client.js';

/** Tempo tocando antes de recusar sozinho (a Meta derruba a chamada que ninguém atende). */
const RING_MS = Math.max(500, Number(process.env.WA_CALL_RING_MS) || 28_000);
const TICK_MS = Math.max(200, Number(process.env.WA_CALL_TICK_MS) || 3_000);
const MAX_SDP = 20_000;
const CALL_ID = /^[\w.=:-]{1,200}$/;

/** Evento `calls` do webhook da Meta (só os campos usados). */
export interface WaCallEvent {
  id: string; from?: string; to?: string; event?: string; direction?: string; status?: string; duration?: number;
  session?: { sdp_type?: string; sdp?: string };
}

export const validSdp = (sdp: unknown, type: 'offer' | 'answer'): sdp is string =>
  typeof sdp === 'string' && sdp.length > 20 && sdp.length <= MAX_SDP && sdp.startsWith('v=0') && /\nm=audio /.test(sdp)
  && (type === 'answer' ? /\na=fingerprint:/.test(sdp) : true);

/** Ligações do WhatsApp (Calling API): recebe o aviso da Meta, toca para os atendentes e atende pelo navegador (WebRTC). */
@Injectable()
export class WhatsAppCallsService implements OnModuleInit, OnModuleDestroy {
  private readonly logger = new Logger(WhatsAppCallsService.name);
  private timer?: NodeJS.Timeout;
  private busy = false;

  constructor(
    @InjectDataSource() private readonly ds: DataSource,
    @InjectRepository(WhatsAppCall) private readonly calls: Repository<WhatsAppCall>,
    @InjectRepository(Contact) private readonly contacts: Repository<Contact>,
    @InjectRepository(Conversation) private readonly conversations: Repository<Conversation>,
    @InjectRepository(Department) private readonly departments: Repository<Department>,
    @InjectRepository(Channel) private readonly channels: Repository<Channel>,
    private readonly client: WhatsAppClient,
    private readonly messaging: MessagingService,
    private readonly routing: RoutingService,
    private readonly convs: ConversationsService,
    private readonly realtime: RealtimeService,
    private readonly audit: AuditService,
  ) {}

  onModuleInit() { this.timer = setInterval(() => void this.tick(), TICK_MS); }
  onModuleDestroy() { clearInterval(this.timer); }

  // ---------------- Webhook ----------------

  async handleEvent(channel: Channel, ev: WaCallEvent, waContacts: { wa_id: string; profile?: { name?: string } }[]) {
    if (typeof ev?.id !== 'string' || !CALL_ID.test(ev.id)) return;
    const event = String(ev.event ?? '').toLowerCase();
    if (event === 'connect') return this.onConnect(channel, ev, waContacts);
    if (event === 'terminate') return this.onTerminate(channel, ev);
    // Outros eventos (ex.: ringing/accept de chamadas feitas pela empresa) ainda não são usados.
  }

  private async onConnect(channel: Channel, ev: WaCallEvent, waContacts: { wa_id: string; profile?: { name?: string } }[]) {
    // Só ligações do cliente para a empresa; a Meta também avisa das que a empresa inicia.
    if (String(ev.direction ?? 'USER_INITIATED').toUpperCase() !== 'USER_INITIATED') return;
    const from = String(ev.from ?? '').replace(/\D/g, '');
    const offer = ev.session?.sdp;
    if (!from || from.length > 20 || !validSdp(offer, 'offer')) { this.logger.warn(`Ligação ${ev.id} ignorada: dados inválidos`); return; }
    if (await this.calls.existsBy({ callId: ev.id })) return; // a Meta pode reenviar

    const refuse = async (why: string) => {
      this.logger.log(`Ligação ${ev.id} recusada: ${why}`);
      await this.client.callAction(channel.id, ev.id, 'reject').catch((e: Error) => this.logger.warn(`reject: ${e.message}`));
    };
    if (channel.settings?.callingEnabled === false) return refuse('chamadas desligadas no canal');
    if ((await this.calls.countBy({ tenantId: channel.tenantId, channelId: channel.id, status: 'ringing' })) >= config.voice.maxCallsPerTrunk) return refuse('muitas ligações tocando');

    const dept = await this.pickDepartment(channel);
    if (!dept) return refuse('sem setor configurado');

    const name = waContacts.find((c) => c.wa_id === from)?.profile?.name ?? from;
    let contact = await findWhatsAppContact(this.contacts, channel.tenantId, from);
    if (!contact) {
      contact = await this.contacts.save(this.contacts.create({ tenantId: channel.tenantId, channelType: 'whatsapp', externalId: from, name: name.slice(0, 120), phone: from }));
    }

    // Reaproveita o atendimento em andamento do cliente; senão abre um na fila do setor.
    const { conv, call } = await this.ds.transaction(async (em) => {
      await em.query('SELECT pg_advisory_xact_lock(hashtext($1))', [`contact:${contact!.id}`]);
      let conv = await em.findOne(Conversation, {
        where: ['bot', 'queued', 'open'].map((status) => ({ tenantId: channel.tenantId, contactId: contact!.id, channelId: channel.id, status: status as Conversation['status'] })),
      });
      if (!conv) {
        const now = new Date();
        conv = await em.save(Conversation, em.create(Conversation, {
          tenantId: channel.tenantId, contactId: contact!.id, channelId: channel.id, departmentId: dept.id,
          status: 'queued', queuedAt: now, lastMessageAt: now,
        }));
      } else if (conv.status === 'bot') {
        // O cliente ligou no meio do menu: segue direto para o setor.
        await em.update(Conversation, conv.id, { status: 'queued', departmentId: conv.departmentId ?? dept.id, queuedAt: new Date(), botState: null });
        Object.assign(conv, { status: 'queued', departmentId: conv.departmentId ?? dept.id });
      }
      const call = await em.save(WhatsAppCall, em.create(WhatsAppCall, {
        tenantId: channel.tenantId, channelId: channel.id, conversationId: conv.id, contactId: contact!.id, callId: ev.id,
        fromNumber: from, status: 'ringing', offerSdp: offer, startedAt: new Date(),
      }));
      return { conv, call };
    });
    await this.note(conv, '📞 Ligação do WhatsApp recebida', { event: 'wa_call', callId: call.id, status: 'ringing' });
    if (conv.status === 'queued' && conv.departmentId) await this.routing.routeDepartment(channel.tenantId, conv.departmentId).catch(() => undefined);
    const fresh = (await this.conversations.findOneBy({ id: conv.id })) ?? conv;
    this.emit(fresh, call, name);
    await this.messaging.emitConversation(conv.id);
  }

  private async onTerminate(channel: Channel, ev: WaCallEvent) {
    const call = await this.calls.findOneBy({ callId: ev.id, tenantId: channel.tenantId });
    if (!call || !['ringing', 'answered'].includes(call.status)) return;
    const wasRinging = call.status === 'ringing';
    const now = new Date();
    const talk = !wasRinging && call.answeredAt ? Math.max(0, Math.round((+now - +call.answeredAt) / 1000)) : null;
    const patch = { status: (wasRinging ? 'missed' : 'completed') as WhatsAppCallStatus, endedAt: now, offerSdp: null, talkSeconds: Number.isFinite(ev.duration) ? Number(ev.duration) : talk, endReason: (ev.status ?? 'terminated').toString().slice(0, 60) };
    // Só uma vez: o atendente e a Meta podem encerrar ao mesmo tempo.
    const res = await this.calls.update({ id: call.id, status: call.status }, patch);
    if (!res.affected) return;
    await this.afterEnd({ ...call, ...patch });
  }

  // ---------------- Ações do atendente ----------------

  async accept(user: AuthUser, id: string, answerSdp: string) {
    if (!validSdp(answerSdp, 'answer')) throw new BadRequestException('Resposta SDP inválida');
    const call = await this.mine(user, id);
    const conv = await this.convs.findAccessible(user, call.conversationId);
    // Quem atende primeiro leva: a atualização só vale se ainda estiver tocando.
    const claim = await this.calls.update({ id: call.id, status: 'ringing' }, { status: 'answered', agentUserId: user.id, answeredAt: new Date() });
    if (!claim.affected) throw new ConflictException('Esta ligação já foi atendida ou encerrada');
    try {
      await this.client.callAction(conv.channelId, call.callId, 'pre_accept', answerSdp);
      await this.client.callAction(conv.channelId, call.callId, 'accept', answerSdp);
    } catch (err) {
      await this.calls.update({ id: call.id }, { status: 'failed', endedAt: new Date(), offerSdp: null, endReason: `meta: ${(err as Error).message}`.slice(0, 60) });
      await this.afterEnd({ ...call, status: 'failed', endedAt: new Date() });
      throw new BadRequestException(`A Meta não aceitou a chamada: ${(err as Error).message}`);
    }
    await this.calls.update({ id: call.id }, { offerSdp: null });
    // O atendente passa a ser o responsável pelo atendimento.
    await this.convs.accept(user, conv.id).catch(() => undefined);
    await this.audit.log({ tenantId: user.tenantId, userId: user.id, action: 'wa_call.accept', entity: 'whatsapp_call', entityId: call.id });
    const updated = await this.calls.findOneByOrFail({ id: call.id });
    this.emitState(conv, updated);
    return this.view(updated);
  }

  async reject(user: AuthUser, id: string) {
    const call = await this.mine(user, id);
    await this.convs.findAccessible(user, call.conversationId);
    const claim = await this.calls.update({ id: call.id, status: 'ringing' }, { status: 'rejected', endedAt: new Date(), offerSdp: null, agentUserId: user.id, endReason: 'rejected' });
    if (!claim.affected) throw new ConflictException('Esta ligação já foi atendida ou encerrada');
    await this.client.callAction(call.channelId, call.callId, 'reject').catch((e: Error) => this.logger.warn(`reject: ${e.message}`));
    await this.afterEnd({ ...call, status: 'rejected', endedAt: new Date(), agentUserId: user.id });
    return this.view(await this.calls.findOneByOrFail({ id: call.id }));
  }

  async terminate(user: AuthUser, id: string) {
    const call = await this.mine(user, id);
    if (call.status === 'ringing') return this.reject(user, id);
    if (call.agentUserId !== user.id && !isSupervisor(user)) throw new ForbiddenException('Só quem atendeu ou um supervisor pode encerrar');
    const now = new Date();
    const talk = call.answeredAt ? Math.max(0, Math.round((+now - +call.answeredAt) / 1000)) : 0;
    const claim = await this.calls.update({ id: call.id, status: 'answered' }, { status: 'completed', endedAt: now, talkSeconds: talk, endReason: 'agent_hangup' });
    if (!claim.affected) throw new ConflictException('A ligação já terminou');
    await this.client.callAction(call.channelId, call.callId, 'terminate').catch((e: Error) => this.logger.warn(`terminate: ${e.message}`));
    await this.afterEnd({ ...call, status: 'completed', endedAt: now, talkSeconds: talk });
    return this.view(await this.calls.findOneByOrFail({ id: call.id }));
  }

  /** Ligações tocando agora que este usuário pode atender (para quem recarregou a página). */
  async active(user: AuthUser) {
    const rows = await this.calls.createQueryBuilder('w')
      .innerJoinAndSelect(Conversation, 'c', 'c.id = w.conversationId')
      .where('w.tenantId = :t AND w.status = :s AND w.startedAt > :since', { t: user.tenantId, s: 'ringing', since: new Date(Date.now() - RING_MS * 2) })
      .getMany();
    const out = [];
    for (const call of rows) {
      const conv = await this.conversations.findOneBy({ id: call.conversationId });
      if (!conv || !(await this.canRing(user, conv))) continue;
      out.push(await this.payload(conv, call));
    }
    return out;
  }

  async setCalling(user: AuthUser, channelId: string, enabled: boolean) {
    const ch = await this.channels.findOneBy({ id: channelId, tenantId: user.tenantId, type: 'whatsapp' });
    if (!ch) throw new NotFoundException('Canal não encontrado');
    try { await this.client.setCalling(ch.id, enabled); }
    catch (err) { throw new BadRequestException(`A Meta recusou a alteração: ${(err as Error).message}`); }
    await this.channels.update(ch.id, { settings: { ...ch.settings, callingEnabled: enabled } });
    await this.audit.log({ tenantId: user.tenantId, userId: user.id, action: 'wa_call.settings', entity: 'channel', entityId: ch.id, meta: { enabled } });
    return { enabled };
  }

  async callingStatus(user: AuthUser, channelId: string) {
    const ch = await this.channels.findOneBy({ id: channelId, tenantId: user.tenantId, type: 'whatsapp' });
    if (!ch) throw new NotFoundException('Canal não encontrado');
    const remote = await this.client.getCalling(ch.id).then((r) => r.calling?.status ?? null).catch(() => null);
    return { enabled: ch.settings?.callingEnabled !== false, meta: remote };
  }

  // ---------------- Internos ----------------

  /** Recusa as ligações que ninguém atendeu a tempo. */
  async tick() {
    if (this.busy) return;
    this.busy = true;
    try {
      const stale = await this.calls.createQueryBuilder('w')
        .where('w.status = :s AND w.startedAt < :t', { s: 'ringing', t: new Date(Date.now() - RING_MS) }).limit(50).getMany();
      for (const call of stale) {
        const res = await this.calls.update({ id: call.id, status: 'ringing' }, { status: 'missed', endedAt: new Date(), offerSdp: null, endReason: 'no_answer' });
        if (!res.affected) continue;
        await this.client.callAction(call.channelId, call.callId, 'reject').catch((e: Error) => this.logger.warn(`reject: ${e.message}`));
        await this.afterEnd({ ...call, status: 'missed', endedAt: new Date() });
      }
    } catch (err) {
      this.logger.error(`Vigia de ligações: ${(err as Error).message}`);
    } finally { this.busy = false; }
  }

  private async mine(user: AuthUser, id: string) {
    const call = await this.calls.findOneBy({ id, tenantId: user.tenantId });
    if (!call) throw new NotFoundException('Ligação não encontrada');
    return call;
  }

  private async pickDepartment(channel: Channel) {
    const id = channel.settings?.callingDepartmentId ?? channel.settings?.defaultDepartmentId;
    if (id) { const d = await this.departments.findOneBy({ id, tenantId: channel.tenantId }); if (d) return d; }
    return this.departments.findOne({ where: { tenantId: channel.tenantId }, order: { position: 'ASC', name: 'ASC' } });
  }

  private async canRing(user: AuthUser, conv: Conversation) {
    if (isSupervisor(user)) return true;
    if (conv.assignedUserId) return conv.assignedUserId === user.id;
    if (!conv.departmentId) return true;
    return this.routing.memberOf(user.tenantId, user.id, conv.departmentId);
  }

  private async payload(conv: Conversation, call: WhatsAppCall, name?: string) {
    const contact = name ? null : await this.contacts.findOneBy({ id: call.contactId });
    return {
      id: call.id, conversationId: conv.id, protocol: protocolOf(conv), status: call.status,
      contactName: name ?? contact?.name ?? call.fromNumber, phone: call.fromNumber,
      offerSdp: call.status === 'ringing' ? call.offerSdp : null, startedAt: call.startedAt, ringSeconds: Math.round(RING_MS / 1000),
      agentUserId: call.agentUserId, talkSeconds: call.talkSeconds,
    };
  }

  /** Quem recebe o toque: o responsável (se já houver), senão o setor, e sempre os supervisores. */
  private targets(conv: Conversation) {
    const list = [rooms.supervisors(conv.tenantId)];
    if (conv.assignedUserId) list.push(rooms.user(conv.assignedUserId));
    else list.push(conv.departmentId ? rooms.dept(conv.departmentId) : rooms.tenant(conv.tenantId));
    return list;
  }

  private emit(conv: Conversation, call: WhatsAppCall, name?: string) {
    void this.payload(conv, call, name).then((p) => this.realtime.toAgents(this.targets(conv), 'wa_call', p)).catch(() => undefined);
  }

  private emitState(conv: Conversation, call: WhatsAppCall) {
    // Estado sem a oferta SDP: serve para fechar o toque nos outros atendentes e atualizar o painel.
    void this.payload(conv, call).then((p) => this.realtime.toAgents([...this.targets(conv), ...(call.agentUserId ? [rooms.user(call.agentUserId)] : [])], 'wa_call', p)).catch(() => undefined);
  }

  private async afterEnd(call: WhatsAppCall) {
    const conv = await this.conversations.findOneBy({ id: call.conversationId });
    if (!conv) return;
    const label = call.status === 'completed' ? `📞 Ligação do WhatsApp encerrada${call.talkSeconds ? ` (${fmt(call.talkSeconds)})` : ''}`
      : call.status === 'rejected' ? '📞 Ligação do WhatsApp recusada'
      : call.status === 'failed' ? '📞 Ligação do WhatsApp não conectou (erro na Meta)'
      : '📞 Ligação do WhatsApp perdida';
    await this.note(conv, label, { event: 'wa_call', callId: call.id, status: call.status, talkSeconds: call.talkSeconds });
    this.emitState(conv, call);
  }

  private async note(conv: Conversation, body: string, meta: Record<string, unknown>) {
    const msg = await this.messaging.save(conv, { senderType: 'system', type: 'call', body, meta, internal: false });
    await this.messaging.publish(conv, msg);
  }

  private view(c: WhatsAppCall) {
    return { id: c.id, status: c.status, conversationId: c.conversationId, talkSeconds: c.talkSeconds, startedAt: c.startedAt, answeredAt: c.answeredAt, endedAt: c.endedAt };
  }
}

const fmt = (s: number) => `${Math.floor(s / 60)}:${String(s % 60).padStart(2, '0')}`;
