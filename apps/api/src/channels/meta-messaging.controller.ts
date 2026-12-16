import { Controller, ForbiddenException, Get, Header, HttpCode, Logger, NotFoundException, Param, Post, Query, Req } from '@nestjs/common';
import type { RawBodyRequest } from '@nestjs/common';
import { SkipThrottle } from '@nestjs/throttler';
import { InjectRepository } from '@nestjs/typeorm';
import type { Request } from 'express';
import { createHmac } from 'node:crypto';
import { In, Repository } from 'typeorm';
import { Public } from '../common/decorators.js';
import { ConversationsService } from '../conversations/conversations.service.js';
import { Channel, Contact, Conversation, Message } from '../entities/index.js';
import type { DeliveryStatus } from '../entities/message.entity.js';
import { RealtimeService, rooms } from '../realtime/realtime.service.js';
import { channelWithSecrets, safeEqual, upsertContact } from './channel-common.js';
import { MetaMessagingClient, type MetaSecrets } from './meta-messaging.client.js';
import { FloodGuardService } from '../security/flood-guard.service.js';

type MetaType = 'messenger' | 'instagram';
interface MetaAttachment { type: string; payload?: { url?: string; title?: string; coordinates?: { lat: number; long: number } } }
interface MetaEvent {
  sender?: { id: string }; recipient?: { id: string }; timestamp?: number;
  message?: { mid: string; text?: string; is_echo?: boolean; is_deleted?: boolean; attachments?: MetaAttachment[]; quick_reply?: { payload: string } };
  postback?: { mid?: string; title?: string; payload?: string };
  delivery?: { mids?: string[]; watermark?: number };
  read?: { watermark?: number; mid?: string };
}
interface MetaBody { object?: string; entry?: { id?: string; messaging?: MetaEvent[] }[] }

/**
 * Webhooks do Messenger e do Instagram Direct. URLs: /api/webhooks/messenger/<publicKey> e /api/webhooks/instagram/<publicKey>.
 * A Meta confirma o endereço com o token de verificação e assina cada entrega com o segredo do app.
 */
@Public()
@SkipThrottle()
@Controller('webhooks')
export class MetaMessagingController {
  private readonly logger = new Logger(MetaMessagingController.name);

  constructor(
    private readonly client: MetaMessagingClient,
    private readonly conversations: ConversationsService,
    private readonly flood: FloodGuardService,
    private readonly realtime: RealtimeService,
    @InjectRepository(Channel) private readonly channels: Repository<Channel>,
    @InjectRepository(Contact) private readonly contacts: Repository<Contact>,
    @InjectRepository(Message) private readonly messages: Repository<Message>,
    @InjectRepository(Conversation) private readonly convs: Repository<Conversation>,
  ) {}

  @Get('messenger/:key')
  @Header('Content-Type', 'text/plain; charset=utf-8')
  verifyMessenger(@Param('key') key: string, @Query('hub.mode') mode: string, @Query('hub.verify_token') token: string, @Query('hub.challenge') challenge: string) {
    return this.verify('messenger', key, mode, token, challenge);
  }

  @Get('instagram/:key')
  @Header('Content-Type', 'text/plain; charset=utf-8')
  verifyInstagram(@Param('key') key: string, @Query('hub.mode') mode: string, @Query('hub.verify_token') token: string, @Query('hub.challenge') challenge: string) {
    return this.verify('instagram', key, mode, token, challenge);
  }

  @Post('messenger/:key')
  @HttpCode(200)
  receiveMessenger(@Param('key') key: string, @Req() req: RawBodyRequest<Request>) {
    return this.receive('messenger', key, req);
  }

  @Post('instagram/:key')
  @HttpCode(200)
  receiveInstagram(@Param('key') key: string, @Req() req: RawBodyRequest<Request>) {
    return this.receive('instagram', key, req);
  }

  private async verify(type: MetaType, key: string, mode: string, token: string, challenge: string) {
    const { secrets } = await this.load(type, key);
    if (mode === 'subscribe' && secrets.verifyToken && typeof token === 'string' && safeEqual(token, secrets.verifyToken)) return challenge;
    throw new ForbiddenException();
  }

  private async receive(type: MetaType, key: string, req: RawBodyRequest<Request>) {
    const { channel, secrets } = await this.load(type, key);
    const signature = req.headers['x-hub-signature-256'];
    if (!secrets.appSecret || typeof signature !== 'string' || !req.rawBody) throw new ForbiddenException();
    const expected = 'sha256=' + createHmac('sha256', secrets.appSecret).update(req.rawBody).digest('hex');
    if (!safeEqual(signature, expected)) throw new ForbiddenException();

    const body = req.body as MetaBody;
    if (body.object !== (type === 'instagram' ? 'instagram' : 'page')) return 'ok';
    const ownId = type === 'instagram' ? channel.settings?.igAccountId : channel.settings?.pageId;
    for (const entry of body.entry ?? []) {
      if (ownId && entry.id !== ownId) continue;
      for (const ev of entry.messaging ?? []) {
        try {
          if (ev.message && !ev.message.is_echo && !ev.message.is_deleted) await this.handleMessage(channel, type, ev);
          else if (ev.postback && ev.sender) await this.handleMessage(channel, type, { ...ev, message: { mid: ev.postback.mid ?? `pb:${ev.sender.id}:${ev.timestamp}`, text: ev.postback.title ?? ev.postback.payload } });
          else if (ev.delivery?.mids?.length) await this.markStatus(channel, ev.delivery.mids, 'delivered');
          else if (ev.read && ev.sender) await this.markRead(channel, type, ev.sender.id, ev.read.watermark, ev.read.mid);
        } catch (err) {
          this.logger.error(`Erro ao processar evento do ${type}: ${(err as Error).message}`);
        }
      }
    }
    return 'ok';
  }

