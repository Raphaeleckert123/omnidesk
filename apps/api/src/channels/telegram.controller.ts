import { Body, Controller, ForbiddenException, Headers, HttpCode, Logger, NotFoundException, Param, Post } from '@nestjs/common';
import { FloodGuardService } from '../security/flood-guard.service.js';
import { SkipThrottle } from '@nestjs/throttler';
import { InjectRepository } from '@nestjs/typeorm';
import { Repository } from 'typeorm';
import { Public } from '../common/decorators.js';
import { ConversationsService } from '../conversations/conversations.service.js';
import { Channel, Contact, Message } from '../entities/index.js';
import { channelWithSecrets, safeEqual, sniffImage, upsertContact } from './channel-common.js';
import { TelegramClient, type TelegramSecrets } from './telegram.client.js';

interface TgFile { file_id: string; file_size?: number; mime_type?: string; file_name?: string }
interface TgMessage {
  message_id: number;
  from?: { id: number; first_name?: string; last_name?: string; username?: string; is_bot?: boolean };
  chat: { id: number; type: string; first_name?: string; last_name?: string; username?: string };
  text?: string; caption?: string;
  photo?: TgFile[]; voice?: TgFile; audio?: TgFile; video?: TgFile; video_note?: TgFile; document?: TgFile; sticker?: TgFile & { emoji?: string };
  location?: { latitude: number; longitude: number };
  contact?: { phone_number: string; first_name?: string; user_id?: number };
}

/** Webhook do Telegram. URL: /api/webhooks/telegram/<publicKey do canal> (configurada sozinha ao salvar o token). */
@Public()
@SkipThrottle()
@Controller('webhooks/telegram')
export class TelegramController {
  private readonly logger = new Logger(TelegramController.name);

  constructor(
    private readonly client: TelegramClient,
    private readonly conversations: ConversationsService,
    private readonly flood: FloodGuardService,
    @InjectRepository(Channel) private readonly channels: Repository<Channel>,
    @InjectRepository(Contact) private readonly contacts: Repository<Contact>,
    @InjectRepository(Message) private readonly messages: Repository<Message>,
  ) {}

  @Post(':key')
  @HttpCode(200)
  async receive(@Param('key') key: string, @Headers('x-telegram-bot-api-secret-token') token: string | undefined, @Body() update: { message?: TgMessage }) {
    const found = await channelWithSecrets<TelegramSecrets>(this.channels, { publicKey: key, type: 'telegram', active: true });
    if (!found) throw new NotFoundException();
    // Só o Telegram conhece o segredo (foi passado no setWebhook): barra quem tenta se passar por ele.
    if (!found.secrets.webhookSecret || typeof token !== 'string' || !safeEqual(token, found.secrets.webhookSecret)) throw new ForbiddenException();

    const m = update?.message;
    // Só conversas privadas com o bot (grupos e canais ficam de fora).
    if (!m || m.chat?.type !== 'private' || m.from?.is_bot) return { ok: true };
    try {
      await this.handle(found.channel, m);
    } catch (err) {
      // Responde 200 mesmo assim: o Telegram repetiria a mesma mensagem sem parar.
      this.logger.error(`Erro ao processar mensagem do Telegram: ${(err as Error).message}`);
    }
    return { ok: true };
  }

  private async handle(channel: Channel, m: TgMessage) {
    const chatId = String(m.chat.id);
    const externalId = `tg:${chatId}:${m.message_id}`;
    if (await this.messages.existsBy({ tenantId: channel.tenantId, externalId })) return;

    const name = [m.from?.first_name ?? m.chat.first_name, m.from?.last_name ?? m.chat.last_name].filter(Boolean).join(' ')
      || (m.from?.username ? `@${m.from.username}` : `Telegram ${chatId}`);
    // Contato compartilhado pelo próprio cliente: guarda o telefone (reconhece o cadastro de clientes).
    const ownPhone = m.contact && m.contact.user_id === m.from?.id ? m.contact.phone_number.replace(/[^\d+]/g, '').slice(0, 30) : null;
    const contact = await upsertContact(this.contacts, channel, 'telegram', chatId, { name, phone: ownPhone });

    let text = m.text ?? m.caption ?? '';
    let attachment: { buffer: Buffer; mimeType: string; fileName?: string } | null = null;
    const file: { f: TgFile; mime: string; name?: string } | null =
      m.photo?.length ? { f: m.photo.at(-1)!, mime: 'image/jpeg', name: 'foto.jpg' }
      : m.voice ? { f: m.voice, mime: m.voice.mime_type ?? 'audio/ogg', name: 'audio.ogg' }
      : m.audio ? { f: m.audio, mime: m.audio.mime_type ?? 'audio/mpeg', name: m.audio.file_name }
      : m.video ? { f: m.video, mime: m.video.mime_type ?? 'video/mp4', name: m.video.file_name }
      : m.video_note ? { f: m.video_note, mime: 'video/mp4', name: 'video.mp4' }
      : m.document ? { f: m.document, mime: m.document.mime_type ?? 'application/octet-stream', name: m.document.file_name }
      : null;
    if (file) {
      try {
        if (!(await this.flood.allowDownload(channel, contact))) throw new Error('limite de anexos atingido');
        const buffer = await this.client.download(channel.id, file.f.file_id);
        const sniffed = m.photo?.length ? sniffImage(buffer) : null;
        attachment = { buffer, mimeType: sniffed ?? file.mime, fileName: sniffed === 'image/png' ? 'foto.png' : file.name };
      } catch (err) {
        this.logger.warn(`Não foi possível baixar o arquivo do Telegram: ${(err as Error).message}`);
        text = `[arquivo recebido, mas não foi possível baixar: ${(err as Error).message}]${text ? ` ${text}` : ''}`;
      }
    } else if (m.sticker) {
      text = m.sticker.emoji ? `${m.sticker.emoji} (figurinha)` : '[figurinha]';
    } else if (m.location) {
      text = `📍 Localização: https://maps.google.com/?q=${m.location.latitude},${m.location.longitude}`;
    } else if (m.contact) {
      text = ownPhone ? `📱 Compartilhou o telefone: ${ownPhone}` : `📇 Contato: ${m.contact.first_name ?? ''} ${m.contact.phone_number}`.trim();
    } else if (!text) {
      text = '[mensagem ainda não suportada]';
    }
    await this.conversations.handleInbound({ channel, contact, body: text.slice(0, 4000), externalId, attachment });
  }
}
