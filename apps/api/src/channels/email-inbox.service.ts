import { Injectable, Logger, OnModuleDestroy, OnModuleInit } from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { simpleParser, type ParsedMail } from 'mailparser';
import { Repository } from 'typeorm';
import { RedisService } from '../common/redis.service.js';
import { ConversationsService } from '../conversations/conversations.service.js';
import { Channel, Contact, Message } from '../entities/index.js';
import type { EmailSettings } from '../entities/channel.entity.js';
import { upsertContact } from './channel-common.js';
import { EmailService, isReply, stripQuoted } from './email.service.js';
import { TenantStatusService } from '../common/tenant-status.service.js';

const POLL_MS = Math.max(1_000, Number(process.env.EMAIL_POLL_MS) || 60_000);
/** E-mails lidos por canal a cada rodada (o resto fica para a próxima). */
const BATCH = 25;
const MAX_MAIL_BYTES = 30 * 1024 * 1024;

/** Lê as caixas de e-mail (IMAP) e transforma cada e-mail em mensagem de atendimento. */
@Injectable()
export class EmailInboxService implements OnModuleInit, OnModuleDestroy {
  private readonly logger = new Logger(EmailInboxService.name);
  private timer: NodeJS.Timeout | null = null;
  private running = false;

  constructor(
    private readonly email: EmailService,
    private readonly redis: RedisService,
    private readonly conversations: ConversationsService,
    private readonly tenantStatus: TenantStatusService,
    @InjectRepository(Channel) private readonly channels: Repository<Channel>,
    @InjectRepository(Contact) private readonly contacts: Repository<Contact>,
    @InjectRepository(Message) private readonly messages: Repository<Message>,
  ) {}

  onModuleInit() {
    this.timer = setInterval(() => void this.tick(), POLL_MS);
  }

  onModuleDestroy() {
    if (this.timer) clearInterval(this.timer);
  }

  async tick() {
    if (this.running) return;
    this.running = true;
    try {
      const list = await this.channels.findBy({ type: 'email', active: true });
      for (const ch of list) {
        // Empresa suspensa: a caixa nem é lida, para os e-mails continuarem não lidos até reativar.
        if (await this.tenantStatus.isSuspended(ch.tenantId)) continue;
        // Várias instâncias da API: só uma lê cada caixa por vez.
        if (!(await this.redis.once(`email:poll:${ch.id}`, Math.ceil(POLL_MS / 1000)))) continue;
        await this.poll(ch.id).catch((err: Error) => this.logger.warn(`E-mail (${ch.name}): ${err.message}`));
      }
    } finally {
      this.running = false;
    }
  }

  /** Lê os e-mails não lidos, cria/continua os atendimentos e marca como lidos. */
  async poll(channelId: string) {
    const { channel, s, password } = await this.email.load(channelId);
    const client = this.email.imap(s, password);
    client.on('error', (err: Error) => this.logger.warn(`IMAP (${channel.name}): ${err.message}`));
    await client.connect();
    try {
      const lock = await client.getMailboxLock(s.folder || 'INBOX');
      try {
        const uids = ((await client.search({ seen: false }, { uid: true })) || []).slice(0, BATCH);
        for (const uid of uids) {
          const msg = await client.fetchOne(String(uid), { source: true, size: true }, { uid: true });
          if (msg && msg.source && (msg.size ?? 0) <= MAX_MAIL_BYTES) {
            try {
              await this.handle(channel, s, await simpleParser(msg.source));
            } catch (err) {
              this.logger.error(`Erro ao processar e-mail (${channel.name}): ${(err as Error).message}`);
            }
          }
          await client.messageFlagsAdd(String(uid), ['\\Seen'], { uid: true });
        }
      } finally {
        lock.release();
      }
    } finally {
      await client.logout().catch(() => undefined);
    }
  }

  private async handle(channel: Channel, s: EmailSettings, mail: ParsedMail) {
    const from = mail.from?.value?.[0];
    const address = from?.address?.toLowerCase().trim();
    if (!address || address === s.address!.toLowerCase()) return;
    // Respostas automáticas, avisos de entrega e listas: não abrem atendimento (evita loop de "fora do escritório").
    const h = mail.headers;
    const auto = String(h.get('auto-submitted') ?? 'no').toLowerCase();
    const prec = String(h.get('precedence') ?? '').toLowerCase();
    if (auto !== 'no' || ['bulk', 'junk', 'list', 'auto_reply'].includes(prec) || h.has('x-autoreply') || h.has('x-autorespond') || h.has('list-id')
      || /^(mailer-daemon|postmaster|no-?reply)@/.test(address)) return;

    const messageId = (mail.messageId ?? `<${Date.now()}.${Math.random().toString(36).slice(2)}@omnidesk>`).slice(0, 200);
    if (await this.messages.existsBy({ tenantId: channel.tenantId, externalId: messageId })) return;

    const contact = await upsertContact(this.contacts, channel, 'email', address, { name: from?.name?.trim() || address, email: address });
    const subject = (mail.subject ?? '').trim().slice(0, 200);
    let text = stripQuoted(mail.text ?? (typeof mail.html === 'string' ? mail.html.replace(/<[^>]+>/g, ' ') : ''));
    if (subject && !isReply(subject)) text = `Assunto: ${subject}\n\n${text}`;
    const refs = Array.isArray(mail.references) ? mail.references : mail.references ? [mail.references] : [];
    const meta = { email: { subject, messageId, references: [...refs.slice(-10), messageId] } };

    const files = (mail.attachments ?? []).filter((a) => a.contentDisposition !== 'inline' || !a.cid).slice(0, 10);
    await this.conversations.handleInbound({ channel, contact, body: (text || (files.length ? '' : '[e-mail sem texto]')).slice(0, 8000), externalId: messageId, meta,
      attachment: files[0] ? { buffer: files[0].content, mimeType: files[0].contentType, fileName: files[0].filename ?? 'anexo' } : null });
    for (const [i, a] of files.slice(1).entries()) {
      await this.conversations.handleInbound({ channel, contact, body: '', externalId: `${messageId}#${i + 1}`.slice(0, 200), meta,
        attachment: { buffer: a.content, mimeType: a.contentType, fileName: a.filename ?? 'anexo' } });
    }
  }

}
