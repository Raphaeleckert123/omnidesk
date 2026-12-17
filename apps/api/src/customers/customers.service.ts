import { BadRequestException, ConflictException, ForbiddenException, Injectable, NotFoundException } from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { In, IsNull, Repository, type EntityManager } from 'typeorm';
import { AuditService } from '../audit/audit.service.js';
import { blindIndex } from '../common/crypto.js';
import { parseCsv, standardFields } from '../common/csv.js';
import { cleanDocument, formatDocument, maskDocument } from '../common/documents.js';
import { normalizePhone, phoneKey } from '../common/phone.js';
import { isSupervisor, type AuthUser } from '../common/types.js';
import { Contact, Conversation, Customer, Tag } from '../entities/index.js';
import type { TagScope } from '../entities/tag.entity.js';

export interface CustomerInput {
  name?: string;
  document?: string | null;
  phone?: string | null;
  tagIds?: string[];
  optOut?: boolean;
}

export const documentHash = (doc: string) => blindIndex('documento', doc);

@Injectable()
export class CustomersService {
  constructor(
    private readonly audit: AuditService,
    @InjectRepository(Customer) private readonly customers: Repository<Customer>,
    @InjectRepository(Contact) private readonly contacts: Repository<Contact>,
    @InjectRepository(Conversation) private readonly conversations: Repository<Conversation>,
    @InjectRepository(Tag) private readonly tags: Repository<Tag>,
  ) {}

  view(c: Customer, user: AuthUser | null, extra: Record<string, unknown> = {}) {
    const full = !user || isSupervisor(user);
    return {
      id: c.id, name: c.name, phone: c.phone, tagIds: c.tagIds ?? [], optOut: c.optOut,
      document: full ? formatDocument(c.document) : maskDocument(c.document), hasDocument: !!c.document,
      createdAt: c.createdAt, updatedAt: c.updatedAt, ...extra,
    };
  }

  // ---------------- Consulta ----------------

  async list(user: AuthUser, q: { q?: string; tagId?: string; limit?: number; offset?: number }) {
    const limit = Math.min(Math.max(Number(q.limit) || 50, 1), 200);
    const offset = Math.max(Number(q.offset) || 0, 0);
    const qb = this.customers.createQueryBuilder('cu').where('cu.tenantId = :t', { t: user.tenantId });
    const text = (q.q ?? '').trim();
    if (text) {
      const digits = text.replace(/\D/g, '');
      const ors: string[] = ['cu.name ILIKE :like'];
      const params: Record<string, unknown> = { like: `%${text.replace(/[%_\\]/g, '\\$&')}%` };
      if (digits.length === 11 || digits.length === 14) { ors.push('cu.documentHash = :dh'); params.dh = documentHash(digits); }
      if (digits.length >= 4) { ors.push('cu.phone LIKE :ph'); params.ph = `%${digits}%`; const k = phoneKey(digits); if (k) { ors.push('cu.phoneKey = :pk'); params.pk = k; } }
      qb.andWhere(`(${ors.join(' OR ')})`, params);
    }
    if (q.tagId) qb.andWhere(':tag = ANY(cu.tagIds)', { tag: q.tagId });
    const [rows, total] = await qb.orderBy('cu.name', 'ASC').skip(offset).take(limit).getManyAndCount();
    const counts = await this.conversationCounts(user.tenantId, rows.map((r) => r.id));
    return { total, items: rows.map((r) => this.view(r, user, counts.get(r.id) ?? { conversations: 0, lastConversationAt: null })) };
  }

  /** Quantos atendimentos cada cliente já teve (por todos os canais) e quando foi o último. */
  private async conversationCounts(tenantId: string, ids: string[]) {
    const map = new Map<string, { conversations: number; lastConversationAt: Date | null }>();
    if (!ids.length) return map;
    const rows: { id: string; n: string; last: Date | null }[] = await this.conversations.query(
      `SELECT ct."customerId" AS id, count(c.id) AS n, max(c."createdAt") AS last
         FROM contacts ct JOIN conversations c ON c."contactId" = ct.id
        WHERE ct."tenantId" = $1 AND ct."customerId" = ANY($2::uuid[]) GROUP BY ct."customerId"`, [tenantId, ids]);
    for (const r of rows) map.set(r.id, { conversations: Number(r.n), lastConversationAt: r.last });
    return map;
  }

