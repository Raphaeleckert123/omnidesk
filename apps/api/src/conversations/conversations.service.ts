import { BadRequestException, ForbiddenException, Injectable, NotFoundException } from '@nestjs/common';
import { InjectDataSource, InjectRepository } from '@nestjs/typeorm';
import { Brackets, DataSource, EntityManager, LessThan, Repository } from 'typeorm';
import { AuditService } from '../audit/audit.service.js';
import { isSupervisor, type AuthUser } from '../common/types.js';
import { Channel, Contact, Conversation, Department, Message, User } from '../entities/index.js';
import { toVisitorMessage } from './channel-dispatcher.service.js';
import { toView, withViewJoins } from './conversation-view.js';
import type { ListConversationsQuery, TransferDto, UpdateContactDto } from './conversations.dto.js';
import { MessagingService } from './messaging.service.js';
import { RoutingService } from './routing.service.js';
import { RealtimeService } from '../realtime/realtime.service.js';

export interface InboundMessage {
  channel: Channel;
  contact: Contact;
  body: string;
  externalId?: string | null;
}

@Injectable()
export class ConversationsService {
  constructor(
    @InjectDataSource() private readonly ds: DataSource,
    private readonly messaging: MessagingService,
    private readonly routing: RoutingService,
    private readonly realtime: RealtimeService,
    private readonly audit: AuditService,
    @InjectRepository(Conversation) private readonly conversations: Repository<Conversation>,
    @InjectRepository(Message) private readonly messages: Repository<Message>,
    @InjectRepository(Department) private readonly departments: Repository<Department>,
    @InjectRepository(Contact) private readonly contacts: Repository<Contact>,
    @InjectRepository(User) private readonly users: Repository<User>,
  ) {}

  // ================= Entrada (cliente → empresa) =================

