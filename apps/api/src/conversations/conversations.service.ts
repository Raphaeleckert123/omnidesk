import { FloodGuardService } from '../security/flood-guard.service.js';
import { IncidentService } from '../security/incident.service.js';
import { InboundGuardService } from '../security/inbound-guard.service.js';
import { queueOf } from '../settings/queue-settings.js';
import { breakerOf, breakerPaused } from '../ai/ai-breaker.service.js';
import { BadRequestException, ConflictException, ForbiddenException, Injectable, Logger, NotFoundException } from '@nestjs/common';
import { InjectDataSource, InjectRepository } from '@nestjs/typeorm';
import { Brackets, DataSource, EntityManager, IsNull, LessThan, Not, Repository } from 'typeorm';
import { AuditService } from '../audit/audit.service.js';
import { isSupervisor, type AuthUser } from '../common/types.js';
import { AiService } from '../ai/ai.service.js';
import { isOpen } from '../common/business-hours.js';
import { digitsOnly, normalizePhone } from '../common/phone.js';
import { findWhatsAppContact } from '../channels/channel-common.js';
import { Channel, Contact, Conversation, ConversationEvent, Department, Message, Tenant, User } from '../entities/index.js';
import { announceConversationEvent } from './conversation-events.js';
import type { ConversationEventType } from '../entities/conversation-event.entity.js';
import { TranscriptionService } from '../ai/transcription.service.js';
import { ASSISTANT_FLOW_ID, assistantGraph, FlowEngine } from '../flows/flow-engine.service.js';
import type { FlowGraph } from '../entities/flow.entity.js';
import { MediaService } from '../media/media.service.js';
import { renderTemplate, templateVariableCount, WhatsAppClient } from '../whatsapp/whatsapp.client.js';
import { toVisitorMessage } from './channel-dispatcher.service.js';
import { protocolOf, toView, withViewJoins } from './conversation-view.js';
import type { ListConversationsQuery, TransferDto, UpdateContactDto } from './conversations.dto.js';
import { MessagingService } from './messaging.service.js';
import { CustomersService } from '../customers/customers.service.js';
import { CampaignsService } from '../campaigns/campaigns.service.js';
import { RoutingService } from './routing.service.js';
import { csatOf, parseScore } from './csat.js';
import { RealtimeService } from '../realtime/realtime.service.js';
import { META_HUMAN_AGENT_WINDOW_MS } from '../channels/meta-messaging.client.js';
import { TenantStatusService } from '../common/tenant-status.service.js';

export interface InboundMessage {
  channel: Channel;
  contact: Contact;
  body: string;
  externalId?: string | null;
  /** Anexo recebido (ex.: foto enviada pelo WhatsApp). */
  attachment?: { buffer: Buffer; mimeType: string; fileName?: string } | null;
  /** Dados do canal guardados na mensagem (ex.: assunto e Message-ID do e-mail). */
  meta?: Record<string, unknown> | null;
}

const WHATSAPP_WINDOW_MS = 24 * 3600_000;

export const PRIORITY_LABEL = ['normal', 'alta', 'urgente'];

@Injectable()
export class ConversationsService {
  private readonly logger = new Logger(ConversationsService.name);

  constructor(
    @InjectDataSource() private readonly ds: DataSource,
    private readonly messaging: MessagingService,
    private readonly routing: RoutingService,
    private readonly realtime: RealtimeService,
    private readonly audit: AuditService,
    private readonly flows: FlowEngine,
    private readonly media: MediaService,
    private readonly whatsapp: WhatsAppClient,
    private readonly ai: AiService,
    private readonly transcription: TranscriptionService,
    private readonly customers: CustomersService,
    private readonly campaigns: CampaignsService,
    private readonly inboundGuard: InboundGuardService,
    private readonly flood: FloodGuardService,
    private readonly tenantStatus: TenantStatusService,
    private readonly incident: IncidentService,
    @InjectRepository(Conversation) private readonly conversations: Repository<Conversation>,
    @InjectRepository(Message) private readonly messages: Repository<Message>,
    @InjectRepository(ConversationEvent) private readonly events: Repository<ConversationEvent>,
    @InjectRepository(Department) private readonly departments: Repository<Department>,
    @InjectRepository(Contact) private readonly contacts: Repository<Contact>,
    @InjectRepository(User) private readonly users: Repository<User>,
    @InjectRepository(Channel) private readonly channels: Repository<Channel>,
  ) {}

  // ================= Entrada (cliente → empresa) =================

