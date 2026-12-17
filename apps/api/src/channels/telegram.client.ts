import { Injectable } from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { Repository } from 'typeorm';
import { Channel } from '../entities/index.js';
import { channelWithSecrets } from './channel-common.js';

export interface TelegramSecrets {
  /** Token do bot, gerado no @BotFather. */
  botToken?: string;
  /** Segredo que o Telegram manda no cabeçalho X-Telegram-Bot-Api-Secret-Token (gerado pelo OmniDesk). */
  webhookSecret?: string;
}

// Pode ser trocado em testes por um servidor simulado.
const API_URL = (process.env.TELEGRAM_API_URL ?? 'https://api.telegram.org').replace(/\/$/, '');
/** A Bot API só deixa baixar arquivos de até 20 MB. */
const MAX_DOWNLOAD = 20 * 1024 * 1024;

/** Cliente da Bot API oficial do Telegram. */
@Injectable()
export class TelegramClient {
  constructor(@InjectRepository(Channel) private readonly channels: Repository<Channel>) {}

  async call<T>(token: string, method: string, body?: Record<string, unknown> | FormData): Promise<T> {
    const res = await fetch(`${API_URL}/bot${token}/${method}`, {
      method: 'POST',
      ...(body instanceof FormData ? { body } : { body: JSON.stringify(body ?? {}), headers: { 'Content-Type': 'application/json' } }),
      signal: AbortSignal.timeout(30_000),
    });
    const data = (await res.json().catch(() => ({}))) as { ok?: boolean; result?: T; description?: string };
    if (!res.ok || !data.ok) throw new Error(data.description ?? `HTTP ${res.status}`);
    return data.result as T;
  }

  getMe(token: string) {
    return this.call<{ id: number; username: string; first_name: string }>(token, 'getMe');
  }

  /** Aponta o bot para o OmniDesk: o Telegram passa a entregar as mensagens no endereço do canal. */
  setWebhook(token: string, url: string, secret: string) {
    return this.call<boolean>(token, 'setWebhook', { url, secret_token: secret, allowed_updates: ['message'], drop_pending_updates: false, max_connections: 20 });
  }

  deleteWebhook(token: string) {
    return this.call<boolean>(token, 'deleteWebhook', {});
  }

  private async token(channelId: string) {
    const found = await channelWithSecrets<TelegramSecrets>(this.channels, { id: channelId });
    if (!found?.secrets.botToken) throw new Error('Canal Telegram sem o token do bot');
    return found.secrets.botToken;
  }

  async sendText(channelId: string, chatId: string, text: string): Promise<string> {
    const token = await this.token(channelId);
    // Telegram aceita até 4096 caracteres por mensagem: textos maiores vão em partes.
    let last = '';
    for (let i = 0; i < Math.max(text.length, 1); i += 4096) {
      const r = await this.call<{ message_id: number }>(token, 'sendMessage', { chat_id: chatId, text: text.slice(i, i + 4096), link_preview_options: { is_disabled: true } });
      last = String(r.message_id);
    }
    return `tg:${chatId}:${last}`;
  }

  async sendFile(channelId: string, chatId: string, kind: 'image' | 'audio' | 'video' | 'document', file: { buffer: Buffer; mimeType: string; fileName: string }, caption?: string): Promise<string> {
    const token = await this.token(channelId);
    const [method, field] = kind === 'image' ? ['sendPhoto', 'photo']
      : kind === 'video' ? ['sendVideo', 'video']
      : kind === 'audio' && /ogg|opus/.test(file.mimeType) ? ['sendVoice', 'voice']
      : kind === 'audio' && /mpeg|mp3|mp4|m4a|aac/.test(file.mimeType) ? ['sendAudio', 'audio']
      : ['sendDocument', 'document'];
    const form = new FormData();
    form.append('chat_id', chatId);
    if (caption) form.append('caption', caption.slice(0, 1024));
    form.append(field, new Blob([new Uint8Array(file.buffer)], { type: file.mimeType }), file.fileName);
    const r = await this.call<{ message_id: number }>(token, method, form);
    return `tg:${chatId}:${r.message_id}`;
  }

  /** Baixa um arquivo recebido (foto, áudio, documento...). */
  async download(channelId: string, fileId: string): Promise<Buffer> {
    const token = await this.token(channelId);
    const f = await this.call<{ file_path?: string; file_size?: number }>(token, 'getFile', { file_id: fileId });
    if (!f.file_path) throw new Error('Arquivo indisponível');
    if (f.file_size && f.file_size > MAX_DOWNLOAD) throw new Error('Arquivo grande demais');
    const res = await fetch(`${API_URL}/file/bot${token}/${f.file_path.split('/').map(encodeURIComponent).join('/')}`, { signal: AbortSignal.timeout(60_000) });
    if (!res.ok) throw new Error(`Download falhou (HTTP ${res.status})`);
    const buffer = Buffer.from(await res.arrayBuffer());
    if (buffer.length > MAX_DOWNLOAD) throw new Error('Arquivo grande demais');
    return buffer;
  }
}
