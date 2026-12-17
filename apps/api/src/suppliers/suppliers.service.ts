import { BadRequestException, ConflictException, Injectable, NotFoundException } from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { Repository } from 'typeorm';
import { AuditService } from '../audit/audit.service.js';
import { cleanDocument, formatDocument, maskDocument } from '../common/documents.js';
import { normalizePhone } from '../common/phone.js';
import { isSupervisor, type AuthUser } from '../common/types.js';
import { documentHash } from '../customers/customers.service.js';
import { Supplier } from '../entities/index.js';

export interface SupplierInput {
  name?: string; tradeName?: string | null; document?: string | null; phone?: string | null; email?: string | null;
  contactName?: string | null; category?: string | null; address?: string | null; notes?: string | null; active?: boolean;
}

const EMAIL = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
const text = (v: string | null | undefined, max: number) => { const t = (v ?? '').trim().replace(/\s+/g, ' ').slice(0, max); return t || null; };

@Injectable()
export class SuppliersService {
  constructor(private readonly audit: AuditService, @InjectRepository(Supplier) private readonly repo: Repository<Supplier>) {}

  /** Documento completo só para supervisores e administradores. */
  view(s: Supplier, user: AuthUser) {
    return {
      id: s.id, name: s.name, tradeName: s.tradeName, phone: s.phone, email: s.email, contactName: s.contactName, category: s.category,
      address: s.address, notes: s.notes, active: s.active, hasDocument: !!s.document,
      document: isSupervisor(user) ? formatDocument(s.document) : maskDocument(s.document), createdAt: s.createdAt, updatedAt: s.updatedAt,
    };
  }

  async list(user: AuthUser, q: { q?: string; category?: string; active?: string; limit?: number; offset?: number }) {
    const limit = Math.min(Math.max(Number(q.limit) || 50, 1), 200);
    const offset = Math.max(Number(q.offset) || 0, 0);
    const qb = this.repo.createQueryBuilder('s').where('s.tenantId = :t', { t: user.tenantId });
    const term = (q.q ?? '').trim();
    if (term) {
      const digits = term.replace(/\D/g, '');
      const ors = ['s.name ILIKE :like', 's.tradeName ILIKE :like', 's.contactName ILIKE :like', 's.email ILIKE :like'];
      const params: Record<string, unknown> = { like: `%${term.replace(/[%_\\]/g, '\\$&')}%` };
      if (digits.length === 11 || digits.length === 14) { ors.push('s.documentHash = :dh'); params.dh = documentHash(digits); }
      if (digits.length >= 4) { ors.push('s.phone LIKE :ph'); params.ph = `%${digits}%`; }
      qb.andWhere(`(${ors.join(' OR ')})`, params);
    }
    if (q.category) qb.andWhere('s.category = :cat', { cat: q.category });
    if (q.active === 'true' || q.active === 'false') qb.andWhere('s.active = :act', { act: q.active === 'true' });
    const [rows, total] = await qb.orderBy('s.name', 'ASC').skip(offset).take(limit).getManyAndCount();
    return { total, items: rows.map((r) => this.view(r, user)) };
  }

  async categories(user: AuthUser) {
    const rows: { category: string }[] = await this.repo.query(
      'SELECT DISTINCT category FROM suppliers WHERE "tenantId" = $1 AND category IS NOT NULL ORDER BY category', [user.tenantId]);
    return rows.map((r) => r.category);
  }

  async get(user: AuthUser, id: string) {
    const s = await this.repo.findOneBy({ id, tenantId: user.tenantId });
    if (!s) throw new NotFoundException('Fornecedor não encontrado');
    return this.view(s, user);
  }

  private async prepare(tenantId: string, dto: SupplierInput, current?: Supplier) {
    const patch: Partial<Supplier> = {};
    if (dto.name !== undefined) {
      const name = text(dto.name, 120);
      if (!name) throw new BadRequestException('Informe o nome do fornecedor');
      patch.name = name;
    }
    if (dto.tradeName !== undefined) patch.tradeName = text(dto.tradeName, 120);
    if (dto.contactName !== undefined) patch.contactName = text(dto.contactName, 120);
    if (dto.category !== undefined) patch.category = text(dto.category, 60);
    if (dto.address !== undefined) patch.address = text(dto.address, 300);
    if (dto.notes !== undefined) patch.notes = (dto.notes ?? '').trim().slice(0, 4000) || null;
    if (dto.active !== undefined) patch.active = !!dto.active;
    if (dto.email !== undefined) {
      const email = text(dto.email, 160)?.toLowerCase() ?? null;
      if (email && !EMAIL.test(email)) throw new BadRequestException('E-mail inválido');
      patch.email = email;
    }
    if (dto.phone !== undefined) {
      const raw = (dto.phone ?? '').trim();
      const phone = raw ? normalizePhone(raw) : null;
      if (raw && !phone) throw new BadRequestException('Telefone inválido: use DDD + número (ou DDI + DDD + número)');
      patch.phone = phone;
    }
    if (dto.document !== undefined) {
      const doc = cleanDocument(dto.document);
      patch.document = doc;
      patch.documentHash = doc ? documentHash(doc) : null;
      if (doc) {
        const other = await this.repo.findOneBy({ tenantId, documentHash: patch.documentHash! });
        if (other && other.id !== current?.id) throw new ConflictException({ message: 'Já existe um fornecedor com este documento', supplierId: other.id });
      }
    }
    return patch;
  }

  async create(user: AuthUser, dto: SupplierInput) {
    if (!dto.name?.trim()) throw new BadRequestException('Informe o nome do fornecedor');
    const patch = await this.prepare(user.tenantId, dto);
    const s = await this.repo.save(this.repo.create({ ...patch, tenantId: user.tenantId }));
    await this.audit.log({ tenantId: user.tenantId, userId: user.id, action: 'supplier.create', entity: 'supplier', entityId: s.id });
    return this.view(s, user);
  }

  async update(user: AuthUser, id: string, dto: SupplierInput) {
    const s = await this.repo.findOneBy({ id, tenantId: user.tenantId });
    if (!s) throw new NotFoundException('Fornecedor não encontrado');
    // Quem vê o documento mascarado não pode trocá-lo reenviando a máscara.
    if (dto.document !== undefined && /•/.test(dto.document ?? '')) delete dto.document;
    const patch = await this.prepare(user.tenantId, dto, s);
    if (Object.keys(patch).length) await this.repo.update(s.id, patch);
    await this.audit.log({ tenantId: user.tenantId, userId: user.id, action: 'supplier.update', entity: 'supplier', entityId: s.id, meta: { fields: Object.keys(patch) } });
    return this.get(user, s.id);
  }

  async remove(user: AuthUser, id: string) {
    const s = await this.repo.findOneBy({ id, tenantId: user.tenantId });
    if (!s) throw new NotFoundException('Fornecedor não encontrado');
    await this.repo.delete(s.id);
    await this.audit.log({ tenantId: user.tenantId, userId: user.id, action: 'supplier.delete', entity: 'supplier', entityId: s.id, meta: { name: s.name } });
  }
}
