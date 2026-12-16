import { Controller, ForbiddenException, Get, Header, HttpCode, Logger, NotFoundException, Param, Post, Query, Req } from '@nestjs/common';
import { SkipThrottle } from '@nestjs/throttler';
import { InjectRepository } from '@nestjs/typeorm';
import type { RawBodyRequest } from '@nestjs/common';
import type { Request } from 'express';
import { createHmac, timingSafeEqual } from 'node:crypto';
import { Repository } from 'typeorm';
import { Public } from '../common/decorators.js';
import { config } from '../config.js';
import { ConversationsService } from '../conversations/conversations.service.js';
import { TenantStatusService } from '../common/tenant-status.service.js';
import { Channel, Contact, Message } from '../entities/index.js';
import type { DeliveryStatus } from '../entities/message.entity.js';
import { RealtimeService, rooms } from '../realtime/realtime.service.js';
import { WhatsAppClient } from './whatsapp.client.js';

function safeEqual(a: string, b: string) {
  const ab = Buffer.from(a);
  const bb = Buffer.from(b);
  return ab.length === bb.length && timingSafeEqual(ab, bb);
}

/** Webhook da WhatsApp Cloud API. URL: /api/webhooks/whatsapp/<publicKey do canal> */
@Public()
@SkipThrottle()
@Controller('webhooks/whatsapp')
export class WhatsAppController {
  private readonly logger = new Logger(WhatsAppController.name);

  constructor(
    private readonly client: WhatsAppClient,
    private readonly conversations: ConversationsService,
    private readonly realtime: RealtimeService,
    @InjectRepository(Channel) private readonly channels: Repository<Channel>,
    @InjectRepository(Contact) private readonly contacts: Repository<Contact>,
    @InjectRepository(Message) private readonly messages: Repository<Message>,
    private readonly tenantStatus: TenantStatusService,
  ) {}

  /**
   * Webhook do app da Meta do servidor (conexão rápida): /api/webhooks/whatsapp/app.
   * Cada número conectado pelo Facebook já tem a URL do próprio canal; este endereço é o padrão do app
   * (configurado uma vez no painel da Meta) e encaminha cada evento para o canal do número certo.
   */
  @Get('app')
  @Header('Content-Type', 'text/plain; charset=utf-8')
  verifyApp(@Query('hub.mode') mode: string, @Query('hub.verify_token') token: string, @Query('hub.challenge') challenge: string) {
    const expected = config.meta.webhookVerifyToken;
    if (mode === 'subscribe' && expected && typeof token === 'string' && safeEqual(token, expected)) return challenge;
    throw new ForbiddenException();
  }

  @Post('app')
  @HttpCode(200)
  async receiveApp(@Req() req: RawBodyRequest<Request>) {
    const secret = config.meta.appSecret;
    const signature = req.headers['x-hub-signature-256'];
    if (!secret || typeof signature !== 'string' || !req.rawBody) throw new ForbiddenException();
    const expected = 'sha256=' + createHmac('sha256', secret).update(req.rawBody).digest('hex');
    if (!safeEqual(signature, expected)) throw new ForbiddenException();

    const body = req.body as WebhookBody;
    for (const entry of body.entry ?? []) {
      for (const change of entry.changes ?? []) {
        const id = change.value?.metadata?.phone_number_id;
        if (!change.value || typeof id !== 'string') continue;
        const channel = await this.channels.createQueryBuilder('c')
          .where(`c.type = 'whatsapp' AND c.active = true AND c.settings->>'phoneNumberId' = :id AND c.settings->>'onboarding' = 'embedded'`, { id })
          .getOne();
        if (channel) await this.process(channel, change.value);
      }
    }
    return 'ok';
  }

  /** Verificação do webhook feita pela Meta ao configurar o app. */
  @Get(':key')
  @Header('Content-Type', 'text/plain; charset=utf-8')
  async verify(@Param('key') key: string, @Query('hub.mode') mode: string, @Query('hub.verify_token') token: string, @Query('hub.challenge') challenge: string) {
    const { secrets } = await this.load(key);
    if (mode === 'subscribe' && secrets.verifyToken && typeof token === 'string' && safeEqual(token, secrets.verifyToken)) {
      return challenge;
    }
    throw new ForbiddenException();
  }

  @Post(':key')
  @HttpCode(200)
  async receive(@Param('key') key: string, @Req() req: RawBodyRequest<Request>) {
    const { channel, secrets } = await this.load(key);

    // Confere a assinatura HMAC da Meta: garante que a requisição veio mesmo do WhatsApp.
    const signature = req.headers['x-hub-signature-256'];
    // Canais da conexão rápida usam o app da Meta do servidor; os manuais, o app secret do próprio cliente.
    const appSecret = secrets.appSecret || (channel.settings?.onboarding === 'embedded' ? config.meta.appSecret : null);
    if (!appSecret || typeof signature !== 'string' || !req.rawBody) throw new ForbiddenException();
    const expected = 'sha256=' + createHmac('sha256', appSecret).update(req.rawBody).digest('hex');
    if (!safeEqual(signature, expected)) throw new ForbiddenException();

    const body = req.body as WebhookBody;
    for (const entry of body.entry ?? []) {
      for (const change of entry.changes ?? []) {
        const value = change.value;
        if (!value) continue;
        if (channel.settings?.phoneNumberId && value.metadata?.phone_number_id !== channel.settings.phoneNumberId) continue;
        await this.process(channel, value);
      }
    }
    return 'ok';
  }