  /** Processa uma mensagem recebida de qualquer canal. */
  async handleInbound(input: InboundMessage): Promise<Message | null> {
    const { channel, contact } = input;
    // Empresa suspensa: nada entra, por nenhum canal de mensagem.
    if (await this.tenantStatus.isSuspended(channel.tenantId)) return null;
    // Flood: cliente que dispara mensagens sem parar, ou canal em contenção, não chega a abrir atendimento (null = descartada).
    if (!(await this.flood.admit(channel, contact))) return null;
    // Incidente em massa: o cliente recebe o aviso com a previsão e não entra na fila (a menos que peça um atendente).
    if (!(await this.incident.admit(channel, contact, input.body))) return null;
    let openedNew = false;
    // Proteção da entrada: links fora da lista permitida saem do texto; arquivos passam pelos limites da empresa.
    const guard = await this.inboundGuard.settings(channel.tenantId);
    const filtered = this.inboundGuard.filterLinks(guard, input.body);
    if (filtered.text !== input.body) input = { ...input, body: filtered.text as string, meta: { ...input.meta, ...(filtered.blocked.length ? { blockedLinks: filtered.blocked } : {}) } };
    const guardNotes: string[] = filtered.blocked.length ? [`🔗 Link removido da mensagem (fora da lista de links permitidos): ${filtered.blocked.join(', ')}`] : [];
    const pending: { conv: Conversation; msg: Message }[] = [];
    let routeDept: string | null = null;
    let closed = false;

    const { conv, inbound } = await this.ds.transaction(async (em) => {
      // Trava por contato: duas mensagens simultâneas não criam duas conversas.
      await em.query('SELECT pg_advisory_xact_lock(hashtext($1))', [`contact:${contact.id}`]);

      let conv = await em.findOne(Conversation, {
        where: [
          { tenantId: channel.tenantId, contactId: contact.id, channelId: channel.id, status: 'bot' },
          { tenantId: channel.tenantId, contactId: contact.id, channelId: channel.id, status: 'queued' },
          { tenantId: channel.tenantId, contactId: contact.id, channelId: channel.id, status: 'open' },
        ],
      });
      // Resposta à pesquisa de satisfação de um atendimento recém-finalizado: não abre atendimento novo.
      if (!conv && input.body && !input.attachment) {
        const answered = await this.csatAnswer(em, channel, contact, input, pending);
        if (answered) return answered;
      }
      const isNew = !conv;
      if (isNew) openedNew = true;
      if (!conv) {
        conv = await em.save(Conversation, em.create(Conversation, {
          tenantId: channel.tenantId, contactId: contact.id, channelId: channel.id, status: 'bot', lastMessageAt: new Date(),
        }));
      }

      let mediaId: string | null = null;
      let type: Message['type'] = 'text';
      if (input.attachment) {
        const why = await this.inboundGuard.checkFile(guard, contact.id, input.attachment, this.media.typeOf(input.attachment.mimeType));
        if (why) {
          guardNotes.push(`🚫 Arquivo recusado: ${why}.`);
        } else {
          try {
            const saved = await this.media.save({ tenantId: channel.tenantId, conversationId: conv.id, ...input.attachment }, em, guard.files.maxMB * 1_048_576);
            mediaId = saved.media.id;
            type = saved.type;
          } catch (err) {
            this.logger.warn(`Anexo recebido recusado: ${(err as Error).message}`);
            guardNotes.push(`🚫 Arquivo recusado: ${(err as { response?: { message?: string } }).response?.message ?? 'não passou na verificação de segurança'}.`);
          }
        }
      }
      const inbound = await this.messaging.save(conv, {
        senderType: 'contact', body: input.body, type, mediaId, senderName: contact.name, externalId: input.externalId ?? null, meta: input.meta ?? null,
      }, em);

      const say = async (body: string, meta: Record<string, unknown> | null = null) =>
        pending.push({ conv: conv!, msg: await this.messaging.save(conv!, { senderType: 'bot', body, meta }, em) });
      const note = async (body: string, meta: Record<string, unknown> | null = null) =>
        pending.push({ conv: conv!, msg: await this.messaging.save(conv!, { senderType: 'system', body, meta, internal: true }, em) });

      for (const g of guardNotes) await note(g, { event: 'inbound_guard' });
      if (isNew) {
        // Cliente que volta: reconhecido pelo telefone (cadastro de clientes).
        const known = await this.customers.recognize(contact, em);
        if (known) await note(`👤 Cliente reconhecido pelo telefone: ${known.name}`, { event: 'customer', customerId: known.id, by: 'phone' });
        // Resposta a uma campanha: avisa o atendente do que foi enviado e etiqueta o atendimento.
        if (channel.type === 'whatsapp') {
          const origin = await this.campaigns.replyOrigin(channel.tenantId, contact, input.body ?? '', em);
          if (origin) {
            await note(`📣 Respondeu à campanha "${origin.campaignName}" (enviada ${origin.sentAt.toLocaleString('pt-BR', { timeZone: 'America/Sao_Paulo' })}): ${origin.text}`, { event: 'campaign_reply', campaignId: origin.campaignId });
            if (origin.tagId) await em.update(Conversation, conv.id, { tagIds: [origin.tagId] });
            if (origin.optOut) await note('🚫 O cliente pediu para não receber mais campanhas (marcado no cadastro).', { event: 'opt_out' });
          }
        }
      }

      if (conv.status === 'bot') {
        // Canal sem fluxo com o assistente de IA ligado: a IA atende primeiro (fluxo "virtual").
        let assistant: FlowGraph | undefined;
        if (!channel.settings?.flowId && channel.settings?.ai?.mode === 'custom' && channel.settings.ai.autoReply) {
          const { ai } = await this.ai.settingsOf(channel.tenantId, channel.id, em);
          if (ai.enabled && ai.autoReply) {
            const tenant = await em.findOneBy(Tenant, { id: channel.tenantId });
            if (breakerPaused(tenant?.settings)) { if (isNew) await say(breakerOf(tenant?.settings).message); } // incidente: sem IA, direto ao menu/fila
            else assistant = assistantGraph(ai.welcome, ai.maxTurns);
          }
        }
        const flowId = channel.settings?.flowId || (assistant ? ASSISTANT_FLOW_ID : null);
        const protocol = protocolOf(conv);
        let decision: { outcome: 'wait' | 'transfer' | 'close'; departmentId?: string | null; announce?: boolean } | null = null;

        if (flowId && (isNew || conv.botState)) {
          // Fluxo do editor visual (ou o assistente do canal)
          const result = isNew
            ? await this.flows.start(em, conv, contact, flowId, protocol, input.body || null, assistant)
            : await this.flows.resume(em, conv, contact, input.body, protocol, assistant);
          for (const out of result.messages) {
            const text = typeof out === 'string' ? out : out.text;
            if (text.trim()) await say(text, typeof out === 'string' ? null : out.meta);
          }
          if (result.contactPatch && Object.keys(result.contactPatch).length) await em.update(Contact, contact.id, result.contactPatch);
          if (result.identified) {
            await note(`👤 Cliente identificado pelo documento: ${result.identified.name}${result.identified.created ? ' (novo cadastro)' : ''}`, { event: 'customer', customerId: result.identified.id, by: 'document' });
          }
          await em.update(Conversation, conv.id, { botState: result.state });
          decision = result;
          // O assistente passou para um humano: vai à fila do setor que a IA identificou. Se não ficou claro, ou se a IA falhou,
          // vai à do setor padrão do canal (ou ao primeiro setor). Nunca cai no menu: o cliente sempre acaba com um atendente.
          if (assistant && result.outcome === 'transfer') decision = { ...result, announce: true };
        } else {
          decision = await this.simpleMenu(em, conv, channel, isNew, input.body, say);
        }

        if (decision.outcome === 'transfer') {
          const depts = await em.find(Department, { where: { tenantId: channel.tenantId }, order: { position: 'ASC', name: 'ASC' } });
          const dept = depts.find((d) => d.id === decision!.departmentId)
            ?? depts.find((d) => d.id === channel.settings?.defaultDepartmentId) ?? depts[0];
          if (dept) {
            await em.update(Conversation, conv.id, { status: 'queued', departmentId: dept.id, queuedAt: new Date(), botState: null });
            Object.assign(conv, { status: 'queued', departmentId: dept.id });
            routeDept = dept.id;
            if (decision.announce) await say(`Certo! Encaminhamos você para o setor ${dept.name}. Aguarde, logo um atendente irá responder.`);
            // Alta demanda: fila grande no setor → avisa o cliente na hora, com a quantidade de pessoas na frente.
            const demand = queueOf((await em.findOneBy(Tenant, { id: channel.tenantId }))?.settings).highDemand;
            if (demand.enabled && channel.type !== 'voice') {
              const ahead = (await em.countBy(Conversation, { tenantId: channel.tenantId, departmentId: dept.id, status: 'queued' })) - 1;
              if (ahead >= demand.queueAbove) await say(demand.message.replace(/\{\{fila\}\}/g, String(ahead)), { event: 'high_demand', ahead });
            }
            // No menu simples, avisa automaticamente quando está fora do expediente.
            if (!channel.settings?.flowId) {
              const tenant = await em.findOneBy(Tenant, { id: channel.tenantId });
              const hours = tenant?.settings?.businessHours;
              if (!isOpen(hours) && hours?.offHoursMessage) await say(hours.offHoursMessage);
            }
          } else {
            await say('No momento não há setores de atendimento configurados. Tente novamente mais tarde.');
          }
        } else if (decision.outcome === 'close') {
          await em.update(Conversation, conv.id, { status: 'closed', closedAt: new Date(), botState: null });
          conv.status = 'closed';
          closed = true;
        }
      }
      return { conv, inbound };
    });

    if (openedNew) void this.flood.countNew(channel);
    await this.messaging.publish(conv, inbound);
    if (inbound.type === 'audio' && inbound.mediaId) void this.transcription.enqueue(inbound.mediaId, 'audio').catch(() => undefined);
    if (channel.type === 'webchat') {
      const [view] = await this.messaging.present([inbound], true);
      this.realtime.toVisitor(contact.id, 'message', toVisitorMessage(inbound, view!.media));
    }
    for (const p of pending) await this.messaging.publish(p.conv, p.msg);
    await this.messaging.emitConversation(conv.id);
    if (closed) {
      this.realtime.toVisitor(contact.id, 'conversation_closed', { id: conv.id });
      this.ai.analyzeInBackground(conv.id, 'summary');
    }
    if (routeDept) {
      await this.routing.routeDepartment(channel.tenantId, routeDept);
      this.ai.analyzeInBackground(conv.id, 'classify'); // assunto, sentimento e urgência para quem vai atender
    }
    return inbound;
  }