  /** Processa uma mensagem recebida de qualquer canal. */
  async handleInbound(input: InboundMessage): Promise<Message> {
    const { channel, contact } = input;
    const pending: { conv: Conversation; msg: Message }[] = [];
    let routeDept: string | null = null;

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
      const isNew = !conv;
      if (!conv) {
        conv = await em.save(Conversation, em.create(Conversation, {
          tenantId: channel.tenantId, contactId: contact.id, channelId: channel.id, status: 'bot', lastMessageAt: new Date(),
        }));
      }

      const inbound = await this.messaging.save(conv, {
        senderType: 'contact', body: input.body, senderName: contact.name, externalId: input.externalId ?? null,
      }, em);

      const say = async (body: string) => pending.push({ conv: conv!, msg: await this.messaging.save(conv!, { senderType: 'bot', body }, em) });

      if (conv.status === 'bot') {
        const depts = await em.find(Department, { where: { tenantId: channel.tenantId }, order: { position: 'ASC', name: 'ASC' } });
        const useMenu = channel.settings?.departmentMenu && depts.length > 1;

        if (isNew && channel.settings?.greeting) await say(channel.settings.greeting);

        let chosen: Department | undefined;
        if (!useMenu) {
          chosen = depts.find((d) => d.id === channel.settings?.defaultDepartmentId) ?? depts[0];
        } else if (!isNew) {
          const n = Number.parseInt(input.body.trim(), 10);
          chosen = Number.isInteger(n) ? depts[n - 1] : undefined;
          if (!chosen) {
            const byName = input.body.trim().toLowerCase();
            chosen = depts.find((d) => d.name.toLowerCase() === byName);
          }
        }

        if (chosen) {
          await em.update(Conversation, conv.id, { status: 'queued', departmentId: chosen.id, queuedAt: new Date() });
          Object.assign(conv, { status: 'queued', departmentId: chosen.id });
          await say(`Certo! Encaminhamos você para o setor ${chosen.name}. Aguarde, logo um atendente irá responder.`);
          routeDept = chosen.id;
        } else if (useMenu) {
          const menu = depts.map((d, i) => `${i + 1} - ${d.name}`).join('\n');
          await say(`${isNew ? '' : 'Opção inválida. '}Digite o número do setor desejado:\n${menu}`);
        } else {
          await say('No momento não há setores de atendimento configurados. Tente novamente mais tarde.');
        }
      }
      return { conv, inbound };
    });

    await this.messaging.publish(conv, inbound);
    if (channel.type === 'webchat') this.realtime.toVisitor(contact.id, 'message', toVisitorMessage(inbound));
    for (const p of pending) await this.messaging.publish(p.conv, p.msg);
    await this.messaging.emitConversation(conv.id);
    if (routeDept) await this.routing.routeDepartment(channel.tenantId, routeDept);
    return inbound;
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
      qb.andWhere(new Brackets((w) => w.where('ct.name ILIKE :term', { term }).orWhere('ct.email ILIKE :term').orWhere('ct.phone ILIKE :term')));
    }
    qb.orderBy(q.view === 'queue' ? 'c.queuedAt' : 'c.lastMessageAt', q.view === 'queue' ? 'ASC' : 'DESC').limit(q.view === 'closed' ? 50 : 200);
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
    return rows.reverse();
  }

  /** Histórico de atendimentos anteriores do mesmo contato. */
  async contactHistory(user: AuthUser, id: string) {
    const conv = await this.findAccessible(user, id);
    const raws = await withViewJoins(this.conversations.createQueryBuilder('c'))
      .where('c.tenantId = :tid AND c.contactId = :cid AND c.id <> :id', { tid: user.tenantId, cid: conv.contactId, id: conv.id })
      .orderBy('c.createdAt', 'DESC').limit(20).getRawMany();
    return raws.map(toView);
  }

  async sendMessage(user: AuthUser, id: string, body: string, internal = false) {
    const conv = await this.findAccessible(user, id);
    if (conv.status === 'closed') throw new BadRequestException('Atendimento já finalizado');
    if (!internal && conv.assignedUserId !== user.id) {
      throw new ForbiddenException('Assuma o atendimento antes de responder ao cliente');
    }
    const msg = await this.messaging.save(conv, { senderType: 'agent', senderUserId: user.id, senderName: user.name, body, internal });
    if (!internal && !conv.firstResponseAt) await this.conversations.update(conv.id, { firstResponseAt: msg.createdAt });
    await this.messaging.publish(conv, msg);
    if (!internal) await this.messaging.emitConversation(conv.id);
    return msg;
  }

  /** Atendente puxa uma conversa da fila (ou supervisor assume uma conversa). */
  async accept(user: AuthUser, id: string) {
    const conv = await this.findAccessible(user, id);
    if (conv.status === 'closed') throw new BadRequestException('Atendimento já finalizado');
    if (conv.status === 'open' && conv.assignedUserId === user.id) return this.messaging.view(conv.id);
    if (conv.status === 'open' && !isSupervisor(user)) throw new ForbiddenException('Conversa já está com outro atendente');

    const previous = conv.assignedUserId;
    const msgs = await this.ds.transaction(async (em) => {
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
    if (previous) await this.freeSlot(user.tenantId, previous);
    return this.messaging.view(id);
  }

  async transfer(user: AuthUser, id: string, dto: TransferDto) {
    if (!dto.departmentId && !dto.userId) throw new BadRequestException('Informe o setor ou o atendente de destino');
    const conv = await this.findAccessible(user, id);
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
      ];
    });
    for (const m of msgs) await this.messaging.publish(conv, m);
    await this.messaging.emitConversation(id);
    if (conv.channelId) this.realtime.toVisitor(conv.contactId, 'conversation_closed', { id });
    await this.audit.log({ tenantId: user.tenantId, userId: user.id, action: 'conversation.close', entity: 'conversation', entityId: id });
    if (conv.assignedUserId) await this.freeSlot(user.tenantId, conv.assignedUserId);
    return this.messaging.view(id);
  }

  async updateContact(user: AuthUser, conversationId: string, dto: UpdateContactDto) {
    const conv = await this.findAccessible(user, conversationId);
    const patch = Object.fromEntries(Object.entries(dto).filter(([, v]) => v !== undefined));
    if (Object.keys(patch).length) await this.contacts.update({ id: conv.contactId, tenantId: user.tenantId }, patch);
    await this.messaging.emitConversation(conv.id);
    return this.messaging.view(conv.id);
  }

  // ================= Auxiliares =================

  /** Busca a conversa garantindo que o usuário pode vê-la (isolamento por empresa e por setor). */
  private async findAccessible(user: AuthUser, id: string): Promise<Conversation> {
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
