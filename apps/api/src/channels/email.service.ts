import { Injectable } from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { ImapFlow } from 'imapflow';
import nodemailer from 'nodemailer';
import { Repository } from 'typeorm';
import { Channel, Conversation, Message } from '../entities/index.js';
import type { EmailSettings } from '../entities/channel.entity.js';
import { channelWithSecrets } from './channel-common.js';

export interface EmailSecrets {
  /** Senha da caixa (ou senha de app) usada no IMAP e no SMTP. */
  password?: string;
}

const TIMEOUT = 30_000;

/** Tira a citação da mensagem anterior ("Em ... escreveu:", linhas com ">", "-----Mensagem original-----"). */
export function stripQuoted(text: string): string {
  const lines = text.replace(/\r\n/g, '\n').split('\n');
  const out: string[] = [];
  for (let i = 0; i < lines.length; i++) {
    const l = lines[i];
    const joined = `${l} ${lines[i + 1] ?? ''}`;
    if (/^\s*(Em|On|El|Le)\s.+(escreveu|wrote|escribió|a écrit)\s*:\s*$/i.test(l) || /^\s*(Em|On)\s.+(escreveu|wrote)\s*:\s*$/i.test(joined)) break;
    if (/^\s*-{2,}\s*(Mensagem original|Original Message|Mensaje original)\s*-{2,}/i.test(l)) break;
    if (/^_{10,}\s*$/.test(l) && /^(De|From):/i.test(lines[i + 1] ?? '')) break;
    if (/^\s*(De|From):\s.+/i.test(l) && /^\s*(Enviad[oa]|Sent|Data|Date):/i.test(lines[i + 1] ?? '')) break;
    if (/^\s*>/.test(l)) continue;
    out.push(l);
  }
  return out.join('\n').replace(/\n{3,}/g, '\n\n').trim();
}

export const isReply = (subject: string) => /^\s*(re|res|resp|enc|fw|fwd|rv)\s*:/i.test(subject);

/** Canal de e-mail: lê a caixa por IMAP e responde por SMTP, na mesma conversa (Re: e In-Reply-To). */
@Injectable()
export class EmailService {
  constructor(
    @InjectRepository(Channel) private readonly channels: Repository<Channel>,
    @InjectRepository(Message) private readonly messages: Repository<Message>,
  ) {}

  async load(channelId: string) {
    const found = await channelWithSecrets<EmailSecrets>(this.channels, { id: channelId });
    const s = found?.channel.settings?.email;
    if (!found || !s?.address || !s.imapHost || !s.smtpHost || !found.secrets.password) throw new Error('Canal de e-mail incompleto');
    return { channel: found.channel, s, password: found.secrets.password };
  }

  imap(s: EmailSettings, password: string) {
    return new ImapFlow({
      host: s.imapHost!, port: s.imapPort ?? (s.imapSecure === false ? 143 : 993), secure: s.imapSecure !== false,
      auth: { user: s.username || s.address!, pass: password }, logger: false,
      connectionTimeout: TIMEOUT, greetingTimeout: TIMEOUT, socketTimeout: 120_000,
      tls: { rejectUnauthorized: !s.allowSelfSigned },
    });
  }

  private smtp(s: EmailSettings, password: string) {
    const mode = s.smtpSecurity ?? 'tls';
    return nodemailer.createTransport({
      host: s.smtpHost, port: s.smtpPort ?? (mode === 'tls' ? 465 : 587), secure: mode === 'tls', requireTLS: mode === 'starttls', ignoreTLS: mode === 'none',
      auth: { user: s.username || s.address!, pass: password },
      connectionTimeout: TIMEOUT, greetingTimeout: TIMEOUT, socketTimeout: 60_000,
      tls: { rejectUnauthorized: !s.allowSelfSigned },
    });
  }

  /** Testa IMAP e SMTP com os dados salvos (botão "Testar conexão"). */
  async test(channelId: string): Promise<{ imap: string | null; smtp: string | null }> {
    const { s, password } = await this.load(channelId);
    const out: { imap: string | null; smtp: string | null } = { imap: null, smtp: null };
    const client = this.imap(s, password);
    client.on('error', () => undefined);
    try {
      await client.connect();
      await client.mailboxOpen(s.folder || 'INBOX', { readOnly: true });
    } catch (err) {
      out.imap = (err as { responseText?: string }).responseText ?? (err as Error).message;
    } finally {
      await client.logout().catch(() => undefined);
    }
    try {
      await this.smtp(s, password).verify();
    } catch (err) {
      out.smtp = (err as Error).message;
    }
    return out;
  }

  /** Envia um relatório (fora de qualquer conversa) pelo SMTP de um canal de e-mail da empresa. */
  async sendReport(channelId: string, to: string[], subject: string, text: string, file: { name: string; content: string }) {
    const { channel, s, password } = await this.load(channelId);
    await this.smtp(s, password).sendMail({
      from: { name: s.fromName || channel.name, address: s.address! }, to, subject, text,
      attachments: [{ filename: file.name, content: file.content, contentType: 'text/csv; charset=utf-8' }],
      headers: { 'Auto-Submitted': 'auto-generated' },
    });
  }

  /** Envia a resposta do atendente, na mesma conversa de e-mail do cliente. Devolve o Message-ID. */
  async send(conv: Conversation, to: string, m: { body: string; senderName: string | null; attachment?: { buffer: Buffer; mimeType: string; fileName: string } | null }, protocol: string): Promise<string> {
    const { channel, s, password } = await this.load(conv.channelId);
    const last = await this.messages.createQueryBuilder('m')
      .where('m.conversationId = :c AND m.senderType = :t', { c: conv.id, t: 'contact' })
      .andWhere("m.meta ? 'email'")
      .orderBy('m.createdAt', 'DESC').getOne();
    const e = last?.meta?.email as { subject?: string; messageId?: string; references?: string[] } | undefined;
    const subject = e?.subject ? (isReply(e.subject) ? e.subject : `Re: ${e.subject}`) : `Atendimento ${protocol}`;
    const signature = [m.senderName, s.fromName || channel.name].filter(Boolean).join('\n');
    const info = await this.smtp(s, password).sendMail({
      from: { name: s.fromName || channel.name, address: s.address! }, to, subject,
      text: `${m.body}${signature ? `\n\n--\n${signature}` : ''}\n\nProtocolo: ${protocol}`,
      ...(e?.messageId ? { inReplyTo: e.messageId, references: (e.references ?? [e.messageId]).join(' ') } : {}),
      attachments: m.attachment ? [{ filename: m.attachment.fileName, content: m.attachment.buffer, contentType: m.attachment.mimeType }] : [],
      headers: { 'Auto-Submitted': 'no' },
    });
    return (info.messageId ?? '').slice(0, 200);
  }
}
