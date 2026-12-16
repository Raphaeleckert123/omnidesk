import { Injectable, Logger } from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { Repository } from 'typeorm';
import { Channel, Contact, Conversation, Media, Message } from '../entities/index.js';
import { MediaService, type MediaView } from '../media/media.service.js';
import { RealtimeService, rooms } from '../realtime/realtime.service.js';
import { WhatsAppClient } from '../whatsapp/whatsapp.client.js';

/** Mensagem no formato que o cliente final vê (sem dados internos). */
export function toVisitorMessage(m: Message, media?: MediaView | null) {
  return {
    id: m.id, type: m.type, body: m.body, senderType: m.senderType,
    senderName: m.senderType === 'agent' ? m.senderName : null, createdAt: m.createdAt,
    media: media ? { url: media.url, fileName: media.fileName, mimeType: media.mimeType, size: media.size } : null,
  };
}

/** Entrega mensagens de saída no canal certo (webchat, WhatsApp, ...). */
@Injectable()
export class ChannelDispatcher {
  private readonly logger = new Logger(ChannelDispatcher.name);

  constructor(
    private readonly realtime: RealtimeService,
    private readonly whatsapp: WhatsAppClient,
    private readonly mediaService: MediaService,
    @InjectRepository(Channel) private readonly channels: Repository<Channel>,
    @InjectRepository(Contact) private readonly contacts: Repository<Contact>,
    @InjectRepository(Message) private readonly messages: Repository<Message>,
    @InjectRepository(Media) private readonly media: Repository<Media>,
  ) {}

  async deliver(conversation: Conversation, message: Message): Promise<void> {
    if (message.internal) return;
    const channel = await this.channels.findOneBy({ id: conversation.channelId });
    if (!channel) return;

    switch (channel.type) {
      case 'webchat': {
        const media = message.mediaId ? (await this.mediaService.describe([message.mediaId], true)).get(message.mediaId) : null;
        this.realtime.toVisitor(conversation.contactId, 'message', toVisitorMessage(message, media));
        await this.messages.update(message.id, { deliveryStatus: 'sent' });
        message.deliveryStatus = 'sent';
        return;
      }
      case 'voice': {
        // Telefone: o registro da chamada fica só no painel; não há mensagem para entregar ao cliente.
        await this.messages.update(message.id, { deliveryStatus: 'sent' });
        message.deliveryStatus = 'sent';
        return;
      }
      case 'whatsapp': {
        const contact = await this.contacts.findOneByOrFail({ id: conversation.contactId });
        try {
          const externalId = await this.sendWhatsApp(channel.id, contact.externalId, message);
          await this.messages.update(message.id, { externalId, deliveryStatus: 'sent' });
          message.deliveryStatus = 'sent';
        } catch (err) {
          this.logger.warn(`Falha ao enviar WhatsApp (mensagem ${message.id}): ${(err as Error).message}`);
          await this.messages.update(message.id, { deliveryStatus: 'failed' });
          message.deliveryStatus = 'failed';
          this.realtime.toAgents([rooms.supervisors(conversation.tenantId), ...(conversation.assignedUserId ? [rooms.user(conversation.assignedUserId)] : [])], 'message_status', {
            conversationId: conversation.id, messageId: message.id, deliveryStatus: 'failed', error: (err as Error).message,
          });
        }
        return;
      }
    }
  }

  private async sendWhatsApp(channelId: string, to: string, m: Message): Promise<string> {
    if (m.type === 'template' && m.meta) {
      const params = (m.meta.variables as string[]).map((text) => ({ type: 'text', text }));
      return this.whatsapp.send(channelId, to, {
        type: 'template',
        template: {
          name: m.meta.name,
          language: { code: m.meta.language },
          ...(params.length ? { components: [{ type: 'body', parameters: params }] } : {}),
        },
      });
    }
    if (m.mediaId && m.type !== 'text') {
      const media = await this.media.findOneByOrFail({ id: m.mediaId });
      const buffer = await this.mediaService.read(media);
      const caption = m.body ? this.withSender(m, m.body) : m.senderType === 'agent' ? `*${m.senderName}*` : undefined;
      return this.whatsapp.sendMedia(channelId, to, m.type as 'image' | 'audio' | 'video' | 'document', { buffer, mimeType: media.mimeType, fileName: media.fileName }, caption);
    }
    return this.whatsapp.sendText(channelId, to, this.withSender(m, m.body));
  }

  private withSender(m: Message, text: string) {
    // Identifica o atendente em negrito, como é comum no WhatsApp.
    return m.senderType === 'agent' && m.senderName ? `*${m.senderName}:*\n${text}` : text;
  }
}
