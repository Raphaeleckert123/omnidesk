import { BadRequestException, ConflictException, ForbiddenException, Injectable, NotFoundException } from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { randomInt } from 'node:crypto';
import { DataSource, Repository } from 'typeorm';
import { AuditService } from '../audit/audit.service.js';
import { AuthService } from '../auth/auth.service.js';
import { randomToken } from '../common/crypto.js';
import { TenantStatusService } from '../common/tenant-status.service.js';
import { TokenVerifier } from '../common/guards.js';
import type { AuthUser } from '../common/types.js';
import { Department, DepartmentMember, Tenant, User } from '../entities/index.js';
import { RealtimeService } from '../realtime/realtime.service.js';
import { PlatformAccessService } from './platform-access.service.js';
import type { CreateClientDto } from './platform.dto.js';
import { AsteriskConfigService } from '../voice/asterisk-config.service.js';

/** Senha provisória forte, que já atende à regra (maiúscula, minúscula, número, 10+). Sem caracteres parecidos. */
function temporaryPassword(): string {
  const sets = ['ABCDEFGHJKLMNPQRSTUVWXYZ', 'abcdefghijkmnopqrstuvwxyz', '23456789'];
  const all = sets.join('');
  const chars = sets.map((s) => s[randomInt(s.length)]!);
  while (chars.length < 16) chars.push(all[randomInt(all.length)]!);
  for (let i = chars.length - 1; i > 0; i--) {
    const j = randomInt(i + 1);
    [chars[i], chars[j]] = [chars[j]!, chars[i]!];
  }
  return chars.join('');
}

function slugOf(name: string) {
  const base = name.toLowerCase().normalize('NFD').replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '').slice(0, 40) || 'empresa';
  return `${base}-${randomToken(4).toLowerCase().replace(/[^a-z0-9]/g, 'x')}`;
}

interface UsageRow {
  id: string; name: string; slug: string; createdAt: Date; suspendedAt: Date | null; suspendReason: string | null;
  users: string; activeUsers: string; channels: string; conversations: string; messagesIn: string; messagesOut: string;
  mediaBytes: string | null; aiTokens: string | null; lastMessageAt: Date | null;
}

/** Painel da plataforma: empresas clientes, suspensão e consumo de cada uma. */
@Injectable()
export class PlatformService {
  constructor(
    private readonly ds: DataSource,
    private readonly access: PlatformAccessService,
    private readonly status: TenantStatusService,
    private readonly tokens: TokenVerifier,
    private readonly auth: AuthService,
    private readonly realtime: RealtimeService,
    private readonly audit: AuditService,
    private readonly asterisk: AsteriskConfigService,
    @InjectRepository(Tenant) private readonly tenants: Repository<Tenant>,
    @InjectRepository(User) private readonly users: Repository<User>,
  ) {}

  private async assertAdmin(user: AuthUser) {
    if (!(await this.access.isAdmin(user))) throw new ForbiddenException('Área exclusiva do administrador da plataforma');
  }

  /** Criar, suspender e reativar empresas mexe em todos os clientes: exige o 2FA ligado em quem faz. */
  private async assertAdminWith2fa(user: AuthUser) {
    await this.assertAdmin(user);
    const u = await this.users.findOne({ where: { id: user.id }, select: { id: true, totpEnabled: true } });
    if (!u?.totpEnabled) throw new ForbiddenException('Ative a verificação em duas etapas (2FA) em Minha conta para gerenciar empresas clientes');
  }

  async canManage(user: AuthUser) {
    return this.access.isAdmin(user);
  }

  /** Empresas com o consumo dos últimos `days` dias (conversas, mensagens) e o atual (usuários, canais, arquivos, IA do mês). */
  async list(user: AuthUser, days: number) {
    await this.assertAdmin(user);
    const since = new Date(Date.now() - days * 86_400_000);
    const month = new Date().toISOString().slice(0, 7);
    const owner = await this.access.ownerTenantId();
    const rows: UsageRow[] = await this.ds.query(
      `SELECT t.id, t.name, t.slug, t."createdAt", t."suspendedAt", t."suspendReason",
        (SELECT count(*) FROM users u WHERE u."tenantId" = t.id) AS users,
        (SELECT count(*) FROM users u WHERE u."tenantId" = t.id AND u.active) AS "activeUsers",
        (SELECT count(*) FROM channels c WHERE c."tenantId" = t.id AND c.active) AS channels,
        (SELECT count(*) FROM conversations c WHERE c."tenantId" = t.id AND c."createdAt" >= $1) AS conversations,
        (SELECT count(*) FROM messages m WHERE m."tenantId" = t.id AND m."createdAt" >= $1 AND m."senderType" = 'contact') AS "messagesIn",
        (SELECT count(*) FROM messages m WHERE m."tenantId" = t.id AND m."createdAt" >= $1 AND m."senderType" IN ('agent', 'bot') AND NOT m.internal) AS "messagesOut",
        (SELECT sum(md.size) FROM media md WHERE md."tenantId" = t.id) AS "mediaBytes",
        (SELECT a."inputTokens" + a."outputTokens" FROM ai_usage a WHERE a."tenantId" = t.id AND a.month = $2) AS "aiTokens",
        (SELECT max(m."createdAt") FROM messages m WHERE m."tenantId" = t.id) AS "lastMessageAt"
       FROM tenants t ORDER BY t."createdAt" ASC`,
      [since, month],
    );
    return {
      days,
      since,
      tenants: rows.map((r) => ({
        id: r.id, name: r.name, slug: r.slug, createdAt: r.createdAt, owner: r.id === owner,
        suspended: !!r.suspendedAt, suspendedAt: r.suspendedAt, suspendReason: r.suspendReason,
        usage: {
          users: Number(r.users), activeUsers: Number(r.activeUsers), channels: Number(r.channels),
          conversations: Number(r.conversations), messagesIn: Number(r.messagesIn), messagesOut: Number(r.messagesOut),
          mediaBytes: Number(r.mediaBytes ?? 0), aiTokensMonth: Number(r.aiTokens ?? 0), lastMessageAt: r.lastMessageAt,
        },
      })),
    };
  }

