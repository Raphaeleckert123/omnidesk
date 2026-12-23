import { Injectable } from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { Repository } from 'typeorm';
import { config } from '../config.js';
import { Tenant, User } from '../entities/index.js';
import { sel, type AuthUser } from '../common/types.js';

/**
 * Quem administra a plataforma inteira (quem vende o OmniDesk): administrador, com e-mail em PLATFORM_ADMIN_EMAILS
 * (vazio = BACKUP_ADMIN_EMAILS) e conta na primeira empresa cadastrada (a dona da instalação). Lista vazia = ninguém.
 * Exigir a empresa dona impede que o administrador de um cliente crie um usuário com um e-mail da lista ainda livre.
 */
@Injectable()
export class PlatformAccessService {
  constructor(
    @InjectRepository(User) private readonly users: Repository<User>,
    @InjectRepository(Tenant) private readonly tenants: Repository<Tenant>,
  ) {}

  async isAdmin(user: AuthUser): Promise<boolean> {
    const emails = config.platformAdminEmails;
    if (user.role !== 'admin' || !emails.length || (await this.ownerTenantId()) !== user.tenantId) return false;
    const u = await this.users.findOne({ where: { id: user.id }, select: sel<User>('id', 'email') });
    return !!u && emails.includes(u.email.toLowerCase());
  }

  /** Movimento do servidor (só leitura). Sem ninguém indicado no .env, vale o administrador da empresa dona da instalação. */
  async canSeeServer(user: AuthUser): Promise<boolean> {
    if (config.platformAdminEmails.length) return this.isAdmin(user);
    return user.role === 'admin' && (await this.ownerTenantId()) === user.tenantId;
  }

  /** E-mail reservado no .env a quem administra o servidor (backups ou empresas clientes). */
  isReservedEmail(email: string) {
    const e = email.toLowerCase().trim();
    return config.platformAdminEmails.includes(e) || config.backupAdminEmails.includes(e);
  }

  /** Conta que administra o servidor: só outra conta dessas pode alterá-la. */
  isServerAdmin(u: Pick<User, 'role' | 'email'>) {
    return u.role === 'admin' && this.isReservedEmail(u.email);
  }

  /** A primeira empresa cadastrada: a dona da instalação. Nunca pode ser suspensa. */
  async ownerTenantId(): Promise<string | null> {
    const [first] = await this.tenants.find({ select: sel<Tenant>('id'), order: { createdAt: 'ASC' }, take: 1 });
    return first?.id ?? null;
  }
}
