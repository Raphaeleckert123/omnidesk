import { type BeforeApplicationShutdown, Controller, ForbiddenException, Get, Header, HttpCode, Logger, NotFoundException, Param, Post, Query, Req } from '@nestjs/common';
import { FloodGuardService, MAX_ITEMS_PER_WEBHOOK } from '../security/flood-guard.service.js';
import { SkipThrottle } from '@nestjs/throttler';
import { InjectRepository } from '@nestjs/typeorm';
import type { RawBodyRequest } from '@nestjs/common';
import type { Request } from 'express';
import { createHmac, timingSafeEqual } from 'node:crypto';
import { Repository } from 'typeorm';
import { findWhatsAppContact } from '../channels/channel-common.js';
import { Public } from '../common/decorators.js';
import { config } from '../config.js';
import { CampaignsService } from '../campaigns/campaigns.service.js';
import { ConversationsService } from '../conversations/conversations.service.js';
import { Channel, Contact, Message } from '../entities/index.js';
import type { DeliveryStatus } from '../entities/message.entity.js';
import { RealtimeService, rooms } from '../realtime/realtime.service.js';
import { WhatsAppClient } from './whatsapp.client.js';
import { WhatsAppCallsService, type WaCallEvent } from './whatsapp-calls.service.js';
import { TenantStatusService } from '../common/tenant-status.service.js';

function safeEqual(a: string, b: string) {
  const ab = Buffer.from(a);
  const bb = Buffer.from(b);
  return ab.length === bb.length && timingSafeEqual(ab, bb);
}

/** Webhook da WhatsApp Cloud API. URL: /api/webhooks/whatsapp/<publicKey do canal> */
@Public()
@SkipThrottle()
@Controller('webhooks/whatsapp')
export class WhatsAppController implements BeforeApplicationShutdown {
  private readonly logger = new Logger(WhatsAppController.name);
  /** Eventos já confirmados à Meta e ainda em processamento, em fila por cliente (mantém a ordem das mensagens). */
  private readonly pending = new Map<string, Promise<void>>();

  constructor(
    private readonly client: WhatsAppClient,
    private readonly conversations: ConversationsService,
    private readonly campaigns: CampaignsService,
    private readonly realtime: RealtimeService,
    private readonly waCalls: WhatsAppCallsService,
    private readonly flood: FloodGuardService,
    @InjectRepository(Channel) private readonly channels: Repository<Channel>,
    @InjectRepository(Contact) private readonly contacts: Repository<Contact>,
    @InjectRepository(Message) private readonly messages: Repository<Message>,
    private readonly tenantStatus: TenantStatusService,
  ) {}

