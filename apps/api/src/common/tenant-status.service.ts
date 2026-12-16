import { Injectable } from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { Repository } from 'typeorm';
import { Tenant } from '../entities/index.js';
import { sel } from './types.js';

const TTL_MS = 10_000;

export const TENANT_SUSPENDED = 'O acesso desta empresa está suspenso. Entre em contato com o suporte.';

/** Empresa suspensa? Consulta com cache curto, usada nos canais (webchat e WhatsApp), que recebem muito tráfego. */
@Injectable()
export class TenantStatusService {
  private readonly cache = new Map<string, { suspended: boolean; at: number }>();

  constructor(@InjectRepository(Tenant) private readonly tenants: Repository<Tenant>) {}

  async isSuspended(tenantId: string, fresh = false): Promise<boolean> {
    const hit = this.cache.get(tenantId);
    if (!fresh && hit && Date.now() - hit.at < TTL_MS) return hit.suspended;
    const t = await this.tenants.findOne({ where: { id: tenantId }, select: sel<Tenant>('id', 'suspendedAt') });
    const suspended = !!t?.suspendedAt;
    this.cache.set(tenantId, { suspended, at: Date.now() });
    if (this.cache.size > 10_000) this.cache.clear();
    return suspended;
  }

  invalidate(tenantId: string) {
    this.cache.delete(tenantId);
  }
}
