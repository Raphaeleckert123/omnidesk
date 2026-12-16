import { Injectable } from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { Repository } from 'typeorm';
import { config } from '../config.js';
import { Tenant, User } from '../entities/index.js';
import { sel, type AuthUser } from '../common/types.js';

/**
 * Quem administra a plataforma inteira (a empresa que vende o OmniDesk): os e-mails em PLATFORM_ADMIN_EMAILS
 * (ou BACKUP_ADMIN_EMAILS) ou, se vazio, os administradores da primeira empresa cadastrada (a dona da instalação).
 */
@Injectable()
export class PlatformAccessService {
  constructor(
    @InjectRepository(User) private readonly users: Repository<User>,
    @InjectRepository(Tenant) private readonly tenants: Repository<Tenant>,
  ) {}

  async isAdmin(user: AuthUser, emails: string[] = config.platformAdminEmails): Promise<boolean> {
    if (user.role !== 'admin') return false;
    if (emails.length) {
      const u = await this.users.findOne({ where: { id: user.id }, select: sel<User>('id', 'email') });
      return !!u && emails.includes(u.email.toLowerCase());
    }
    return (await this.ownerTenantId()) === user.tenantId;
  }

  /** O usuário (alvo de uma alteração) é administrador da plataforma? */
  async isAdminUser(u: Pick<User, 'id' | 'tenantId' | 'role' | 'email'>): Promise<boolean> {
    if (u.role !== 'admin') return false;
    if (config.platformAdminEmails.length) return config.platformAdminEmails.includes(u.email.toLowerCase());
    return (await this.ownerTenantId()) === u.tenantId;
  }

  /** A primeira empresa cadastrada: a dona da instalação. Nunca pode ser suspensa. */
  async ownerTenantId(): Promise<string | null> {
    const [first] = await this.tenants.find({ select: sel<Tenant>('id'), order: { createdAt: 'ASC' }, take: 1 });
    return first?.id ?? null;
  }
}
