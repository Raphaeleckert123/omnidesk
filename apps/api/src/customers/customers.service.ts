import { BadRequestException, ConflictException, ForbiddenException, Injectable, NotFoundException } from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { In, IsNull, Repository, type EntityManager } from 'typeorm';
import { AuditService } from '../audit/audit.service.js';
import { blindIndex } from '../common/crypto.js';
import { parseCsv, standardFields } from '../common/csv.js';
import { cleanDocument, formatDocument, maskDocument } from '../common/documents.js';
import { normalizePhone, phoneKey } from '../common/phone.js';
import { isSupervisor, type AuthUser } from '../common/types.js';
import { AuditLog, Contact, Conversation, Customer, CustomFieldDef, Tag } from '../entities/index.js';
import type { TagScope } from '../entities/tag.entity.js';

export interface CustomerInput {
  name?: string;
  document?: string | null;
  phone?: string | null;
  tagIds?: string[];
  optOut?: boolean;
  customFields?: Record<string, unknown>;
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
    @InjectRepository(CustomFieldDef) private readonly fieldDefs: Repository<CustomFieldDef>,
    @InjectRepository(AuditLog) private readonly auditLogs: Repository<AuditLog>,
  ) {}

  view(c: Customer, user: AuthUser | null, extra: Record<string, unknown> = {}) {
    // A API pública (chave de API) nunca devolve o documento completo, mesmo com permissão de escrita.
    const full = !user || (isSupervisor(user) && !user.apiKey);
    return {
      id: c.id, name: c.name, phone: c.phone, tagIds: c.tagIds ?? [], optOut: c.optOut, customFields: c.customFields ?? {},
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
    if (dto.customFields !== undefined) patch.customFields = await this.validFields(tenantId, dto.customFields, current?.customFields);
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

  // ---------------- Campos personalizados ----------------

  listFieldDefs(tenantId: string) {
    return this.fieldDefs.find({ where: { tenantId }, order: { position: 'ASC', label: 'ASC' } });
  }

  /** Valida os valores contra as definições; valor vazio apaga o campo; chaves desconhecidas são recusadas. */
  private async validFields(tenantId: string, input: Record<string, unknown>, current: Record<string, string | number> = {}) {
    const defs = new Map((await this.listFieldDefs(tenantId)).map((d) => [d.key, d]));
    const out: Record<string, string | number> = { ...current };
    for (const [key, raw] of Object.entries(input ?? {})) {
      const def = defs.get(key);
      if (!def) throw new BadRequestException(`Campo personalizado desconhecido: ${key.slice(0, 40)}`);
      const v = raw == null ? '' : String(raw).trim();
      if (!v) { delete out[key]; continue; }
      if (v.length > 300) throw new BadRequestException(`"${def.label}": valor longo demais`);
      if (def.type === 'number') {
        const n = Number(v.replace(',', '.'));
        if (!Number.isFinite(n)) throw new BadRequestException(`"${def.label}": informe um número`);
        out[key] = n;
      } else if (def.type === 'date') {
        if (!/^\d{4}-\d{2}-\d{2}$/.test(v) || Number.isNaN(Date.parse(v))) throw new BadRequestException(`"${def.label}": use a data no formato AAAA-MM-DD`);
        out[key] = v;
      } else if (def.type === 'select') {
        if (!def.options.includes(v)) throw new BadRequestException(`"${def.label}": opção inválida`);
        out[key] = v;
      } else out[key] = v;
    }
    return out;
  }

  async createFieldDef(user: AuthUser, dto: { label: string; type: CustomFieldDef['type']; options?: string[] }) {
    const label = dto.label.trim().slice(0, 60);
    if (!label) throw new BadRequestException('Informe o nome do campo');
    const key = label.normalize('NFD').replace(/[\u0300-\u036f]/g, '').toLowerCase().replace(/[^a-z0-9]+/g, '_').replace(/^_|_$/g, '').slice(0, 40);
    if (!key) throw new BadRequestException('Nome inválido');
    if (await this.fieldDefs.existsBy({ tenantId: user.tenantId, key })) throw new ConflictException('Já existe um campo com este nome');
    if ((await this.fieldDefs.countBy({ tenantId: user.tenantId })) >= 40) throw new ConflictException('Limite de 40 campos');
    const options = dto.type === 'select' ? [...new Set((dto.options ?? []).map((o) => o.trim()).filter(Boolean))].slice(0, 50) : [];
    if (dto.type === 'select' && !options.length) throw new BadRequestException('Informe as opções da lista');
    const def = await this.fieldDefs.save(this.fieldDefs.create({ tenantId: user.tenantId, key, label, type: dto.type, options, position: await this.fieldDefs.countBy({ tenantId: user.tenantId }) }));
    await this.audit.log({ tenantId: user.tenantId, userId: user.id, action: 'customer_field.create', entity: 'customer_field', entityId: def.id, meta: { key } });
    return def;
  }

  async removeFieldDef(user: AuthUser, id: string) {
    const def = await this.fieldDefs.findOneBy({ id, tenantId: user.tenantId });
    if (!def) throw new NotFoundException('Campo não encontrado');
    await this.customers.query(`UPDATE customers SET "customFields" = "customFields" - $1 WHERE "tenantId" = $2`, [def.key, user.tenantId]);
    await this.fieldDefs.delete(def.id);
    await this.audit.log({ tenantId: user.tenantId, userId: user.id, action: 'customer_field.delete', entity: 'customer_field', entityId: id, meta: { key: def.key } });
  }

  // ---------------- Duplicados e mesclagem ----------------

  /** Grupos de clientes que parecem ser a mesma pessoa: mesmo telefone ou mesmo nome (sem diferenciar acento/caixa). */
  async duplicates(user: AuthUser) {
    const rows: { reason: string; ids: string[] }[] = await this.customers.query(
      `SELECT 'phone' AS reason, array_agg(id ORDER BY "createdAt") AS ids FROM customers
        WHERE "tenantId" = $1 AND "phoneKey" IS NOT NULL GROUP BY "phoneKey" HAVING count(*) > 1
       UNION ALL
       SELECT 'name', array_agg(id ORDER BY "createdAt") FROM customers
        WHERE "tenantId" = $1 GROUP BY lower(translate(name, 'ÁÀÂÃÉÊÍÓÔÕÚÇáàâãéêíóôõúç', 'AAAAEEIOOOUCaaaaeeiooouc')) HAVING count(*) > 1`, [user.tenantId]);
    const seen = new Set<string>();
    const groups: { reason: string; customers: ReturnType<CustomersService['view']>[] }[] = [];
    for (const r of rows.slice(0, 200)) {
      const key = [...r.ids].sort().join(',');
      if (seen.has(key)) continue;
      seen.add(key);
      const list = await this.customers.find({ where: { tenantId: user.tenantId, id: In(r.ids) }, order: { createdAt: 'ASC' } });
      groups.push({ reason: r.reason, customers: list.map((c) => this.view(c, user)) });
    }
    return groups;
  }

  /** Junta `sourceId` em `targetId`: contatos e histórico passam para o destino; campos vazios do destino são preenchidos. */
  async merge(user: AuthUser, targetId: string, sourceId: string) {
    if (targetId === sourceId) throw new BadRequestException('Escolha dois cadastros diferentes');
    const [target, source] = await Promise.all([
      this.customers.findOneBy({ id: targetId, tenantId: user.tenantId }),
      this.customers.findOneBy({ id: sourceId, tenantId: user.tenantId }),
    ]);
    if (!target || !source) throw new NotFoundException('Cliente não encontrado');
    await this.customers.manager.transaction(async (em) => {
      const patch: Partial<Customer> = {
        tagIds: [...new Set([...(target.tagIds ?? []), ...(source.tagIds ?? [])])],
        customFields: { ...(source.customFields ?? {}), ...(target.customFields ?? {}) },
        optOut: target.optOut || source.optOut,
      };
      if (!target.document && source.document) { patch.document = source.document; patch.documentHash = source.documentHash; }
      if (!target.phone && source.phone) { patch.phone = source.phone; patch.phoneKey = source.phoneKey; }
      await em.query(`UPDATE contacts SET "customerId" = $1 WHERE "tenantId" = $3 AND "customerId" = $2`, [target.id, source.id, user.tenantId]);
      await em.query(`UPDATE campaign_sends SET "customerId" = $1 WHERE "tenantId" = $3 AND "customerId" = $2`, [target.id, source.id, user.tenantId]);
      // O documento é único: libera o do cadastro de origem antes de passá-lo ao destino.
      await em.delete(Customer, { id: source.id });
      await em.update(Customer, target.id, patch);
    });
    await this.audit.log({ tenantId: user.tenantId, userId: user.id, action: 'customer.merge', entity: 'customer', entityId: target.id, meta: { merged: source.id } });
    return this.get(user, target.id);
  }

  // ---------------- Linha do tempo ----------------

  /** Histórico do relacionamento: atendimentos (por todos os canais) e alterações no cadastro, do mais recente ao mais antigo. */
  async timeline(user: AuthUser, id: string) {
    const c = await this.customers.findOneBy({ id, tenantId: user.tenantId });
    if (!c) throw new NotFoundException('Cliente não encontrado');
    const convs: { id: string; number: number; status: string; channelType: string; createdAt: Date; closedAt: Date | null }[] = await this.conversations.query(
      `SELECT c.id, c.number, c.status, ct."channelType", c."createdAt", c."closedAt"
         FROM conversations c JOIN contacts ct ON ct.id = c."contactId"
        WHERE c."tenantId" = $1 AND ct."customerId" = $2 ORDER BY c."createdAt" DESC LIMIT 100`, [user.tenantId, id]);
    const logs = await this.auditLogs.find({ where: { tenantId: user.tenantId, entity: 'customer', entityId: id }, order: { createdAt: 'DESC' }, take: 100 });
    const events = [
      ...convs.map((x) => ({ type: 'conversation' as const, at: x.createdAt, conversationId: x.id, number: x.number, status: x.status, channelType: x.channelType, closedAt: x.closedAt })),
      ...logs.map((l) => ({ type: 'record' as const, at: l.createdAt, action: l.action })),
    ];
    return events.sort((a, b) => +new Date(b.at) - +new Date(a.at));
  }

  // ---------------- Exportação ----------------

  async exportCsv(user: AuthUser) {
    const defs = await this.listFieldDefs(user.tenantId);
    const rows = await this.customers.find({ where: { tenantId: user.tenantId }, order: { name: 'ASC' }, take: 50_000 });
    const cell = (v: unknown) => {
      let s = v == null ? '' : String(v);
      if (/^[=+\-@\t\r]/.test(s)) s = `'${s}`;
      return /[;"\n\r]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
    };
    const head = ['nome', 'documento', 'telefone', 'nao_receber_campanhas', 'cadastro', ...defs.map((d) => d.label)];
    const lines = [head.map(cell).join(';')];
    for (const r of rows) {
      lines.push([r.name, formatDocument(r.document), r.phone, r.optOut ? 'sim' : 'nao', r.createdAt.toISOString().slice(0, 10), ...defs.map((d) => r.customFields?.[d.key] ?? '')].map(cell).join(';'));
    }
    await this.audit.log({ tenantId: user.tenantId, userId: user.id, action: 'customer.export', entity: 'customer', meta: { count: rows.length } });
    return '\ufeff' + lines.join('\r\n') + '\r\n';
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