  // ================= Pesquisa de satisfação =================

  /** Ao finalizar um atendimento humano em canal de texto: pergunta a nota. */
  private async csatAsk(em: EntityManager, conv: Conversation): Promise<Message[]> {
    if (!conv.assignedUserId) return [];
    const channel = await em.findOneBy(Channel, { id: conv.channelId });
    if (!channel || channel.type === 'voice') return [];
    const tenant = await em.findOneBy(Tenant, { id: conv.tenantId });
    const cfg = csatOf(tenant?.settings);
    if (!cfg.enabled) return [];
    await em.update(Conversation, conv.id, { csatStep: 'score', csatAskedAt: new Date() });
    return [await this.messaging.save(conv, { senderType: 'bot', body: cfg.question, meta: { csat: 'question' } }, em)];
  }

  /**
   * Mensagem de quem tem pesquisa pendente: guarda a nota (e o comentário) no atendimento finalizado.
   * Devolve null se a mensagem não é resposta à pesquisa (aí segue como atendimento novo).
   */
  private async csatAnswer(
    em: EntityManager, channel: Channel, contact: Contact, input: InboundMessage, pending: { conv: Conversation; msg: Message }[],
  ): Promise<{ conv: Conversation; inbound: Message } | null> {
    const conv = await em.findOne(Conversation, {
      where: { tenantId: channel.tenantId, contactId: contact.id, channelId: channel.id, status: 'closed', csatStep: Not(IsNull()) },
      order: { closedAt: 'DESC' },
    });
    if (!conv) return null;
    const tenant = await em.findOneBy(Tenant, { id: channel.tenantId });
    const cfg = csatOf(tenant?.settings);
    if (!conv.csatAskedAt || Date.now() - conv.csatAskedAt.getTime() > cfg.validHours * 3600_000) {
      await em.update(Conversation, conv.id, { csatStep: null });
      return null;
    }
    let reply: string;
    if (conv.csatStep === 'score') {
      const parsed = parseScore(input.body);
      if (!parsed) {
        // Não é nota: o cliente quer falar de outra coisa. Encerra a pesquisa e abre atendimento novo.
        await em.update(Conversation, conv.id, { csatStep: null });
        return null;
      }
      const wantsComment = cfg.askComment && parsed.score <= 3 && !parsed.comment;
      await em.update(Conversation, conv.id, {
        csatScore: parsed.score, csatComment: parsed.comment || null, csatAnsweredAt: new Date(), csatStep: wantsComment ? 'comment' : null,
      });
      reply = wantsComment ? cfg.commentQuestion : cfg.thanks;
    } else {
      await em.update(Conversation, conv.id, { csatComment: input.body.trim().slice(0, 1000), csatStep: null });
      reply = cfg.thanks;
    }
    const inbound = await this.messaging.save(conv, {
      senderType: 'contact', body: input.body, senderName: contact.name, externalId: input.externalId ?? null, meta: { csat: 'answer' },
    }, em);
    pending.push({ conv, msg: await this.messaging.save(conv, { senderType: 'bot', body: reply, meta: { csat: 'reply' } }, em) });
    return { conv, inbound };
  }

