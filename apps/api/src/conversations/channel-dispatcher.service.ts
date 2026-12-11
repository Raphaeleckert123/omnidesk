import { Injectable, Logger } from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { Repository } from 'typeorm';
import { Channel, Contact, Conversation, Message } from '../entities/index.js';
import { RealtimeService } from '../realtime/realtime.service.js';
import { WhatsAppClient } from '../whatsapp/whatsapp.client.js';

/** Mensagem no formato que o cliente final vê (sem dados internos). */
export function toVisitorMessage(m: Message) {
  return { id: m.id, body: m.body, senderType: m.senderType, senderName: m.senderType === 'agent' ? m.senderName : null, createdAt: m.createdAt };
}

/** Entrega mensagens de saída no canal certo (webchat, WhatsApp, ...). */
@Injectable()
export class ChannelDispatcher {
  private readonly logger = new Logger(ChannelDispatcher.name);

  constructor(
    private readonly realtime: RealtimeService,
    private readonly whatsapp: WhatsAppClient,
    @InjectRepository(Channel) private readonly channels: Repository<Channel>,
    @InjectRepository(Contact) private readonly contacts: Repository<Contact>,
    @InjectRepository(Message) private readonly messages: Repository<Message>,
  ) {}

  async deliver(conversation: Conversation, message: Message): Promise<void> {
    if (message.internal) return;
    const channel = await this.channels.findOneBy({ id: conversation.channelId });
    if (!channel) return;

    switch (channel.type) {
      case 'webchat':
        this.realtime.toVisitor(conversation.contactId, 'message', toVisitorMessage(message));
        return;
      case 'whatsapp': {
        const contact = await this.contacts.findOneByOrFail({ id: conversation.contactId });
        try {
          const externalId = await this.whatsapp.sendText(channel.id, contact.externalId, this.formatForWhatsApp(message));
          await this.messages.update(message.id, { externalId, deliveryStatus: 'sent' });
        } catch (err) {
          this.logger.warn(`Falha ao enviar WhatsApp (mensagem ${message.id}): ${(err as Error).message}`);
          await this.messages.update(message.id, { deliveryStatus: 'failed' });
          this.realtime.toAgents([`user:${conversation.assignedUserId}`], 'message_status', {
            conversationId: conversation.id, messageId: message.id, deliveryStatus: 'failed',
          });
        }
        return;
      }
    }
  }

  private formatForWhatsApp(m: Message) {
    // Identifica o atendente em negrito, como é comum no WhatsApp.
    return m.senderType === 'agent' && m.senderName ? `*${m.senderName}:*\n${m.body}` : m.body;
  }
}