  async get(user: AuthUser, id: string) {
    const c = await this.customers.findOneBy({ id, tenantId: user.tenantId });
    if (!c) throw new NotFoundException('Cliente não encontrado');
    const counts = await this.conversationCounts(user.tenantId, [c.id]);
    const contacts = await this.contacts.find({ where: { tenantId: user.tenantId, customerId: c.id }, order: { createdAt: 'ASC' } });
    return this.view(c, user, {
      ...(counts.get(c.id) ?? { conversations: 0, lastConversationAt: null }),
      contacts: contacts.map((x) => ({ id: x.id, channelType: x.channelType, name: x.name, phone: x.phone, email: x.email })),
    });
  }

  // ---------------- Cadastro ----------------

  private async prepare(tenantId: string, dto: CustomerInput, current?: Customer) {
    const patch: Partial<Customer> = {};
    if (dto.name !== undefined) {
      const name = dto.name.trim().replace(/\s+/g, ' ').slice(0, 120);
      if (!name) throw new BadRequestException('Informe o nome');
      patch.name = name;
    }
    if (dto.document !== undefined) {
      const doc = cleanDocument(dto.document);
      patch.document = doc;
      patch.documentHash = doc ? documentHash(doc) : null;
      if (doc) {
        const other = await this.customers.findOneBy({ tenantId, documentHash: patch.documentHash! });
        if (other && other.id !== current?.id) throw new ConflictException({ message: 'Já existe um cliente com este documento', customerId: other.id });
      }
    }
    if (dto.phone !== undefined) {
      const raw = (dto.phone ?? '').trim();
      const phone = raw ? normalizePhone(raw) : null;
      if (raw && !phone) throw new BadRequestException('Telefone inválido: use DDD + número (ou DDI + DDD + número)');
      patch.phone = phone;
      patch.phoneKey = phoneKey(phone);
    }
    if (dto.tagIds !== undefined) patch.tagIds = await this.validTags(tenantId, dto.tagIds, 'customer');
    if (dto.optOut !== undefined) patch.optOut = !!dto.optOut;
    return patch;
  }

  async create(user: AuthUser, dto: CustomerInput) {
    if (!dto.name?.trim()) throw new BadRequestException('Informe o nome');
    const patch = await this.prepare(user.tenantId, dto);
    const c = await this.customers.save(this.customers.create({ tagIds: [], ...patch, tenantId: user.tenantId }));
    await this.audit.log({ tenantId: user.tenantId, userId: user.id, action: 'customer.create', entity: 'customer', entityId: c.id });
    return this.view(c, user);
  }

  async update(user: AuthUser, id: string, dto: CustomerInput) {
    const c = await this.customers.findOneBy({ id, tenantId: user.tenantId });
    if (!c) throw new NotFoundException('Cliente não encontrado');
    // Atendente vê o documento mascarado: não pode trocá-lo por engano reenviando a máscara.
    if (dto.document !== undefined && /•/.test(dto.document ?? '')) delete dto.document;
    const patch = await this.prepare(user.tenantId, dto, c);
    if (Object.keys(patch).length) await this.customers.update(c.id, patch);
    await this.audit.log({ tenantId: user.tenantId, userId: user.id, action: 'customer.update', entity: 'customer', entityId: c.id, meta: { fields: Object.keys(patch) } });
    return this.get(user, c.id);
  }

  async remove(user: AuthUser, id: string) {
    const c = await this.customers.findOneBy({ id, tenantId: user.tenantId });
    if (!c) throw new NotFoundException('Cliente não encontrado');
    await this.contacts.update({ tenantId: user.tenantId, customerId: c.id }, { customerId: null });
    await this.customers.delete(c.id);
    await this.audit.log({ tenantId: user.tenantId, userId: user.id, action: 'customer.delete', entity: 'customer', entityId: c.id });
  }