  /** Menu numerado simples (usado quando o canal não tem fluxo do editor visual). */
  private async simpleMenu(
    em: EntityManager, conv: Conversation, channel: Channel, isNew: boolean, body: string, say: (t: string) => Promise<unknown>,
    opts: { skipGreeting?: boolean } = {},
  ): Promise<{ outcome: 'wait' | 'transfer'; departmentId?: string | null; announce?: boolean }> {
    const depts = await em.find(Department, { where: { tenantId: channel.tenantId }, order: { position: 'ASC', name: 'ASC' } });
    const useMenu = channel.settings?.departmentMenu && depts.length > 1;
    if (isNew && channel.settings?.greeting && !opts.skipGreeting) await say(channel.settings.greeting);
    // Sem menu: vai direto para o setor padrão e confirma ao cliente (o nome do setor é resolvido por quem chama).
    if (!useMenu) return { outcome: 'transfer', departmentId: channel.settings?.defaultDepartmentId ?? null, announce: true };
    if (!isNew) {
      const n = Number.parseInt(body.trim(), 10);
      const chosen = (Number.isInteger(n) ? depts[n - 1] : undefined) ?? depts.find((d) => d.name.toLowerCase() === body.trim().toLowerCase());
      if (chosen) {
        await say(`Certo! Encaminhamos você para o setor ${chosen.name}. Aguarde, logo um atendente irá responder.`);
        return { outcome: 'transfer', departmentId: chosen.id };
      }
    }
    const menu = depts.map((d, i) => `${i + 1} - ${d.name}`).join('\n');
    await say(`${isNew ? '' : 'Opção inválida. '}Digite o número do setor desejado:\n${menu}`);
    return { outcome: 'wait' };
  }

  // ================= Painel (atendentes) =================

  async list(user: AuthUser, q: ListConversationsQuery) {
    const qb = withViewJoins(this.conversations.createQueryBuilder('c')).where('c.tenantId = :tid', { tid: user.tenantId });
    const sup = isSupervisor(user);

    switch (q.view) {
      case 'mine':
        qb.andWhere('c.assignedUserId = :uid AND c.status = :open', { uid: user.id, open: 'open' });
        break;
      case 'queue':
        qb.andWhere('c.status = :queued', { queued: 'queued' });
        if (!sup) qb.andWhere(this.inMyDepartments(user));
        break;
      case 'all':
        if (!sup) throw new ForbiddenException();
        qb.andWhere("c.status IN ('bot','queued','open')");
        break;
      case 'closed':
        qb.andWhere('c.status = :closed', { closed: 'closed' });
        if (!sup) qb.andWhere('c.assignedUserId = :uid', { uid: user.id });
        break;
    }
    if (q.search) {
      const term = `%${q.search.replace(/[%_\\]/g, '\\$&')}%`;
      const digits = q.search.replace(/\D/g, '');
      const byProtocol = /^\d{6,14}$/.test(q.search.trim()) ? Number(digits.slice(-6)) : null;
      qb.andWhere(new Brackets((w) => (byProtocol ? w.where('c.number = :num', { num: byProtocol }).orWhere('ct.phone ILIKE :term', { term }) : w.where('ct.name ILIKE :term', { term })).orWhere('ct.email ILIKE :term').orWhere('ct.phone ILIKE :term').orWhere('cu.name ILIKE :term')));
    }
    if (q.tagId) qb.andWhere('(:tag = ANY(c.tagIds) OR :tag = ANY(cu.tagIds))', { tag: q.tagId });
    if (q.priority !== undefined) qb.andWhere('c.priority >= :prio', { prio: q.priority });
    if (q.channelId) qb.andWhere('c.channelId = :chid', { chid: q.channelId });
    if (q.departmentId) qb.andWhere('c.departmentId = :did', { did: q.departmentId });
    if (q.from) qb.andWhere('c.createdAt >= :from', { from: new Date(q.from) });
    if (q.to) qb.andWhere('c.createdAt <= :to', { to: new Date(q.to) });
    if (q.flag === 'unanswered') qb.andWhere("c.firstResponseAt IS NULL AND c.status IN ('queued','open')");
    if (q.flag === 'stalled') qb.andWhere("c.status = 'open' AND c.lastInboundAt IS NOT NULL AND c.lastInboundAt = c.lastMessageAt AND c.lastInboundAt < now() - coalesce(d.stalledMin, 15) * interval '1 minute'");
    if (q.flag === 'breached') {
      qb.andWhere("c.status <> 'closed'").andWhere(new Brackets((w) => w
        .where("d.slaFirstResponseMin IS NOT NULL AND c.firstResponseAt IS NULL AND c.status <> 'bot' AND c.createdAt + d.slaFirstResponseMin * interval '1 minute' < now()")
        .orWhere("d.slaResolutionMin IS NOT NULL AND c.createdAt + d.slaResolutionMin * interval '1 minute' < now()")));
    }
    if (q.view === 'queue') qb.orderBy('c.priority', 'DESC').addOrderBy('c.queuedAt', 'ASC');
    else qb.orderBy('c.lastMessageAt', 'DESC');
    qb.limit(q.view === 'closed' ? 50 : 200);
    return (await qb.getRawMany()).map(toView);
  }

  async get(user: AuthUser, id: string) {
    const conv = await this.findAccessible(user, id);
    return this.messaging.view(conv.id);
  }

  async listMessages(user: AuthUser, id: string, before?: string) {
    const conv = await this.findAccessible(user, id);
    const where = { conversationId: conv.id, tenantId: user.tenantId, ...(before ? { createdAt: LessThan(new Date(before)) } : {}) };
    const rows = await this.messages.find({ where, order: { createdAt: 'DESC' }, take: 100 });
    return this.messaging.present(rows.reverse());
  }