  /**
   * Webhook do app da Meta do servidor (conexão rápida): /api/webhooks/whatsapp/app.
   * Cada número conectado pelo Facebook já tem a URL do próprio canal; este endereço é o padrão do app
   * (configurado uma vez no painel da Meta) e encaminha cada evento para o canal do número certo.
   * Precisa ficar antes das rotas ':key'.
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
    if (!safeEqual(signature, 'sha256=' + createHmac('sha256', secret).update(req.rawBody).digest('hex'))) throw new ForbiddenException();

    const body = req.body as WebhookBody;
    for (const entry of (body.entry ?? []).slice(0, MAX_ITEMS_PER_WEBHOOK)) {
      for (const change of (entry.changes ?? []).slice(0, MAX_ITEMS_PER_WEBHOOK)) {
        const id = change.value?.metadata?.phone_number_id;
        if (!change.value || typeof id !== 'string') continue;
        const channel = await this.channels.createQueryBuilder('c')
          .where(`c.type = 'whatsapp' AND c.active = true AND c.settings->>'phoneNumberId' = :id AND c.settings->>'onboarding' = 'embedded'`, { id })
          .getOne();
        if (channel) this.dispatch(channel, change.value);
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
    // Canais da conexão rápida usam o app da Meta do servidor; os manuais, o app secret do próprio cliente.
    const appSecret = secrets.appSecret || (channel.settings?.onboarding === 'embedded' ? config.meta.appSecret : null);
    const signature = req.headers['x-hub-signature-256'];
    if (!appSecret || typeof signature !== 'string' || !req.rawBody) {
      this.logger.warn(`Webhook recusado no canal "${channel.name}": sem assinatura ou canal sem App Secret`);
      throw new ForbiddenException();
    }
    const expected = 'sha256=' + createHmac('sha256', appSecret).update(req.rawBody).digest('hex');
    if (!safeEqual(signature, expected)) {
      this.logger.warn(`Webhook recusado no canal "${channel.name}": a assinatura não confere com o App Secret`);
      throw new ForbiddenException();
    }

    // Responde 200 já e processa depois: baixar mídia demora, e a Meta reenvia o que não é confirmado logo.
    const body = req.body as WebhookBody;
    for (const entry of body.entry ?? []) {
      for (const change of entry.changes ?? []) {
        const value = change.value;
        if (!value) continue;
        if (channel.settings?.phoneNumberId && value.metadata?.phone_number_id !== channel.settings.phoneNumberId) {
          this.logger.log(`Webhook ignorado no canal "${channel.name}": evento de outro número ou sem número`);
          continue;
        }

        this.dispatch(channel, value);
      }
    }
    return 'ok';
  }

  private dispatch(channel: Channel, value: WebhookValue) {
    for (const m of (value.messages ?? []).slice(0, MAX_ITEMS_PER_WEBHOOK)) {
      // Sem telefone nem texto no log (dados pessoais): o conteúdo fica só no banco, cifrado.
      this.logger.log(`Mensagem recebida no canal "${channel.name}": ${m.type} ${m.id}`);
      this.enqueue(`${channel.id}:${m.from}`, `mensagem WhatsApp ${m.id}`, () => this.handleMessage(channel, m, value.contacts ?? []));
    }
    // Ligações (Calling API): connect = cliente ligando; terminate = chamada encerrada.
    for (const c of (value.calls ?? []).slice(0, MAX_ITEMS_PER_WEBHOOK)) {
      this.logger.log(`Ligação no canal "${channel.name}": ${c.event} ${c.id}`);
      this.enqueue(`${channel.id}:call:${c.id}`, `ligação WhatsApp ${c.id}`, async () => {
        // Empresa suspensa: ligação nova não toca para ninguém; o encerramento das antigas segue.
        if (c.event === 'connect' && (await this.tenantStatus.isSuspended(channel.tenantId))) return;
        await this.waCalls.handleEvent(channel, c, value.contacts ?? []);
      });
    }
    for (const s of (value.statuses ?? []).slice(0, MAX_ITEMS_PER_WEBHOOK)) this.enqueue(`${channel.id}:status:${s.id}`, `status WhatsApp ${s.id}`, () => this.handleStatus(channel, s));
  }

  private enqueue(key: string, label: string, job: () => Promise<void>) {
    const run = (this.pending.get(key) ?? Promise.resolve()).then(job)
      .catch((err: Error) => this.logger.error(`Erro ao processar ${label}: ${err.message}`))
      .finally(() => { if (this.pending.get(key) === run) this.pending.delete(key); });
    this.pending.set(key, run);
  }

  /** Reinício ou atualização: termina o que já foi confirmado à Meta, que não vai reenviar. */
  async beforeApplicationShutdown() {
    await Promise.all(this.pending.values());
  }

  private async handleMessage(channel: Channel, m: WaMessage, waContacts: WaContact[]) {
    // Empresa suspensa: nada entra (nem contato, nem anexo) até reativar.
    if (await this.tenantStatus.isSuspended(channel.tenantId)) {
      this.logger.warn(`Empresa ${channel.tenantId} suspensa: mensagem do WhatsApp ignorada`);
      return;
    }
    // A Meta pode reenviar o mesmo evento: ignora duplicadas.
    if (await this.messages.existsBy({ tenantId: channel.tenantId, externalId: m.id })) return;

    const profileName = waContacts.find((c) => c.wa_id === m.from)?.profile?.name ?? m.from;
    let contact = await findWhatsAppContact(this.contacts, channel.tenantId, m.from);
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
          if (!(await this.flood.allowDownload(channel, contact))) throw new Error('limite de anexos atingido');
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
    // O motivo da Meta (ex.: conta sem forma de pagamento) só vem aqui: o envio em si foi aceito.
    const reason = s.errors?.map((e) => `(#${e.code}) ${e.title ?? e.message ?? ''}`).join('; ');
    if (status === 'failed') this.logger.warn(`A Meta não entregou a mensagem ${s.id}: ${reason || 'sem motivo informado'}`);
    else this.logger.log(`Entrega ${s.id}: ${status}`);
    const msg = await this.messages.findOneBy({ tenantId: channel.tenantId, externalId: s.id });
    if (!msg) {
      // Não é mensagem de um atendimento: pode ser um envio de campanha.
      await this.campaigns.onStatus(channel.tenantId, s.id, status as 'sent' | 'delivered' | 'read' | 'failed', s.errors?.[0]?.title ?? s.errors?.[0]?.message);
      return;
    }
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
interface WaStatus { id: string; status: string; errors?: { code?: number; title?: string; message?: string }[] }
interface WebhookValue { metadata?: { phone_number_id?: string }; contacts?: WaContact[]; messages?: WaMessage[]; statuses?: WaStatus[]; calls?: WaCallEvent[] }
interface WebhookBody {
  entry?: { changes?: { value?: WebhookValue }[] }[];
}