  /** Importa (ou atualiza) clientes de uma planilha: cruza pelo documento e, sem documento, pelo telefone. */
  async importCsv(user: AuthUser, csv: string, tagIds: string[] = []) {
    const { rows } = parseCsv(csv, 20_000);
    const tags = await this.validTags(user.tenantId, tagIds, 'customer');
    let created = 0, updated = 0;
    const errors: { line: number; error: string }[] = [];
    for (const [i, row] of rows.entries()) {
      const f = standardFields(row);
      try {
        if (!f.name && !f.phone && !f.document) continue;
        const doc = cleanDocument(f.document);
        const phone = f.phone ? normalizePhone(f.phone) : null;
        if (f.phone && !phone) throw new BadRequestException('telefone inválido');
        if (!doc && !phone) throw new BadRequestException('sem documento nem telefone');
        let c = doc ? await this.customers.findOneBy({ tenantId: user.tenantId, documentHash: documentHash(doc) }) : null;
        if (!c && phone && !doc) c = await this.customers.findOneBy({ tenantId: user.tenantId, phoneKey: phoneKey(phone)!, documentHash: IsNull() });
        if (c) {
          const patch: Partial<Customer> = { tagIds: [...new Set([...(c.tagIds ?? []), ...tags])] };
          if (f.name) patch.name = f.name.slice(0, 120);
          if (phone) { patch.phone = phone; patch.phoneKey = phoneKey(phone); }
          await this.customers.update(c.id, patch);
          updated++;
        } else {
          await this.customers.save(this.customers.create({
            tenantId: user.tenantId, name: (f.name || phone || doc!).slice(0, 120), document: doc, documentHash: doc ? documentHash(doc) : null,
            phone, phoneKey: phoneKey(phone), tagIds: tags,
          }));
          created++;
        }
      } catch (err) {
        if (errors.length < 200) errors.push({ line: i + 2, error: (err as Error).message });
      }
    }
    await this.audit.log({ tenantId: user.tenantId, userId: user.id, action: 'customer.import', entity: 'customer', meta: { created, updated, errors: errors.length } });
    return { created, updated, errors };
  }

  // ---------------- Reconhecimento ----------------

  /** Cliente pelo telefone (só se houver exatamente um com esse número). */
  async byPhone(tenantId: string, phone: string | null | undefined, em?: EntityManager): Promise<Customer | null> {
    const key = phoneKey(phone);
    if (!key) return null;
    const list = await (em?.getRepository(Customer) ?? this.customers).find({ where: { tenantId, phoneKey: key }, take: 2 });
    return list.length === 1 ? list[0]! : null;
  }

  async byDocument(tenantId: string, doc: string, em?: EntityManager): Promise<Customer | null> {
    return (em?.getRepository(Customer) ?? this.customers).findOneBy({ tenantId, documentHash: documentHash(doc) });
  }

  /** Contato novo (ou ainda sem cliente): reconhece pelo telefone. Devolve o cliente vinculado, se houver. */
  async recognize(contact: Contact, em?: EntityManager): Promise<Customer | null> {
    const repo = em?.getRepository(Contact) ?? this.contacts;
    if (contact.customerId) return (em?.getRepository(Customer) ?? this.customers).findOneBy({ id: contact.customerId });
    const phone = contact.phone ?? (contact.channelType === 'whatsapp' ? contact.externalId : null);
    const c = await this.byPhone(contact.tenantId, phone, em);
    if (c) {
      await repo.update(contact.id, { customerId: c.id });
      contact.customerId = c.id;
    }
    return c;
  }

  /** Vincula (ou desvincula) o contato da conversa a um cliente. */
  async linkConversation(user: AuthUser, conv: Conversation, customerId: string | null) {
    if (customerId && !(await this.customers.existsBy({ id: customerId, tenantId: user.tenantId }))) throw new NotFoundException('Cliente não encontrado');
    await this.contacts.update({ id: conv.contactId, tenantId: user.tenantId }, { customerId });
    await this.audit.log({ tenantId: user.tenantId, userId: user.id, action: customerId ? 'customer.link' : 'customer.unlink', entity: 'conversation', entityId: conv.id, meta: { customerId } });
  }

  // ---------------- Etiquetas ----------------

  async validTags(tenantId: string, ids: string[] | undefined, scope: TagScope): Promise<string[]> {
    const unique = [...new Set((ids ?? []).filter((x) => typeof x === 'string'))].slice(0, 30);
    if (!unique.length) return [];
    const found = await this.tags.find({ where: { tenantId, id: In(unique), scope } });
    if (found.length !== unique.length) throw new BadRequestException(scope === 'customer' ? 'Etiqueta de cliente inválida' : 'Etiqueta de atendimento inválida');
    return unique;
  }

  async setConversationTags(user: AuthUser, conv: Conversation, tagIds: string[]) {
    const ids = await this.validTags(user.tenantId, tagIds, 'conversation');
    await this.conversations.update({ id: conv.id, tenantId: user.tenantId }, { tagIds: ids });
    return ids;
  }

  assertCanManage(user: AuthUser) {
    if (!isSupervisor(user)) throw new ForbiddenException('Somente administradores e supervisores');
  }
}