  /** Histórico de atendimentos anteriores do mesmo contato. */
  async contactHistory(user: AuthUser, id: string) {
    const conv = await this.findAccessible(user, id);
    // Com cliente cadastrado, junta os atendimentos de todos os canais dele (WhatsApp, chat, telefone).
    const contact = await this.contacts.findOneBy({ id: conv.contactId });
    const raws = await withViewJoins(this.conversations.createQueryBuilder('c'))
      .where('c.tenantId = :tid AND c.id <> :id', { tid: user.tenantId, id: conv.id })
      .andWhere(contact?.customerId ? 'ct.customerId = :cust' : 'c.contactId = :cid', { cust: contact?.customerId, cid: conv.contactId })
      .orderBy('c.createdAt', 'DESC').limit(20).getRawMany();
    return raws.map(toView);
  }

  async sendMessage(user: AuthUser, id: string, body: string, internal = false) {
    const conv = await this.findAccessible(user, id);
    if (!internal) await this.assertCanReply(user, conv);
    else if (conv.status === 'closed' && !(await this.isVoice(conv))) throw new BadRequestException('Atendimento já finalizado');
    return this.sendAgentMessage(user, conv, { body, internal });
  }

  /** Envia um arquivo do atendente (imagem, áudio, vídeo ou documento). */
  async sendAttachment(user: AuthUser, id: string, file: { buffer: Buffer; mimetype: string; originalname: string }, caption = '', internal = false) {
    const conv = await this.findAccessible(user, id);
    if (!internal) await this.assertCanReply(user, conv);
    else if (conv.status === 'closed') throw new BadRequestException('Atendimento já finalizado');
    const { media, type } = await this.media.save({
      tenantId: user.tenantId, conversationId: conv.id, buffer: file.buffer, mimeType: file.mimetype, fileName: Buffer.from(file.originalname, 'latin1').toString('utf8'),
    });
    const sent = await this.sendAgentMessage(user, conv, { body: caption.slice(0, 1000), internal, type, mediaId: media.id });
    if (type === 'audio') void this.transcription.enqueue(media.id, 'audio').catch(() => undefined);
    return sent;
  }

  /** Envia um template aprovado do WhatsApp (obrigatório fora da janela de 24h). */
  async sendTemplate(user: AuthUser, id: string, dto: { name: string; language: string; variables: string[] }) {
    const conv = await this.findAccessible(user, id);
    await this.assertCanReply(user, conv, true);
    const channel = await this.channels.findOneByOrFail({ id: conv.channelId });
    if (channel.type !== 'whatsapp') throw new BadRequestException('Templates só existem no WhatsApp');
    const { body, meta } = await this.prepareTemplate(channel.id, dto);
    return this.sendAgentMessage(user, conv, { body, type: 'template', meta });
  }

  /** Inicia uma conversa ativa com um número de WhatsApp (sempre com template, exigência da Meta). */
  async startOutbound(user: AuthUser, dto: { channelId: string; phone: string; name?: string; departmentId?: string; template: { name: string; language: string; variables: string[] } }) {
    const channel = await this.channels.findOneBy({ id: dto.channelId, tenantId: user.tenantId, active: true });
    if (!channel || channel.type !== 'whatsapp') throw new NotFoundException('Canal WhatsApp não encontrado');
    // Com "+", o DDI já veio escrito; sem ele, DDD + número ganha o 55.
    const phone = dto.phone.trim().startsWith('+') ? digitsOnly(dto.phone) : normalizePhone(dto.phone) ?? '';
    if (phone.length < 10 || phone.length > 15) throw new BadRequestException('Telefone inválido. Use DDI + DDD + número, ex.: 5511999998888');

    let departmentId = dto.departmentId ?? null;
    if (departmentId) {
      if (!(await this.departments.existsBy({ id: departmentId, tenantId: user.tenantId }))) throw new NotFoundException('Setor não encontrado');
      if (!isSupervisor(user) && !(await this.routing.memberOf(user.tenantId, user.id, departmentId))) throw new ForbiddenException('Você não pertence a este setor');
    } else {
      departmentId = (await this.routing.departmentsOf(user.tenantId, user.id))[0] ?? null;
    }
    const { body, meta } = await this.prepareTemplate(channel.id, dto.template);

    const conv = await this.ds.transaction(async (em) => {
      let contact = await findWhatsAppContact(em.getRepository(Contact), user.tenantId, phone);
      if (!contact) {
        contact = await em.save(Contact, em.create(Contact, {
          tenantId: user.tenantId, channelType: 'whatsapp', externalId: phone, phone, phoneTyped: !isSupervisor(user), name: dto.name?.trim().slice(0, 120) || phone,
        }));
      }
      await em.query('SELECT pg_advisory_xact_lock(hashtext($1))', [`contact:${contact.id}`]);
      const active = await em.findOne(Conversation, {
        where: [
          { tenantId: user.tenantId, contactId: contact.id, channelId: channel.id, status: 'bot' },
          { tenantId: user.tenantId, contactId: contact.id, channelId: channel.id, status: 'queued' },
          { tenantId: user.tenantId, contactId: contact.id, channelId: channel.id, status: 'open' },
        ],
      });
      if (active) throw new ConflictException({ message: 'Este contato já tem um atendimento em andamento', conversationId: active.id });
      const now = new Date();
      return em.save(Conversation, em.create(Conversation, {
        tenantId: user.tenantId, contactId: contact.id, channelId: channel.id, departmentId, assignedUserId: user.id,
        status: 'open', assignedAt: now, lastMessageAt: now,
      }));
    });
    await this.audit.log({ tenantId: user.tenantId, userId: user.id, action: 'conversation.outbound', entity: 'conversation', entityId: conv.id, meta: { template: dto.template.name } });
    await this.sendAgentMessage(user, conv, { body, type: 'template', meta });
    return this.messaging.view(conv.id);
  }

  private async prepareTemplate(channelId: string, dto: { name: string; language: string; variables: string[] }) {
    const templates = await this.whatsapp.listTemplates(channelId);
    const t = templates.find((x) => x.name === dto.name && x.language === dto.language);
    if (!t) throw new BadRequestException('Template não encontrado ou não aprovado pela Meta');
    const needed = templateVariableCount(t);
    const variables = (dto.variables ?? []).slice(0, needed).map((v) => String(v).trim());
    if (variables.length < needed || variables.some((v) => !v)) throw new BadRequestException(`Este template precisa de ${needed} variável(is) preenchida(s)`);
    return { body: renderTemplate(t, variables), meta: { name: t.name, language: t.language, variables } };
  }

