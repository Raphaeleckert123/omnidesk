import { BadRequestException, Injectable, NotFoundException } from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { Repository, type SelectQueryBuilder } from 'typeorm';
import { AuditService } from '../audit/audit.service.js';
import { openText } from '../common/crypto.js';
import { isSupervisor, type AuthUser } from '../common/types.js';
import { Contact, Conversation, Message } from '../entities/index.js';
import { protocolOf, toView, withViewJoins } from './conversation-view.js';
import { ConversationsService } from './conversations.service.js';
import type { HistoryMessagesQuery, HistorySearchQuery } from './conversations.dto.js';
import { MessagingService } from './messaging.service.js';

const LIST_PAGE = 20;
const MESSAGES_PAGE = 60;
/** Mensagens lidas do banco por vez, e no máximo por pedido: o texto é cifrado, então a busca decifra uma a uma. */
const SEARCH_BATCH = 500;
const SEARCH_MAX_SCAN = 5_000;
const SEARCH_MAX_HITS = 30;

interface Scope { conv: Conversation; customerId: string | null; full: boolean }

/** Sem acento e em minúsculas. */
export const fold = (s: string) => s.normalize('NFD').replace(/\p{M}+/gu, '').toLowerCase();

/** Só dígitos e pontuação de número ("123.456-7", "(11) 9 8888-7777")? Então procura pelos dígitos, com ou sem pontuação. */
const digitsQuery = (q: string) => (/^[\d\s.,\-/()+]+$/.test(q) && q.replace(/\D/g, '').length >= 4 ? q.replace(/\D/g, '') : null);

/** Trecho em volta da palavra achada, com a posição no texto original (com acentos). */
export function snippet(text: string, q: string): { pre: string; hit: string; post: string } | null {
  const chars = [...text.normalize('NFC')];
  let plain = '';
  const at: number[] = []; // posição de cada caractere de "plain" em "chars"
  const digits = digitsQuery(q);
  chars.forEach((c, i) => {
    // Número: a pontuação entre dois dígitos não conta ("529.982" = "529982").
    if (digits && /[\s.,\-/()]/.test(c) && /\d$/.test(plain)) return;
    const f = fold(c);
    plain += f;
    for (let k = 0; k < f.length; k++) at.push(i);
  });
  const term = digits ?? fold(q).split(/\s+/).filter(Boolean)[0];
  const pos = plain.indexOf(digits ?? fold(q));
  const start = pos >= 0 ? pos : plain.indexOf(term);
  if (start < 0) return null;
  const len = pos >= 0 ? (digits ?? fold(q)).length : term.length;
  const a = at[start], b = at[start + len - 1] + 1;
  const from = Math.max(0, a - 60), to = Math.min(chars.length, b + 100);
  return {
    pre: (from > 0 ? '…' : '') + chars.slice(from, a).join(''), hit: chars.slice(a, b).join(''), post: chars.slice(b, to).join('') + (to < chars.length ? '…' : ''),
  };
}

/** O texto tem todas as palavras procuradas (ou o número)? */
export function matcher(q: string): (text: string) => boolean {
  const digits = digitsQuery(q);
  if (digits) return (t) => t.replace(/(?<=\d)[\s.,\-/()]+/g, '').includes(digits);
  const terms = [...new Set(fold(q).split(/\s+/).filter(Boolean))].slice(0, 8);
  return (t) => { const f = fold(t); return terms.every((x) => f.includes(x)); };
}

/**
 * Histórico do cliente dentro de um atendimento: lista, lê e pesquisa tudo o que ele já falou com a empresa, em qualquer canal.
 * O acesso vem do atendimento atual: quem não pode abrir o atual não vê o histórico, e só entra no histórico deste cliente.
 */
@Injectable()
export class HistoryService {
  constructor(
    private readonly svc: ConversationsService,
    private readonly messaging: MessagingService,
    private readonly audit: AuditService,
    @InjectRepository(Conversation) private readonly conversations: Repository<Conversation>,
    @InjectRepository(Message) private readonly messages: Repository<Message>,
    @InjectRepository(Contact) private readonly contacts: Repository<Contact>,
  ) {}

