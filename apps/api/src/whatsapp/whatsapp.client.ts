import { BadRequestException, Injectable } from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { Repository } from 'typeorm';
import { decrypt } from '../common/crypto.js';
import { whatsappVariants } from '../common/phone.js';
import { sel } from '../common/types.js';
import { Channel } from '../entities/index.js';

export interface WhatsAppSecrets {
  accessToken?: string;
  appSecret?: string;
  verifyToken?: string;
}

export interface WaTemplate {
  name: string;
  language: string;
  status: string;
  category: string;
  components: { type: string; format?: string; text?: string }[];
}

export const API_VERSION = process.env.WHATSAPP_API_VERSION ?? 'v23.0';
// Pode ser trocado em testes por um servidor simulado.
export const GRAPH_URL = (process.env.WHATSAPP_GRAPH_URL ?? 'https://graph.facebook.com').replace(/\/$/, '');
/** Domínios de onde a Meta entrega as mídias (além do próprio endereço configurado da Graph API). */
const META_MEDIA_DOMAINS = ['fbsbx.com', 'facebook.com', 'fbcdn.net', 'whatsapp.net'];
function isMetaMediaUrl(url: string) {
  let u: URL;
  try { u = new URL(url); } catch { return false; }
  if (u.origin === new URL(GRAPH_URL).origin) return true;
  return u.protocol === 'https:' && META_MEDIA_DOMAINS.some((d) => u.hostname === d || u.hostname.endsWith(`.${d}`));
}
const MAX_DOWNLOAD = 25 * 1024 * 1024;

/** Cliente da WhatsApp Cloud API (oficial da Meta). */
@Injectable()
export class WhatsAppClient {
  private readonly templateCache = new Map<string, { at: number; list: WaTemplate[] }>();

  constructor(@InjectRepository(Channel) private readonly channels: Repository<Channel>) {}

  async secretsOf(channelId: string): Promise<{ channel: Channel; secrets: WhatsAppSecrets }> {
    const channel = await this.channels.findOneOrFail({
      where: { id: channelId },
      select: sel<Channel>('id', 'tenantId', 'type', 'name', 'active', 'publicKey', 'settings', 'secrets'),
    });
    return { channel, secrets: channel.secrets ? JSON.parse(decrypt(channel.secrets)) : {} };
  }

  private async creds(channelId: string) {
    const { channel, secrets } = await this.secretsOf(channelId);
    const phoneNumberId = channel.settings?.phoneNumberId;
    if (!phoneNumberId || !secrets.accessToken) throw new Error('Canal WhatsApp sem phoneNumberId ou accessToken');
    return { channel, phoneNumberId, token: secrets.accessToken };
  }

  async graph<T>(token: string, path: string, init: RequestInit = {}): Promise<T> {
    const res = await fetch(`${GRAPH_URL}/${API_VERSION}/${path}`, {
      ...init,
      headers: { Authorization: `Bearer ${token}`, ...(init.body && !(init.body instanceof FormData) ? { 'Content-Type': 'application/json' } : {}), ...init.headers },
      signal: AbortSignal.timeout(20_000),
    });
    const data = (await res.json().catch(() => ({}))) as T & { error?: { message?: string } };
    if (!res.ok) throw new Error(data.error?.message ?? `HTTP ${res.status}`);
    return data;
  }

  /**
   * Chamadas (Calling API): pre_accept / accept / reject / terminate. `answerSdp` é a resposta SDP do navegador do atendente.
   * Docs: https://developers.facebook.com/docs/whatsapp/cloud-api/calling
   */
  async callAction(channelId: string, callId: string, action: 'pre_accept' | 'accept' | 'reject' | 'terminate', answerSdp?: string) {
    const { phoneNumberId, token } = await this.creds(channelId);
    return this.graph<{ success?: boolean }>(token, `${encodeURIComponent(phoneNumberId)}/calls`, {
      method: 'POST',
      body: JSON.stringify({
        messaging_product: 'whatsapp', call_id: callId, action,
        ...(answerSdp ? { session: { sdp_type: 'answer', sdp: answerSdp } } : {}),
      }),
    });
  }

  /** Liga ou desliga o recebimento de chamadas no número (configuração `calling` do número na Meta). */
  async setCalling(channelId: string, enabled: boolean) {
    const { phoneNumberId, token } = await this.creds(channelId);
    return this.graph<{ success?: boolean }>(token, `${encodeURIComponent(phoneNumberId)}/settings`, {
      method: 'POST', body: JSON.stringify({ calling: { status: enabled ? 'ENABLED' : 'DISABLED' } }),
    });
  }

  async getCalling(channelId: string) {
    const { phoneNumberId, token } = await this.creds(channelId);
    return this.graph<{ calling?: { status?: string } }>(token, `${encodeURIComponent(phoneNumberId)}/settings`);
  }