  private async sendAgentMessage(user: AuthUser, conv: Conversation, data: { body: string; internal?: boolean; type?: Message['type']; mediaId?: string; meta?: Record<string, any> }) {
    const msg = await this.messaging.save(conv, { senderType: 'agent', senderUserId: user.id, senderName: user.name, ...data });
    if (!data.internal && !conv.firstResponseAt) await this.conversations.update(conv.id, { firstResponseAt: msg.createdAt });
    await this.messaging.publish(conv, msg);
    if (!data.internal) await this.messaging.emitConversation(conv.id);
    const [view] = await this.messaging.present([(await this.messages.findOneBy({ id: msg.id }))!]);
    return view;
  }

  /**
   * Mensagem enviada por uma integração (API pública): não precisa assumir o atendimento e não conta como
   * primeira resposta humana. Valem as regras do canal (telefone, janela de 24h do WhatsApp).
   */
  async sendFromIntegration(user: AuthUser, id: string, body: string, internal = false) {
    const conv = await this.findAccessible(user, id);
    if (conv.status === 'closed' && (!internal || !(await this.isVoice(conv)))) throw new BadRequestException('Atendimento já finalizado');
    if (!internal) await this.assertChannelOpen(conv);
    const msg = await this.messaging.save(conv, {
      senderType: 'agent', senderUserId: null, senderName: user.apiKey?.name ?? user.name, body, internal, meta: { api: true },
    });
    await this.messaging.publish(conv, msg);
    if (!internal) await this.messaging.emitConversation(conv.id);
    const [view] = await this.messaging.present([(await this.messages.findOneBy({ id: msg.id }))!]);
    return view;
  }

  /** Só o responsável responde ao cliente; no WhatsApp, texto livre só até 24h após a última mensagem do cliente. */
  private async assertCanReply(user: AuthUser, conv: Conversation, isTemplate = false) {
    if (conv.status === 'closed') throw new BadRequestException('Atendimento já finalizado');
    if (conv.assignedUserId !== user.id) throw new ForbiddenException('Assuma o atendimento antes de responder ao cliente');
    if (isTemplate) return;
    await this.assertChannelOpen(conv);
  }

  private async assertChannelOpen(conv: Conversation) {
    const channel = await this.channels.findOneBy({ id: conv.channelId });
    if (channel?.type === 'voice') throw new BadRequestException('Atendimento por telefone: fale pelo telefone do painel. Aqui você pode registrar notas internas.');
    if (channel?.type === 'whatsapp' && (!conv.lastInboundAt || Date.now() - conv.lastInboundAt.getTime() > WHATSAPP_WINDOW_MS)) {
      throw new BadRequestException('A janela de 24h do WhatsApp está fechada. Envie um template aprovado para retomar a conversa.');
    }
    if ((channel?.type === 'messenger' || channel?.type === 'instagram') && (!conv.lastInboundAt || Date.now() - conv.lastInboundAt.getTime() > META_HUMAN_AGENT_WINDOW_MS)) {
      throw new BadRequestException(`A Meta só permite responder até 7 dias depois da última mensagem do cliente no ${channel.type === 'instagram' ? 'Instagram' : 'Messenger'}.`);
    }
  }

  /** Atendente puxa uma conversa da fila (ou supervisor assume uma conversa). */
  async accept(user: AuthUser, id: string) {
    const conv = await this.findAccessible(user, id);
    if (await this.isVoice(conv)) throw new BadRequestException('Chamadas são distribuídas pela fila do telefone');
    if (conv.status === 'closed') throw new BadRequestException('Atendimento já finalizado');
    if (conv.status === 'open' && conv.assignedUserId === user.id) return this.messaging.view(conv.id);
    if (conv.status === 'open' && !isSupervisor(user)) throw new ForbiddenException('Conversa já está com outro atendente');

    const previous = conv.assignedUserId;
    const msgs = await this.ds.transaction(async (em) => {
      // Limite de simultâneos para quem puxa da fila à mão (configurável: por atendente e folga geral). Trava o usuário para duas puxadas não passarem juntas.
      if (conv.status === 'queued') await this.checkPullLimit(em, user);
      const locked = await this.lockConversation(em, user.tenantId, id);
      if (locked.status !== conv.status || locked.assignedUserId !== conv.assignedUserId) {
        throw new BadRequestException('A conversa mudou de estado. Atualize a tela.');
      }
      await em.update(Conversation, id, { status: 'open', assignedUserId: user.id, assignedAt: new Date() });
      Object.assign(conv, { status: 'open', assignedUserId: user.id });
      const out = [await this.messaging.save(conv, { senderType: 'system', internal: true, body: `${user.name} assumiu o atendimento` }, em)];
      if (!previous) out.push(await this.messaging.save(conv, { senderType: 'bot', body: `Você está sendo atendido(a) por ${user.name}.` }, em));
      return out;
    });
    for (const m of msgs) await this.messaging.publish(conv, m, previous ? [previous] : []);
    await this.messaging.emitConversation(id, previous ? [previous] : []);
    await this.audit.log({ tenantId: user.tenantId, userId: user.id, action: 'conversation.accept', entity: 'conversation', entityId: id });
    await this.event(conv, user, 'accepted', previous ? { from: previous } : null);
    if (previous) await this.freeSlot(user.tenantId, previous);
    return this.messaging.view(id);
  }

  private async checkPullLimit(em: EntityManager, user: AuthUser) {
    const tenant = await em.findOneByOrFail(Tenant, { id: user.tenantId });
    const q = queueOf(tenant.settings);
    if (q.pullMode === 'off' || (q.supervisorsExempt && isSupervisor(user))) return;
    await em.query('SELECT pg_advisory_xact_lock(hashtext($1))', [`pull:${user.id}`]);
    const me = await em.findOneByOrFail(User, { id: user.id });
    const limit = me.maxConcurrent + q.pullExtra;
    const open = await em.countBy(Conversation, { tenantId: user.tenantId, assignedUserId: user.id, status: 'open' });
    if (open >= limit) throw new BadRequestException(`Você já está com ${open} atendimento(s) abertos (limite: ${limit}). Finalize ou transfira algum antes de puxar outro.`);
  }

