import { lookup } from 'node:dns/promises';
import { Injectable } from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { Repository } from 'typeorm';
import { isBlockedAddress } from '../common/safe-fetch.js';
import { Channel } from '../entities/index.js';
import { channelWithSecrets } from './channel-common.js';

/** O destino do anexo não pode ser a rede interna do servidor (o endereço da Graph API configurada é exceção: nos testes é o simulado). */
async function assertPublicHost(url: string) {
  const u = new URL(url);
  if (`${u.origin}/` === `${new URL(GRAPH_URL).origin}/`) return;
  const addrs = await lookup(u.hostname, { all: true });
  if (!addrs.length || addrs.some((a) => isBlockedAddress(a.address))) throw new Error('Link de anexo aponta para a rede interna');
}

/** Messenger e Instagram usam a mesma plataforma da Meta: token da página, segredo do app e token de verificação. */
export interface MetaSecrets {
  accessToken?: string;
  appSecret?: string;
  verifyToken?: string;
}

const API_VERSION = process.env.WHATSAPP_API_VERSION ?? 'v23.0';
// Mesmo endereço da Graph API do WhatsApp (trocado por um servidor simulado nos testes).
const GRAPH_URL = (process.env.WHATSAPP_GRAPH_URL ?? 'https://graph.facebook.com').replace(/\/$/, '');
const MAX_DOWNLOAD = 25 * 1024 * 1024;
/** Fora de 24h da última mensagem do cliente, só com a marcação de atendimento humano (até 7 dias). */
export const META_STANDARD_WINDOW_MS = 24 * 3600_000;
export const META_HUMAN_AGENT_WINDOW_MS = 7 * 24 * 3600_000;

/** Envio de mensagens pelo Messenger e pelo Instagram Direct (API oficial da Meta). */
@Injectable()
export class MetaMessagingClient {
  constructor(@InjectRepository(Channel) private readonly channels: Repository<Channel>) {}

  private async graph<T>(token: string, path: string, init: RequestInit = {}): Promise<T> {
    const res = await fetch(`${GRAPH_URL}/${API_VERSION}/${path}`, {
      ...init,
      headers: { Authorization: `Bearer ${token}`, ...(init.body ? { 'Content-Type': 'application/json' } : {}) },
      signal: AbortSignal.timeout(20_000),
    });
    const data = (await res.json().catch(() => ({}))) as T & { error?: { message?: string } };
    if (!res.ok) throw new Error(data.error?.message ?? `HTTP ${res.status}`);
    return data;
  }

  private async token(channelId: string) {
    const found = await channelWithSecrets<MetaSecrets>(this.channels, { id: channelId });
    if (!found?.secrets.accessToken) throw new Error('Canal sem o token de acesso da página');
    return found.secrets.accessToken;
  }

  /** Envia e devolve o ID da mensagem na Meta. lastInboundAt decide se precisa da marcação HUMAN_AGENT. */
  async send(channelId: string, to: string, message: Record<string, unknown>, lastInboundAt: Date | null): Promise<string> {
    const token = await this.token(channelId);
    const late = !lastInboundAt || Date.now() - lastInboundAt.getTime() > META_STANDARD_WINDOW_MS;
    const data = await this.graph<{ message_id?: string }>(token, 'me/messages', {
      method: 'POST',
      body: JSON.stringify({ recipient: { id: to }, message, ...(late ? { messaging_type: 'MESSAGE_TAG', tag: 'HUMAN_AGENT' } : { messaging_type: 'RESPONSE' }) }),
    });
    if (!data.message_id) throw new Error('Resposta da Meta sem ID da mensagem');
    return data.message_id;
  }

  sendText(channelId: string, to: string, text: string, lastInboundAt: Date | null) {
    return this.send(channelId, to, { text: text.slice(0, 2000) }, lastInboundAt);
  }

  /** A Meta baixa o arquivo de um link: usamos o link assinado e temporário do anexo. */
  sendAttachment(channelId: string, to: string, kind: 'image' | 'audio' | 'video' | 'document', url: string, lastInboundAt: Date | null) {
    return this.send(channelId, to, { attachment: { type: kind === 'document' ? 'file' : kind, payload: { url, is_reusable: false } } }, lastInboundAt);
  }

  /** Nome do cliente (melhor esforço: depende das permissões do app). */
  async profileName(channelId: string, type: 'messenger' | 'instagram', userId: string): Promise<string | null> {
    try {
      const token = await this.token(channelId);
      const fields = type === 'instagram' ? 'name,username' : 'first_name,last_name';
      const p = await this.graph<{ name?: string; username?: string; first_name?: string; last_name?: string }>(token, `${encodeURIComponent(userId)}?fields=${fields}`);
      return (p.name || [p.first_name, p.last_name].filter(Boolean).join(' ') || (p.username ? `@${p.username}` : '')) || null;
    } catch {
      return null;
    }
  }

  /** Anexos recebidos chegam como link do CDN da Meta. */
  async download(url: string): Promise<{ buffer: Buffer; mimeType: string }> {
    // Só https (ou o próprio endereço da Graph API, que nos testes é o servidor simulado).
    // Segue até 3 redirecionamentos, conferindo cada destino.
    let res: Response | null = null;
    for (let hop = 0; hop < 4; hop++) {
      if (!url.startsWith('https://') && !url.startsWith(`${new URL(GRAPH_URL).origin}/`)) throw new Error('Link de anexo inválido');
      await assertPublicHost(url);
      res = await fetch(url, { redirect: 'manual', signal: AbortSignal.timeout(60_000) });
      const next = res.status >= 300 && res.status < 400 ? res.headers.get('location') : null;
      if (!next) break;
      url = new URL(next, url).toString();
      res = null;
    }
    if (!res) throw new Error('Redirecionamentos demais');
    if (!res.ok) throw new Error(`Download falhou (HTTP ${res.status})`);
    const len = Number(res.headers.get('content-length') ?? 0);
    if (len > MAX_DOWNLOAD) throw new Error('Arquivo grande demais');
    // Lê em pedaços e para no teto: resposta sem content-length (chunked) não enche a memória.
    const chunks: Buffer[] = [];
    let total = 0;
    for await (const chunk of res.body as unknown as AsyncIterable<Uint8Array>) {
      total += chunk.length;
      if (total > MAX_DOWNLOAD) throw new Error('Arquivo grande demais');
      chunks.push(Buffer.from(chunk));
    }
    const buffer = Buffer.concat(chunks);
    return { buffer, mimeType: (res.headers.get('content-type') ?? 'application/octet-stream').split(';')[0].trim() };
  }
}