  /** Envia qualquer tipo de mensagem e devolve o ID no WhatsApp (wamid). */
  async send(channelId: string, to: string, message: Record<string, unknown>): Promise<string> {
    const { phoneNumberId, token } = await this.creds(channelId);
    const post = (number: string) => this.graph<{ messages?: { id: string }[] }>(token, `${encodeURIComponent(phoneNumberId)}/messages`, {
      method: 'POST',
      body: JSON.stringify({ messaging_product: 'whatsapp', recipient_type: 'individual', to: number, ...message }),
    });
    // Número de teste da Meta: a lista de destinatários guarda o celular com o 9, mas as mensagens chegam sem ele.
    const other = whatsappVariants(to)[1];
    const data = await post(to).catch((err: Error) => {
      if (other && err.message.includes('#131030')) return post(other);
      throw err;
    });
    const id = data.messages?.[0]?.id;
    if (!id) throw new Error('Resposta da Meta sem ID da mensagem');
    return id;
  }

  sendText(channelId: string, to: string, body: string) {
    return this.send(channelId, to, { type: 'text', text: { preview_url: false, body } });
  }

  /** Sobe o arquivo para a Meta e envia como imagem, áudio, vídeo ou documento. */
  async sendMedia(channelId: string, to: string, kind: 'image' | 'audio' | 'video' | 'document', file: { buffer: Buffer; mimeType: string; fileName: string }, caption?: string) {
    const { phoneNumberId, token } = await this.creds(channelId);
    const form = new FormData();
    form.append('messaging_product', 'whatsapp');
    form.append('type', file.mimeType);
    form.append('file', new Blob([new Uint8Array(file.buffer)], { type: file.mimeType }), file.fileName);
    const uploaded = await this.graph<{ id: string }>(token, `${encodeURIComponent(phoneNumberId)}/media`, { method: 'POST', body: form });

    const payload: Record<string, unknown> = { id: uploaded.id };
    if (caption && kind !== 'audio') payload.caption = caption;
    if (kind === 'document') payload.filename = file.fileName;
    return this.send(channelId, to, { type: kind, [kind]: payload });
  }

  /** Baixa uma mídia recebida (a Meta entrega só o ID; o link de download expira em minutos). */
  async downloadMedia(channelId: string, mediaId: string): Promise<{ buffer: Buffer; mimeType: string }> {
    const { token } = await this.creds(channelId);
    const meta = await this.graph<{ url: string; mime_type: string; file_size?: number }>(token, encodeURIComponent(mediaId));
    if (meta.file_size && meta.file_size > MAX_DOWNLOAD) throw new Error('Mídia grande demais');
    // O token vai junto no download: só para endereços da Meta, nunca para outro que venha na resposta.
    if (!isMetaMediaUrl(meta.url)) throw new Error(`Link da mídia fora dos endereços da Meta: ${String(meta.url).slice(0, 100)}`);
    const res = await fetch(meta.url, { headers: { Authorization: `Bearer ${token}` }, signal: AbortSignal.timeout(60_000) });
    if (!res.ok) throw new Error(`Download da mídia falhou (HTTP ${res.status})`);
    const buffer = Buffer.from(await res.arrayBuffer());
    if (buffer.length > MAX_DOWNLOAD) throw new Error('Mídia grande demais');
    return { buffer, mimeType: meta.mime_type };
  }

  /** Templates aprovados da conta (cache de 5 minutos). */
  async listTemplates(channelId: string, fresh = false): Promise<WaTemplate[]> {
    const cached = this.templateCache.get(channelId);
    if (!fresh && cached && Date.now() - cached.at < 300_000) return cached.list;
    const { channel, secrets } = await this.secretsOf(channelId);
    if (!channel.settings?.wabaId || !secrets.accessToken) {
      throw new BadRequestException('Configure o ID da conta do WhatsApp Business (WABA) e o access token do canal');
    }
    const data = await this.graph<{ data: WaTemplate[] }>(
      secrets.accessToken,
      `${encodeURIComponent(channel.settings.wabaId)}/message_templates?fields=name,language,status,category,components&limit=200`,
    ).catch((err: Error) => { throw new BadRequestException(`Não foi possível buscar os templates na Meta: ${err.message}`); });
    const list = (data.data ?? []).filter((t) => t.status === 'APPROVED');
    this.templateCache.set(channelId, { at: Date.now(), list });
    return list;
  }
}

/** Monta o texto de exibição de um template preenchendo {{1}}, {{2}}... */
export function renderTemplate(t: WaTemplate, variables: string[]): string {
  const body = t.components.find((c) => c.type === 'BODY')?.text ?? t.name;
  return body.replace(/\{\{(\d+)\}\}/g, (_, n: string) => variables[Number(n) - 1] ?? `{{${n}}}`);
}

export function templateVariableCount(t: WaTemplate): number {
  const body = t.components.find((c) => c.type === 'BODY')?.text ?? '';
  const nums = [...body.matchAll(/\{\{(\d+)\}\}/g)].map((m) => Number(m[1]));
  return nums.length ? Math.max(...nums) : 0;
}