  async transfer(user: AuthUser, id: string, dto: TransferDto) {
    if (!dto.departmentId && !dto.userId) throw new BadRequestException('Informe o setor ou o atendente de destino');
    const conv = await this.findAccessible(user, id);
    if (await this.isVoice(conv) && conv.status !== 'closed') throw new BadRequestException('Para transferir a chamada, use o botão Transferir do telefone');
    if (conv.status === 'closed') throw new BadRequestException('Atendimento já finalizado');
    if (conv.assignedUserId !== user.id && !isSupervisor(user)) throw new ForbiddenException('Apenas o responsável ou um supervisor pode transferir');

    let dept: Department | null = null;
    if (dto.departmentId) {
      dept = await this.departments.findOneBy({ id: dto.departmentId, tenantId: user.tenantId });
      if (!dept) throw new NotFoundException('Setor não encontrado');
    }
    let target: User | null = null;
    if (dto.userId) {
      target = await this.users.findOneBy({ id: dto.userId, tenantId: user.tenantId, active: true });
      if (!target) throw new NotFoundException('Atendente não encontrado');
      const targetDept = dept?.id ?? conv.departmentId;
      if (targetDept && !(await this.routing.memberOf(user.tenantId, target.id, targetDept))) {
        throw new BadRequestException('O atendente não pertence ao setor de destino');
      }
    }

    const previous = conv.assignedUserId;
    const now = new Date();
    const deptName = dept?.name;
    const msgs = await this.ds.transaction(async (em) => {
      await this.lockConversation(em, user.tenantId, id);
      const patch: Partial<Conversation> = target
        ? { status: 'open', assignedUserId: target.id, assignedAt: now, departmentId: dept?.id ?? conv.departmentId }
        : { status: 'queued', assignedUserId: null, assignedAt: null, queuedAt: now, departmentId: dept!.id };
      await em.update(Conversation, id, patch);
      Object.assign(conv, patch);

      const dest = target ? `${target.name}${deptName ? ` (${deptName})` : ''}` : `setor ${deptName}`;
      const note = dto.note ? `\nObservação: ${dto.note}` : '';
      return [
        await this.messaging.save(conv, { senderType: 'system', internal: true, body: `${user.name} transferiu o atendimento para ${dest}${note}` }, em),
        await this.messaging.save(conv, {
          senderType: 'bot',
          body: target ? `Você foi transferido(a) para ${target.name}.` : `Você foi transferido(a) para o setor ${deptName}. Aguarde um momento.`,
        }, em),
      ];
    });

    const extra = previous ? [previous] : [];
    for (const m of msgs) await this.messaging.publish(conv, m, extra);
    await this.messaging.emitConversation(id, extra);
    await this.audit.log({
      tenantId: user.tenantId, userId: user.id, action: 'conversation.transfer', entity: 'conversation', entityId: id,
      meta: { from: previous, toUser: target?.id, toDepartment: dept?.id },
    });
    await this.event(conv, user, 'transferred', { from: previous, toUser: target?.id ?? null, toUserName: target?.name ?? null, toDepartment: dept?.id ?? null, toDepartmentName: deptName ?? null, note: dto.note ?? null });
    if (!target && dept) await this.routing.routeDepartment(user.tenantId, dept.id);
    if (previous && previous !== target?.id) await this.freeSlot(user.tenantId, previous);
    return this.messaging.view(id);
  }

  async close(user: AuthUser, id: string) {
    const conv = await this.findAccessible(user, id);
    if (conv.status === 'closed') return this.messaging.view(id);
    if (conv.assignedUserId !== user.id && !isSupervisor(user)) throw new ForbiddenException('Apenas o responsável ou um supervisor pode finalizar');

    const msgs = await this.ds.transaction(async (em) => {
      await this.lockConversation(em, user.tenantId, id);
      await em.update(Conversation, id, { status: 'closed', closedAt: new Date() });
      conv.status = 'closed';
      return [
        await this.messaging.save(conv, { senderType: 'system', internal: true, body: `Atendimento finalizado por ${user.name}` }, em),
        await this.messaging.save(conv, { senderType: 'bot', body: 'Atendimento finalizado. Obrigado pelo contato! Se precisar, é só enviar uma nova mensagem.' }, em),
        ...(await this.csatAsk(em, conv)),
      ];
    });
    for (const m of msgs) await this.messaging.publish(conv, m);
    await this.messaging.emitConversation(id);
    if (conv.channelId) this.realtime.toVisitor(conv.contactId, 'conversation_closed', { id });
    await this.audit.log({ tenantId: user.tenantId, userId: user.id, action: 'conversation.close', entity: 'conversation', entityId: id });
    await this.event(conv, user, 'closed', null);
    this.ai.analyzeInBackground(id, 'summary');
    if (conv.assignedUserId) await this.freeSlot(user.tenantId, conv.assignedUserId);
    return this.messaging.view(id);
  }

  /** Altera a prioridade (0 normal, 1 alta, 2 urgente). Na fila, urgentes passam na frente. */
  async setPriority(user: AuthUser, id: string, priority: number) {
    const conv = await this.findAccessible(user, id);
    if (conv.status === 'closed') throw new BadRequestException('Atendimento já finalizado');
    if (conv.priority === priority) return this.messaging.view(id);
    const from = conv.priority;
    await this.conversations.update({ id, tenantId: user.tenantId }, { priority });
    conv.priority = priority;
    const m = await this.messaging.save(conv, { senderType: 'system', internal: true, body: `${user.name} mudou a prioridade para ${PRIORITY_LABEL[priority]}` });
    await this.messaging.publish(conv, m);
    await this.messaging.emitConversation(id);
    await this.event(conv, user, 'priority', { from, to: priority });
    await this.audit.log({ tenantId: user.tenantId, userId: user.id, action: 'conversation.priority', entity: 'conversation', entityId: id, meta: { from, to: priority } });
    if (conv.status === 'queued' && conv.departmentId) await this.routing.routeDepartment(user.tenantId, conv.departmentId);
    return this.messaging.view(id);
  }

