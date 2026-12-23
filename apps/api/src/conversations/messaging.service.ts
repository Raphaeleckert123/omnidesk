import { Injectable, Logger } from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { EntityManager, Repository } from 'typeorm';
import { Conversation, Message } from '../entities/index.js';
import type { MessageType, SenderType } from '../entities/message.entity.js';
import { MediaService, type MediaView } from '../media/media.service.js';
import { RealtimeService, rooms } from '../realtime/realtime.service.js';
import { WebhooksService } from '../integrations/webhooks.service.js';
import { RedisService } from '../common/redis.service.js';
import { ChannelDispatcher } from './channel-dispatcher.service.js';
import { toView, withViewJoins, type ConversationView } from './conversation-view.js';

export interface NewMessage {
  senderType: SenderType;
  body: string;
  type?: MessageType;
  mediaId?: string | null;
  meta?: Record<string, any> | null;
  senderUserId?: string | null;
  senderName?: string | null;
  internal?: boolean;
  externalId?: string | null;
}

export type MessageView = Message & { media: MediaView | null };

const PREVIEW: Record<MessageType, string> = {
  text: '', image: '📷 Imagem', audio: '🎤 Áudio', video: '🎬 Vídeo', document: '📄 Documento', template: '', call: '',
};

/** Grava mensagens, atualiza a conversa e notifica painel e cliente. */
@Injectable()
export class MessagingService {
  private readonly logger = new Logger('Mensagens');
  constructor(
    private readonly realtime: RealtimeService,
    private readonly dispatcher: ChannelDispatcher,
    private readonly mediaService: MediaService,
    private readonly webhooks: WebhooksService,
    private readonly redis: RedisService,
    @InjectRepository(Conversation) private readonly conversations: Repository<Conversation>,
    @InjectRepository(Message) private readonly messages: Repository<Message>,
  ) {}

  /** Grava a mensagem (dentro da transação, se houver). Chame `publish` depois do commit. */
  async save(conv: Conversation, data: NewMessage, em?: EntityManager): Promise<Message> {
    const manager = em ?? this.messages.manager;
    const type = data.type ?? 'text';
    const msg = await manager.save(Message, manager.create(Message, {
      tenantId: conv.tenantId,
      conversationId: conv.id,
      senderType: data.senderType,
      senderUserId: data.senderUserId ?? null,
      senderName: data.senderName ?? null,
      type,
      body: data.body,
      mediaId: data.mediaId ?? null,
      meta: data.meta ?? null,
      internal: data.internal ?? false,
      externalId: data.externalId ?? null,
      deliveryStatus: data.senderType === 'contact' ? 'delivered' : 'pending',
    }));
    if (!msg.internal) {
      const text = data.body.replace(/\s+/g, ' ').trim();
      const preview = (PREVIEW[type] ? `${PREVIEW[type]}${text ? `: ${text}` : ''}` : text).slice(0, 300);
      const patch: Partial<Conversation> = { lastMessageAt: msg.createdAt, lastMessagePreview: preview };
      if (data.senderType === 'contact') patch.lastInboundAt = msg.createdAt;
      await manager.update(Conversation, conv.id, patch);
      Object.assign(conv, patch);
    }
    return msg;
  }

  /** Acrescenta os dados do anexo (com link temporário) às mensagens. */
  async present(list: Message[], absolute = false): Promise<MessageView[]> {
    const media = await this.mediaService.describe(list.map((m) => m.mediaId), absolute);
    return list.map((m) => ({ ...m, media: m.mediaId ? media.get(m.mediaId) ?? null : null }));
  }

  /** Notifica o painel e entrega a mensagem no canal do cliente (exceto mensagens do próprio cliente). */
  async publish(conv: Conversation, msg: Message, extraUserIds: string[] = []) {
    if (msg.senderType !== 'contact') await this.dispatcher.deliver(conv, msg);
    const fresh = (await this.messages.findOneBy({ id: msg.id })) ?? msg;
    const [view] = await this.present([fresh]);
    this.realtime.toAgents(this.roomsFor(conv, extraUserIds), 'message', { conversationId: conv.id, message: view });
    // Webhooks de saída (link do anexo completo, para o sistema externo baixar).
    void this.webhooks.onMessage(conv.tenantId, fresh, async () => (await this.present([fresh], true))[0])
      .catch((err) => this.logger.error(`Webhook de mensagem: ${(err as Error).message}`));
  }

  /** Mensagem já enviada mudou (ex.: transcrição do áudio pronta): atualiza no painel. */
  async emitMessageUpdate(conv: Conversation, msg: Message) {
    const [view] = await this.present([msg]);
    this.realtime.toAgents(this.roomsFor(conv, []), 'message_update', { conversationId: conv.id, message: view });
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
    if (view) void this.webhooks.onConversation(view, conv.tenantId).catch((err) => this.logger.error(`Webhook de atendimento: ${(err as Error).message}`));
    this.realtime.toAgents(privateRooms, 'conversation', view);
    // Colegas do setor só precisam saber que a conversa saiu da fila, sem ver o conteúdo.
    const left = await this.leftQueue(conv);
    if (left) this.realtime.agents?.to(rooms.dept(left)).except(privateRooms).emit('conversation', { id: conv.id, status: conv.status, removed: true });
  }

  /**
   * Setor cuja fila a conversa acabou de deixar, ou null. O setor em que ela apareceu fica anotado no Redis: o aviso sai
   * uma vez, na saída, e não a cada mensagem (num setor de centenas de pessoas, seriam centenas de avisos por mensagem).
   */
  private async leftQueue(conv: Conversation): Promise<string | null> {
    const key = `rt:fila:${conv.id}`, now = this.inQueue(conv) ? conv.departmentId : null;
    try {
      const before = now ? await this.redis.client.set(key, now, 'EX', 30 * 86_400, 'GET') : await this.redis.client.getdel(key);
      return before && before !== now ? before : null;
    } catch { return now ? null : conv.departmentId; }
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