  private async scope(user: AuthUser, id: string): Promise<Scope> {
    const conv = await this.svc.findAccessible(user, id);
    const contact = await this.contacts.findOneBy({ id: conv.contactId, tenantId: user.tenantId });
    return { conv, customerId: contact?.customerId ?? null, full: isSupervisor(user) || !!user.permissions?.includes('history.read') };
  }

  /** Com cliente cadastrado, junta todos os contatos dele (WhatsApp, chat, telefone...); sem cadastro, só o contato. */
  private ofCustomer<T extends SelectQueryBuilder<any>>(qb: T, s: Scope, user: AuthUser): T {
    qb.andWhere('c.tenantId = :tid', { tid: user.tenantId });
    return s.customerId ? qb.andWhere('ct.customerId = :cust', { cust: s.customerId }) : qb.andWhere('c.contactId = :cid', { cid: s.conv.contactId });
  }

  /** Atendimentos anteriores, do mais novo ao mais antigo (20 por vez; `before` = data do último recebido). */
  async list(user: AuthUser, id: string, before?: string) {
    const s = await this.scope(user, id);
    const qb = this.ofCustomer(withViewJoins(this.conversations.createQueryBuilder('c')).where('c.id <> :id', { id: s.conv.id }), s, user);
    if (before) qb.andWhere("date_trunc('milliseconds', c.createdAt) < :before", { before: new Date(before) });
    const raws = await qb.orderBy('c.createdAt', 'DESC').limit(LIST_PAGE).getRawMany();
    return raws.map((raw) => {
      const v = toView(raw);
      const canOpen = s.full || v.assignedUser?.id === user.id;
      // Sem permissão de ler o histórico: mostra que o atendimento existiu, sem o conteúdo.
      return canOpen ? { ...v, canOpen } : { ...v, canOpen, lastMessagePreview: null, aiInsights: null, csat: v.csat && { ...v.csat, comment: null } };
    });
  }

  /** Mensagens de um atendimento anterior: as últimas, ou em volta / antes / depois de uma mensagem. */
  async read(user: AuthUser, id: string, otherId: string, q: HistoryMessagesQuery) {
    const s = await this.scope(user, id);
    const raw = await this.ofCustomer(withViewJoins(this.conversations.createQueryBuilder('c')).where('c.id = :other', { other: otherId }), s, user).getRawOne();
    if (!raw || !(s.full || raw.c_assignedUserId === user.id || otherId === s.conv.id)) throw new NotFoundException('Atendimento não encontrado');
    const page = async (op: '<' | '<=' | '>' | null, ref: string | undefined, take: number) => {
      const qb = this.messages.createQueryBuilder('m').where('m.conversationId = :conv AND m.tenantId = :tid', { conv: otherId, tid: user.tenantId });
      if (op) qb.andWhere(`(m.createdAt, m.id) ${op} (SELECT r."createdAt", r.id FROM messages r WHERE r.id = :ref AND r."conversationId" = :conv)`, { ref });
      const dir = op === '>' ? 'ASC' : 'DESC';
      const rows = await qb.orderBy('m.createdAt', dir).addOrderBy('m.id', dir).take(take + 1).getMany();
      const more = rows.length > take;
      if (more) rows.pop();
      return { rows: op === '>' ? rows : rows.reverse(), more };
    };
    let rows: Message[], hasBefore: boolean | null = null, hasAfter: boolean | null = null;
    if (q.around) {
      const [a, b] = await Promise.all([page('<=', q.around, MESSAGES_PAGE / 2), page('>', q.around, MESSAGES_PAGE / 2)]);
      rows = [...a.rows, ...b.rows]; hasBefore = a.more; hasAfter = b.more;
    } else if (q.after) {
      const p = await page('>', q.after, MESSAGES_PAGE); rows = p.rows; hasAfter = p.more;
    } else if (q.before) {
      const p = await page('<', q.before, MESSAGES_PAGE); rows = p.rows; hasBefore = p.more;
    } else {
      const p = await page(null, undefined, MESSAGES_PAGE); rows = p.rows; hasBefore = p.more; hasAfter = false;
    }
    if (!q.before && !q.after && otherId !== s.conv.id && !isSupervisor(user) && raw.c_assignedUserId !== user.id) {
      await this.audit.log({ tenantId: user.tenantId, userId: user.id, action: 'history.read', entity: 'conversation', entityId: otherId, meta: { from: s.conv.id } });
    }
    return { conversation: toView(raw), messages: await this.messaging.present(rows), hasBefore, hasAfter };
  }