  /** Reabre um atendimento finalizado, mantendo o protocolo. Volta para quem atendeu (se ainda ativo) ou para a fila do setor. */
  async reopen(user: AuthUser, id: string) {
    const conv = await this.findAccessible(user, id);
    if (conv.status !== 'closed') throw new BadRequestException('Só atendimentos finalizados podem ser reabertos');
    if (await this.isVoice(conv)) throw new BadRequestException('Chamadas não podem ser reabertas');
    if (conv.purgedAt) throw new BadRequestException('Este atendimento foi anonimizado e não pode ser reaberto');
    const busy = await this.conversations.findOne({ where: { tenantId: user.tenantId, contactId: conv.contactId, channelId: conv.channelId, status: Not('closed') as any } });
    if (busy) throw new ConflictException('O cliente já tem outro atendimento em andamento neste canal');
    const prev = conv.assignedUserId ? await this.users.findOneBy({ id: conv.assignedUserId, tenantId: user.tenantId, active: true }) : null;
    const now = new Date();
    const patch: Partial<Conversation> = prev
      ? { status: 'open', closedAt: null, assignedAt: now, reopenCount: conv.reopenCount + 1, stalledAlertedAt: null, slaAlertedAt: null }
      : { status: 'queued', closedAt: null, assignedUserId: null, assignedAt: null, queuedAt: now, reopenCount: conv.reopenCount + 1, stalledAlertedAt: null, slaAlertedAt: null };
    const msg = await this.ds.transaction(async (em) => {
      await this.lockConversation(em, user.tenantId, id);
      await em.update(Conversation, id, patch);
      Object.assign(conv, patch);
      return this.messaging.save(conv, { senderType: 'system', internal: true, body: `${user.name} reabriu o atendimento` }, em);
    });
    await this.messaging.publish(conv, msg);
    await this.messaging.emitConversation(id);
    await this.event(conv, user, 'reopened', { to: prev?.id ?? null });
    await this.audit.log({ tenantId: user.tenantId, userId: user.id, action: 'conversation.reopen', entity: 'conversation', entityId: id });
    if (!prev && conv.departmentId) await this.routing.routeDepartment(user.tenantId, conv.departmentId);
    return this.messaging.view(id);
  }

  /** Histórico de movimentações do atendimento. */
  async listEvents(user: AuthUser, id: string) {
    const conv = await this.findAccessible(user, id);
    return this.events.find({ where: { conversationId: conv.id, tenantId: user.tenantId }, order: { createdAt: 'ASC' }, take: 500 });
  }

  /** Registra uma movimentação (nunca derruba a ação principal). */
  async event(conv: Conversation, user: AuthUser | null, type: ConversationEventType, detail: Record<string, unknown> | null) {
    try {
      await this.events.save(this.events.create({ tenantId: conv.tenantId, conversationId: conv.id, type, userId: user?.id ?? null, userName: user?.name ?? null, detail }));
      announceConversationEvent({ type, tenantId: conv.tenantId, conversationId: conv.id, detail });
    } catch (err) {
      this.logger.warn(`Histórico do atendimento ${conv.id}: ${(err as Error).message}`);
    }
  }

  async updateContact(user: AuthUser, conversationId: string, dto: UpdateContactDto) {
    const conv = await this.findAccessible(user, conversationId);
    const patch = Object.fromEntries(Object.entries(dto).filter(([, v]) => v !== undefined));
    if (Object.keys(patch).length) {
      const before = await this.contacts.findOneByOrFail({ id: conv.contactId, tenantId: user.tenantId });
      const phoneChanged = typeof patch.phone === 'string' && patch.phone !== (before.phone ?? '');
      if (phoneChanged) Object.assign(patch, { phoneTyped: !!patch.phone && !isSupervisor(user) });
      await this.contacts.update({ id: conv.contactId, tenantId: user.tenantId }, patch);
      await this.audit.log({
        tenantId: user.tenantId, userId: user.id, action: 'contact.update', entity: 'contact', entityId: conv.contactId,
        meta: { fields: Object.keys(dto).filter((k) => (dto as Record<string, unknown>)[k] !== undefined), ...(phoneChanged ? { phoneFrom: before.phone, phoneTo: patch.phone } : {}) },
      });
    }
    await this.messaging.emitConversation(conv.id);
    return this.messaging.view(conv.id);
  }

  // ================= Auxiliares =================

  private async isVoice(conv: Conversation) {
    return (await this.channels.findOneBy({ id: conv.channelId }))?.type === 'voice';
  }

  /** Busca a conversa garantindo que o usuário pode vê-la (isolamento por empresa e por setor). */
  async findAccessible(user: AuthUser, id: string): Promise<Conversation> {
    const conv = await this.conversations.findOneBy({ id, tenantId: user.tenantId });
    if (!conv) throw new NotFoundException('Conversa não encontrada');
    if (isSupervisor(user) || conv.assignedUserId === user.id) return conv;
    const inQueue = conv.status === 'queued' || conv.status === 'bot';
    if (inQueue && conv.departmentId && (await this.routing.memberOf(user.tenantId, user.id, conv.departmentId))) return conv;
    throw new NotFoundException('Conversa não encontrada');
  }

  private async lockConversation(em: EntityManager, tenantId: string, id: string) {
    const c = await em.createQueryBuilder(Conversation, 'c').where('c.id = :id AND c.tenantId = :tenantId', { id, tenantId })
      .setLock('pessimistic_write').getOne();
    if (!c) throw new NotFoundException('Conversa não encontrada');
    return c;
  }

  private inMyDepartments(user: AuthUser) {
    return new Brackets((w) =>
      w.where('c.departmentId IN (SELECT dm."departmentId" FROM department_members dm WHERE dm."userId" = :me)', { me: user.id }),
    );
  }

  /** Atendente liberou uma vaga: tenta puxar o próximo da fila nos setores dele. */
  private async freeSlot(tenantId: string, userId: string) {
    await this.routing.routeForUser(tenantId, userId);
  }
}