  private async process(channel: Channel, value: WebhookValue) {
    // Empresa suspensa: as mensagens novas não entram (sem resposta automática nem fila) até reativar.
    if (value.messages?.length && (await this.tenantStatus.isSuspended(channel.tenantId))) {
      this.logger.warn(`Empresa ${channel.tenantId} suspensa: ${value.messages.length} mensagem(ns) do WhatsApp ignorada(s)`);
      value = { ...value, messages: [] };
    }
    for (const m of value.messages ?? []) {
      try {
        await this.handleMessage(channel, m, value.contacts ?? []);
      } catch (err) {
        this.logger.error(`Erro ao processar mensagem WhatsApp ${m.id}: ${(err as Error).message}`);
      }
    }
    for (const s of value.statuses ?? []) await this.handleStatus(channel, s);
  }

  private async handleMessage(channel: Channel, m: WaMessage, waContacts: WaContact[]) {
    // A Meta pode reenviar o mesmo evento: ignora duplicadas.
    if (await this.messages.existsBy({ tenantId: channel.tenantId, externalId: m.id })) return;

    const profileName = waContacts.find((c) => c.wa_id === m.from)?.profile?.name ?? m.from;
    let contact = await this.contacts.findOneBy({ tenantId: channel.tenantId, channelType: 'whatsapp', externalId: m.from });
    if (!contact) {
      contact = await this.contacts.save(this.contacts.create({
        tenantId: channel.tenantId, channelType: 'whatsapp', externalId: m.from, name: profileName.slice(0, 120), phone: m.from,
      }));
    }

    let text = '';
    let attachment: { buffer: Buffer; mimeType: string; fileName?: string } | null = null;
    const mediaPart = m.image ?? m.audio ?? m.voice ?? m.video ?? m.document ?? m.sticker;
    switch (m.type) {
      case 'text': text = m.text?.body ?? ''; break;
      case 'button': text = m.button?.text ?? ''; break;
      case 'interactive': text = m.interactive?.button_reply?.title ?? m.interactive?.list_reply?.title ?? '[resposta interativa]'; break;
      case 'location': text = `📍 Localização: ${m.location?.name ?? ''} https://maps.google.com/?q=${m.location?.latitude},${m.location?.longitude}`.trim(); break;
      case 'image': case 'audio': case 'voice': case 'video': case 'document': case 'sticker':
        text = mediaPart?.caption ?? '';
        try {
          const file = await this.client.downloadMedia(channel.id, mediaPart!.id);
          attachment = { ...file, fileName: m.document?.filename };
        } catch (err) {
          this.logger.warn(`Não foi possível baixar a mídia ${mediaPart?.id}: ${(err as Error).message}`);
          text = `[${m.type} recebido, mas não foi possível baixar o arquivo]${text ? ` ${text}` : ''}`;
        }
        break;
      default: text = `[mensagem do tipo "${m.type}" ainda não suportada]`;
    }
    await this.conversations.handleInbound({ channel, contact, body: text.slice(0, 4000), externalId: m.id, attachment });
  }

  private async handleStatus(channel: Channel, s: WaStatus) {
    const map: Record<string, DeliveryStatus> = { sent: 'sent', delivered: 'delivered', read: 'read', failed: 'failed' };
    const status = map[s.status];
    if (!status) return;
    const msg = await this.messages.findOneBy({ tenantId: channel.tenantId, externalId: s.id });
    if (!msg) return;
    await this.messages.update(msg.id, { deliveryStatus: status });
    this.realtime.toAgents([rooms.supervisors(channel.tenantId), ...(msg.senderUserId ? [rooms.user(msg.senderUserId)] : [])], 'message_status', {
      conversationId: msg.conversationId, messageId: msg.id, deliveryStatus: status,
    });
  }

  private async load(key: string) {
    const ch = await this.channels.findOneBy({ publicKey: key, type: 'whatsapp', active: true });
    if (!ch) throw new NotFoundException();
    return this.client.secretsOf(ch.id);
  }
}

interface WaContact { wa_id: string; profile?: { name?: string } }
interface WaMediaPart { id: string; mime_type?: string; caption?: string; filename?: string }
interface WaMessage {
  id: string; from: string; type: string;
  text?: { body: string }; button?: { text: string };
  image?: WaMediaPart; audio?: WaMediaPart; voice?: WaMediaPart; video?: WaMediaPart; document?: WaMediaPart; sticker?: WaMediaPart;
  location?: { latitude: number; longitude: number; name?: string };
  interactive?: { button_reply?: { title: string }; list_reply?: { title: string } };
}
interface WaStatus { id: string; status: string }
interface WebhookValue { metadata?: { phone_number_id?: string }; contacts?: WaContact[]; messages?: WaMessage[]; statuses?: WaStatus[] }
interface WebhookBody {
  entry?: { changes?: { value?: WebhookValue }[] }[];
}