  /** Cria a empresa cliente com um administrador e um setor inicial. A senha provisória só aparece nesta resposta. */
  async create(user: AuthUser, dto: CreateClientDto, ip?: string) {
    await this.assertAdminWith2fa(user);
    const email = dto.adminEmail.toLowerCase().trim();
    if (await this.users.existsBy({ email })) throw new ConflictException('Já existe um usuário com este e-mail');
    const password = temporaryPassword();
    const passwordHash = await AuthService.hashPassword(password);
    const { tenant, admin } = await this.ds.transaction(async (em) => {
      const tenant = await em.save(Tenant, em.create(Tenant, { name: dto.companyName.trim(), slug: slugOf(dto.companyName) }));
      const admin = await em.save(User, em.create(User, { tenantId: tenant.id, name: dto.adminName.trim(), email, passwordHash, role: 'admin' }));
      const dept = await em.save(Department, em.create(Department, { tenantId: tenant.id, name: 'Atendimento', distribution: 'least_busy' }));
      await em.save(DepartmentMember, { departmentId: dept.id, userId: admin.id, tenantId: tenant.id });
      return { tenant, admin };
    });
    await this.audit.log({ tenantId: user.tenantId, userId: user.id, action: 'platform.tenant_created', entity: 'tenant', entityId: tenant.id, ip, meta: { name: tenant.name } });
    await this.audit.log({ tenantId: tenant.id, userId: user.id, action: 'platform.tenant_created', entity: 'tenant', entityId: tenant.id, ip });
    return {
      tenant: { id: tenant.id, name: tenant.name, slug: tenant.slug },
      admin: { id: admin.id, name: admin.name, email: admin.email, temporaryPassword: password },
    };
  }

  /** Suspende: derruba todas as sessões e o tempo real da empresa; login, webchat e WhatsApp param até reativar. */
  async suspend(user: AuthUser, tenantId: string, reason: string | undefined, ip?: string) {
    await this.assertAdminWith2fa(user);
    const tenant = await this.find(tenantId);
    if (tenant.id === (await this.access.ownerTenantId()) || tenant.id === user.tenantId) {
      throw new BadRequestException('A empresa dona da plataforma não pode ser suspensa');
    }
    if (tenant.suspendedAt) return { ok: true, alreadySuspended: true };
    const text = reason?.trim() || null;
    const ids = await this.ds.transaction(async (em) => {
      await em.update(Tenant, tenant.id, { suspendedAt: new Date(), suspendReason: text });
      // Nova versão de sessão para todos: tokens já emitidos deixam de valer na próxima requisição.
      await em.increment(User, { tenantId: tenant.id }, 'tokenVersion', 1);
      return (await em.find(User, { where: { tenantId: tenant.id }, select: { id: true } })).map((u) => u.id);
    });
    this.status.invalidate(tenant.id);
    for (const id of ids) {
      this.tokens.invalidate(id);
      await this.auth.revokeAllSessions(id);
      this.realtime.disconnectUser(id);
    }
    void this.asterisk.sync(true);
    await this.audit.log({ tenantId: user.tenantId, userId: user.id, action: 'platform.tenant_suspended', entity: 'tenant', entityId: tenant.id, ip, meta: { name: tenant.name, reason: text } });
    // Na auditoria do cliente fica só o fato; o motivo é anotação interna da plataforma.
    await this.audit.log({ tenantId: tenant.id, userId: user.id, action: 'platform.tenant_suspended', entity: 'tenant', entityId: tenant.id, ip });
    return { ok: true };
  }

  async reactivate(user: AuthUser, tenantId: string, ip?: string) {
    await this.assertAdminWith2fa(user);
    const tenant = await this.find(tenantId);
    if (!tenant.suspendedAt) return { ok: true, alreadyActive: true };
    await this.tenants.update(tenant.id, { suspendedAt: null, suspendReason: null });
    this.status.invalidate(tenant.id);
    void this.asterisk.sync(true);
    await this.audit.log({ tenantId: user.tenantId, userId: user.id, action: 'platform.tenant_reactivated', entity: 'tenant', entityId: tenant.id, ip, meta: { name: tenant.name } });
    await this.audit.log({ tenantId: tenant.id, userId: user.id, action: 'platform.tenant_reactivated', entity: 'tenant', entityId: tenant.id, ip });
    return { ok: true };
  }

  private async find(id: string) {
    const t = await this.tenants.findOneBy({ id });
    if (!t) throw new NotFoundException('Empresa não encontrada');
    return t;
  }
}