  /**
   * Procura um texto em todas as conversas do cliente: mensagens, transcrições de áudio e de ligações e nomes de arquivos.
   * Vai do mais novo ao mais antigo, em partes: `next` continua de onde parou (nulo = chegou ao começo).
   */
  async search(user: AuthUser, id: string, q: HistorySearchQuery) {
    const s = await this.scope(user, id);
    let cursor = q.cursor ? parseCursor(q.cursor) : null;
    const hits = matcher(q.q);
    const items: Record<string, unknown>[] = [];
    let scanned = 0, done = false;
    while (!done && scanned < SEARCH_MAX_SCAN && items.length < SEARCH_MAX_HITS) {
      const qb = this.ofCustomer(
        this.messages.createQueryBuilder('m').innerJoin('conversations', 'c', 'c.id = m.conversationId').innerJoin('contacts', 'ct', 'ct.id = c.contactId')
          .innerJoin('channels', 'ch', 'ch.id = c.channelId').leftJoin('media', 'md', 'md.id = m.mediaId')
          .select(['m.id AS id', 'm.conversationId AS conv', 'm.senderType AS sender', 'm.senderName AS name', 'm.body AS body', 'm.internal AS internal', 'm.createdAt AS at',
            'c.number AS number', 'c.createdAt AS opened', 'ch.type AS channel', 'md.fileName AS file', 'md.mimeType AS mime', 'md.transcript AS transcript'])
          .addSelect(`to_char(m."createdAt" AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"')`, 'cur')
          .where('m.tenantId = :tid', { tid: user.tenantId }), s, user);
      if (!s.full) qb.andWhere('(c.assignedUserId = :me OR c.id = :cur)', { me: user.id, cur: s.conv.id });
      if (cursor) qb.andWhere('(m.createdAt, m.id) < (:ca::timestamptz, :ci::uuid)', { ca: cursor.at, ci: cursor.id });
      const rows = await qb.orderBy('m.createdAt', 'DESC').addOrderBy('m.id', 'DESC').limit(SEARCH_BATCH).getRawMany();
      done = rows.length < SEARCH_BATCH;
      for (const [i, r] of rows.entries()) {
        scanned++;
        cursor = { at: r.cur, id: r.id };
        const field = ([['text', r.body], ['transcript', r.transcript], ['file', r.file]] as [string, string | null][])
          .map(([where, v]) => ({ where, text: v ? openText(v) : '' })).find((f) => f.text && hits(f.text));
        if (!field) continue;
        items.push({
          messageId: r.id, conversationId: r.conv, protocol: protocolOf({ number: r.number, createdAt: r.opened }), channelType: r.channel, at: r.at, current: r.conv === s.conv.id,
          senderType: r.sender, senderName: r.name, internal: r.internal, audio: !!r.mime?.startsWith('audio/'), where: field.where, ...snippet(field.text, q.q),
        });
        if (items.length >= SEARCH_MAX_HITS) { if (i < rows.length - 1) done = false; break; }
      }
    }
    // O termo não vai para a auditoria (pode ter dado pessoal): fica quem pesquisou e em qual atendimento.
    if (!q.cursor && !isSupervisor(user)) await this.audit.log({ tenantId: user.tenantId, userId: user.id, action: 'history.search', entity: 'conversation', entityId: s.conv.id });
    return { items, next: done || !cursor ? null : `${cursor.at}_${cursor.id}`, searchedUntil: cursor?.at ?? null };
  }
}

function parseCursor(v: string) {
  const m = /^(\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{6}Z)_([0-9a-f-]{36})$/.exec(v);
  if (!m || Number.isNaN(Date.parse(m[1]))) throw new BadRequestException('Continuação da busca inválida');
  return { at: m[1], id: m[2] };
}
