import { sel } from '../common/types.js';
import { Injectable } from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { Repository } from 'typeorm';
import { decrypt } from '../common/crypto.js';
import { Channel } from '../entities/index.js';

export interface WhatsAppSecrets {
  accessToken?: string;
  appSecret?: string;
  verifyToken?: string;
}

const API_VERSION = process.env.WHATSAPP_API_VERSION ?? 'v23.0';

/** Cliente da WhatsApp Cloud API (oficial da Meta). */
@Injectable()
export class WhatsAppClient {
  constructor(@InjectRepository(Channel) private readonly channels: Repository<Channel>) {}

  async secretsOf(channelId: string): Promise<{ channel: Channel; secrets: WhatsAppSecrets }> {
    const channel = await this.channels.findOneOrFail({
      where: { id: channelId },
      select: sel<Channel>('id', 'tenantId', 'type', 'name', 'active', 'publicKey', 'settings', 'secrets'),
    });
    return { channel, secrets: channel.secrets ? JSON.parse(decrypt(channel.secrets)) : {} };
  }

  /** Envia texto e devolve o ID da mensagem no WhatsApp (wamid). */
  async sendText(channelId: string, to: string, body: string): Promise<string> {
    const { channel, secrets } = await this.secretsOf(channelId);
    const phoneNumberId = channel.settings?.phoneNumberId;
    if (!phoneNumberId || !secrets.accessToken) throw new Error('Canal WhatsApp sem phoneNumberId ou accessToken');

    const res = await fetch(`https://graph.facebook.com/${API_VERSION}/${encodeURIComponent(phoneNumberId)}/messages`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${secrets.accessToken}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ messaging_product: 'whatsapp', recipient_type: 'individual', to, type: 'text', text: { preview_url: false, body } }),
      signal: AbortSignal.timeout(15_000),
    });
    const data = (await res.json().catch(() => ({}))) as { messages?: { id: string }[]; error?: { message?: string } };
    if (!res.ok || !data.messages?.[0]?.id) throw new Error(data.error?.message ?? `HTTP ${res.status}`);
    return data.messages[0].id;
  }
}
