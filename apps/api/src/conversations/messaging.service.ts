import { Injectable } from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { EntityManager, Repository } from 'typeorm';
import { Conversation, Message } from '../entities/index.js';
import type { SenderType } from '../entities/message.entity.js';
import { RealtimeService, rooms } from '../realtime/realtime.service.js';
import { ChannelDispatcher } from './channel-dispatcher.service.js';
import { toView, withViewJoins, type ConversationView } from './conversation-view.js';

export interface NewMessage {
  senderType: SenderType;
  body: string;
  senderUserId?: string | null;
  senderName?: string | null;
  internal?: boolean;
  externalId?: string | null;
}

/** Grava mensagens, atualiza a conversa e notifica painel e cliente. */
@Injectable()
export class MessagingService {
  constructor(
    private readonly realtime: RealtimeService,
    private readonly dispatcher: ChannelDispatcher,
    @InjectRepository(Conversation) private readonly conversations: Repository<Conversation>,
    @InjectRepository(Message) private readonly messages: Repository<Message>,
  ) {}

  /** Grava a mensagem (dentro da transação, se houver). Chame `publish` depois do commit. */
  async save(conv: Conversation, data: NewMessage, em?: EntityManager): Promise<Message> {
    const manager = em ?? this.messages.manager;
    const msg = await manager.save(Message, manager.create(Message, {
      tenantId: conv.tenantId,
      conversationId: conv.id,
      senderType: data.senderType,
      senderUserId: data.senderUserId ?? null,
      senderName: data.senderName ?? null,
      body: data.body,
      internal: data.internal ?? false,
      externalId: data.externalId ?? null,
      deliveryStatus: data.senderType === 'contact' ? 'delivered' : 'pending',
    }));
    if (!msg.internal) {
      const preview = data.body.replace(/\s+/g, ' ').slice(0, 300);
      await manager.update(Conversation, conv.id, { lastMessageAt: msg.createdAt, lastMessagePreview: preview });
      conv.lastMessageAt = msg.createdAt;
      conv.lastMessagePreview = preview;
    }
    return msg;
  }

  /** Notifica o painel e entrega a mensagem no canal do cliente (exceto mensagens do próprio cliente). */
  async publish(conv: Conversation, msg: Message, extraUserIds: string[] = []) {
    this.realtime.toAgents(this.roomsFor(conv, extraUserIds), 'message', { conversationId: conv.id, message: msg });
    if (msg.senderType !== 'contact') await this.dispatcher.deliver(conv, msg);
  }

  async post(conv: Conversation, data: NewMessage): Promise<Message> {
    const msg = await this.save(conv, data);
    await this.publish(conv, msg);
    return msg;
  }

  async view(conversationId: string): Promise<ConversationView | null> {
    const raw = await withViewJoins(this.conversations.createQueryBuilder('c')).where('c.id = :id', { id: conversationId }).getRawOne();
    return raw ? toView(raw) : null;
  }

  /** Envia o estado atualizado da conversa para quem deve vê-la. */
  async emitConversation(conversationId: string, extraUserIds: string[] = []) {
    const conv = await this.conversations.findOneBy({ id: conversationId });
    if (!conv) return;
    const view = await this.view(conversationId);
    const privateRooms = this.roomsFor(conv, extraUserIds);
    if (this.inQueue(conv)) {
      this.realtime.toAgents(privateRooms, 'conversation', view);
      return;
    }
    // Colegas do setor só precisam saber que a conversa saiu da fila, sem ver o conteúdo.
    this.realtime.toAgents(privateRooms, 'conversation', view);
    if (conv.departmentId && this.realtime.agents) {
      this.realtime.agents.to(rooms.dept(conv.departmentId)).except(privateRooms)
        .emit('conversation', { id: conv.id, status: conv.status, removed: true });
    }
  }

  private inQueue(conv: Conversation) {
    return conv.status === 'queued' || conv.status === 'bot';
  }

  /** Salas que podem ver o conteúdo da conversa: supervisores, o atendente responsável e, enquanto na fila, o setor. */
  private roomsFor(conv: Conversation, extraUserIds: string[]) {
    const list = [rooms.supervisors(conv.tenantId)];
    if (conv.assignedUserId) list.push(rooms.user(conv.assignedUserId));
    if (conv.departmentId && this.inQueue(conv)) list.push(rooms.dept(conv.departmentId));
    for (const id of extraUserIds) list.push(rooms.user(id));
    return list;
  }
}