  private async handleMessage(channel: Channel, type: MetaType, ev: MetaEvent) {
    const m = ev.message!;
    const senderId = ev.sender?.id;
    if (!senderId || !m.mid) return;
    if (await this.messages.existsBy({ tenantId: channel.tenantId, externalId: m.mid.slice(0, 200) })) return;

    let contact = await this.contacts.findOneBy({ tenantId: channel.tenantId, channelType: type, externalId: senderId });
    if (!contact) {
      const name = (await this.client.profileName(channel.id, type, senderId)) ?? `${type === 'instagram' ? 'Instagram' : 'Messenger'} ${senderId.slice(-6)}`;
      contact = await upsertContact(this.contacts, channel, type, senderId, { name });
    }

    const parts = m.attachments ?? [];
    let text = m.text ?? '';
    const files = parts.slice(0, 10).filter((a) => ['image', 'audio', 'video', 'file'].includes(a.type) && a.payload?.url);
    for (const a of parts) {
      if (a.type === 'location' && a.payload?.coordinates) text = `📍 Localização: https://maps.google.com/?q=${a.payload.coordinates.lat},${a.payload.coordinates.long}`;
      else if (['share', 'story_mention', 'ig_reel', 'reel', 'fallback'].includes(a.type)) text = `${text}${text ? '\n' : ''}🔗 ${a.type === 'story_mention' ? 'Mencionou você no story' : 'Compartilhou'}: ${a.payload?.url ?? a.payload?.title ?? ''}`.trim();
    }
    if (!files.length) {
      await this.conversations.handleInbound({ channel, contact, body: (text || '[mensagem ainda não suportada]').slice(0, 4000), externalId: m.mid.slice(0, 200) });
      return;
    }
    // Cada anexo vira uma mensagem (o texto vai junto do primeiro).
    for (const [i, a] of files.entries()) {
      let attachment: { buffer: Buffer; mimeType: string; fileName?: string } | null = null;
      let body = i === 0 ? text : '';
      try {
        if (!(await this.flood.allowDownload(channel, contact))) throw new Error('limite de anexos atingido');
        const f = await this.client.download(a.payload!.url!);
        attachment = { ...f, fileName: a.type === 'file' ? (a.payload?.title ?? 'arquivo') : undefined };
      } catch (err) {
        this.logger.warn(`Não foi possível baixar o anexo do ${type}: ${(err as Error).message}`);
        body = `[${a.type} recebido, mas não foi possível baixar o arquivo]${body ? ` ${body}` : ''}`;
      }
      await this.conversations.handleInbound({ channel, contact, body: body.slice(0, 4000), externalId: (i === 0 ? m.mid : `${m.mid}#${i}`).slice(0, 200), attachment });
    }
  }

  private async markStatus(channel: Channel, mids: string[], status: DeliveryStatus) {
    const rows = await this.messages.findBy({ tenantId: channel.tenantId, externalId: In(mids.slice(0, 100)) });
    for (const msg of rows) await this.notify(channel, msg, status);
  }

  /** "Lido" vem com a hora (watermark): tudo o que enviamos até ali foi lido. */
  private async markRead(channel: Channel, type: MetaType, senderId: string, watermark?: number, mid?: string) {
    const contact = await this.contacts.findOneBy({ tenantId: channel.tenantId, channelType: type, externalId: senderId });
    if (!contact) return;
    const conv = await this.convs.findOne({ where: { tenantId: channel.tenantId, contactId: contact.id, channelId: channel.id }, order: { lastMessageAt: 'DESC' } });
    if (!conv) return;
    const qb = this.messages.createQueryBuilder('m')
      .where('m.conversationId = :c AND m.senderType IN (:...t) AND m.internal = false AND m.deliveryStatus IN (:...s)', { c: conv.id, t: ['agent', 'bot'], s: ['sent', 'delivered'] });
    if (watermark) qb.andWhere('m.createdAt <= :w', { w: new Date(watermark) });
    else if (mid) qb.andWhere('m.externalId = :mid', { mid });
    for (const msg of await qb.take(200).getMany()) await this.notify(channel, msg, 'read');
  }

  private async notify(channel: Channel, msg: Message, status: DeliveryStatus) {
    if (msg.deliveryStatus === status || msg.deliveryStatus === 'read') return;
    await this.messages.update(msg.id, { deliveryStatus: status });
    this.realtime.toAgents([rooms.supervisors(channel.tenantId), ...(msg.senderUserId ? [rooms.user(msg.senderUserId)] : [])], 'message_status', {
      conversationId: msg.conversationId, messageId: msg.id, deliveryStatus: status,
    });
  }

  private async load(type: MetaType, key: string) {
    const found = await channelWithSecrets<MetaSecrets>(this.channels, { publicKey: key, type, active: true });
    if (!found) throw new NotFoundException();
    return found;
  }
}
