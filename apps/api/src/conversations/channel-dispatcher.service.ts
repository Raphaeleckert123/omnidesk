import { randomUUID } from 'node:crypto';
import { Injectable, Logger } from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { Repository } from 'typeorm';
import { Channel, Contact, Conversation, Media, Message } from '../entities/index.js';
import { MediaService, type MediaView } from '../media/media.service.js';
import { RealtimeService, rooms } from '../realtime/realtime.service.js';
import { WhatsAppClient } from '../whatsapp/whatsapp.client.js';
import { TelegramClient } from '../channels/telegram.client.js';
import { MetaMessagingClient } from '../channels/meta-messaging.client.js';
import { EmailService } from '../channels/email.service.js';
import { protocolOf } from './conversation-view.js';
import { TenantStatusService } from '../common/tenant-status.service.js';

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
    private readonly telegram: TelegramClient,
    private readonly meta: MetaMessagingClient,
    private readonly email: EmailService,
    private readonly mediaService: MediaService,
    private readonly tenantStatus: TenantStatusService,
    @InjectRepository(Channel) private readonly channels: Repository<Channel>,
    @InjectRepository(Contact) private readonly contacts: Repository<Contact>,
    @InjectRepository(Message) private readonly messages: Repository<Message>,
    @InjectRepository(Media) private readonly media: Repository<Media>,
  ) {}

  /**
   * Envia um texto avulso a um contato, sem abrir conversa (aviso de contenção, de incidente...). Devolve se saiu.
   * No WhatsApp só vale dentro da janela de 24h; e-mail e telefone não recebem avisos avulsos.
   */
  async sendDirect(channelId: string, contact: Contact, body: string): Promise<boolean> {
    const channel = await this.channels.findOneBy({ id: channelId });
    if (!channel || channel.type === 'email' || channel.type === 'voice') return false;
    const message: Message = Object.assign(new Message(), { id: randomUUID(), tenantId: channel.tenantId, senderType: 'bot', type: 'text', body, internal: false, createdAt: new Date(), deliveryStatus: 'pending' });
    const stub = Object.assign(new Conversation(), { id: randomUUID(), tenantId: channel.tenantId, channelId, contactId: contact.id, lastInboundAt: new Date() });
    await this.deliver(stub, message);
    return (message.deliveryStatus as string) !== 'failed';
  }

  async deliver(conversation: Conversation, message: Message): Promise<void> {
    if (message.internal) return;
    // Registro de ligação ("recebida", "perdida", "recusada") é histórico da equipe: nunca vira mensagem ao cliente.
    if (message.senderType === 'system' && message.type === 'call') {
      await this.messages.update(message.id, { deliveryStatus: 'sent' });
      message.deliveryStatus = 'sent';
      return;
    }
    const channel = await this.channels.findOneBy({ id: conversation.channelId });
    if (!channel) return;
    // Empresa suspensa: nada sai para os clientes dela (respostas automáticas, avisos, encerramentos).
    if (await this.tenantStatus.isSuspended(channel.tenantId)) {
      await this.messages.update(message.id, { deliveryStatus: 'failed' });
      message.deliveryStatus = 'failed';
      return;
    }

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
      case 'whatsapp': case 'telegram': case 'messenger': case 'instagram': case 'email': {
        const contact = await this.contacts.findOneByOrFail({ id: conversation.contactId });
        try {
          const externalId = channel.type === 'whatsapp' ? await this.sendWhatsApp(channel.id, contact.externalId, message)
            : channel.type === 'telegram' ? await this.sendTelegram(channel.id, contact.externalId, message)
            : channel.type === 'email' ? await this.sendEmail(conversation, contact, message)
            : await this.sendMeta(channel.id, contact.externalId, message, conversation.lastInboundAt);
          await this.messages.update(message.id, { externalId, deliveryStatus: 'sent' });
          message.deliveryStatus = 'sent';
        } catch (err) {
          this.logger.warn(`Falha ao enviar pelo canal ${channel.type} (mensagem ${message.id}): ${(err as Error).message}`);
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

  private async file(m: Message) {
    if (!m.mediaId || m.type === 'text') return null;
    const media = await this.media.findOneByOrFail({ id: m.mediaId });
    return { media, buffer: await this.mediaService.read(media) };
  }

  private async sendTelegram(channelId: string, chatId: string, m: Message): Promise<string> {
    const f = await this.file(m);
    const label = m.senderType === 'agent' && m.senderName ? `${m.senderName}:\n` : '';
    if (f) {
      return this.telegram.sendFile(channelId, chatId, m.type as 'image' | 'audio' | 'video' | 'document',
        { buffer: f.buffer, mimeType: f.media.mimeType, fileName: f.media.fileName }, m.body ? `${label}${m.body}` : label.trim().replace(/:$/, '') || undefined);
    }
    return this.telegram.sendText(channelId, chatId, `${label}${m.body}`);
  }

  private async sendMeta(channelId: string, to: string, m: Message, lastInboundAt: Date | null): Promise<string> {
    const label = m.senderType === 'agent' && m.senderName ? `${m.senderName}: ` : '';
    if (m.mediaId && m.type !== 'text') {
      // A Meta busca o arquivo pelo link assinado (válido por pouco tempo).
      if (m.body) await this.meta.sendText(channelId, to, `${label}${m.body}`, lastInboundAt);
      const url = this.mediaService.signedUrl(m.mediaId, true);
      return this.meta.sendAttachment(channelId, to, m.type as 'image' | 'audio' | 'video' | 'document', url, lastInboundAt);
    }
    return this.meta.sendText(channelId, to, `${label}${m.body}`, lastInboundAt);
  }

  private async sendEmail(conv: Conversation, contact: Contact, m: Message): Promise<string> {
    const to = contact.email ?? contact.externalId;
    const f = await this.file(m);
    return this.email.send(conv, to, {
      body: m.body || (f ? 'Segue o arquivo em anexo.' : ''), senderName: m.senderType === 'agent' ? m.senderName : null,
      attachment: f ? { buffer: f.buffer, mimeType: f.media.mimeType, fileName: f.media.fileName } : null,
    }, protocolOf(conv));
  }

  private withSender(m: Message, text: string) {
    // Identifica o atendente em negrito, como é comum no WhatsApp.
    return m.senderType === 'agent' && m.senderName ? `*${m.senderName}:*\n${text}` : text;
  }
}
