import { BadRequestException, ConflictException, ForbiddenException, Injectable, NotFoundException } from '@nestjs/common';
import { PlatformAccessService } from '../platform/platform-access.service.js';
import { InjectDataSource, InjectRepository } from '@nestjs/typeorm';
import { DataSource, In, Repository } from 'typeorm';
import { AuditService } from '../audit/audit.service.js';
import { AuthService } from '../auth/auth.service.js';
import { TokenVerifier } from '../common/guards.js';
import type { AuthUser } from '../common/types.js';
import { RoutingService } from '../conversations/routing.service.js';
import { Conversation, Department, DepartmentMember, User } from '../entities/index.js';
import { RealtimeService, rooms } from '../realtime/realtime.service.js';
import type { CreateUserDto, UpdateUserDto } from './users.dto.js';

@Injectable()
export class UsersService {
  constructor(
    @InjectDataSource() private readonly ds: DataSource,
    private readonly auth: AuthService,
    private readonly audit: AuditService,
    private readonly realtime: RealtimeService,
    private readonly routing: RoutingService,
    private readonly tokens: TokenVerifier,
    private readonly platform: PlatformAccessService,
    @InjectRepository(User) private readonly users: Repository<User>,
    @InjectRepository(Department) private readonly departments: Repository<Department>,
    @InjectRepository(DepartmentMember) private readonly members: Repository<DepartmentMember>,
    @InjectRepository(Conversation) private readonly conversations: Repository<Conversation>,
  ) {}

  async list(tenantId: string) {
    const [users, members, online, openCounts] = await Promise.all([
      this.users.find({ where: { tenantId }, order: { name: 'ASC' } }),
      this.members.findBy({ tenantId }),
      this.realtime.onlineUserIds(rooms.tenant(tenantId)),
      this.conversations.createQueryBuilder('c').select('c.assignedUserId', 'id').addSelect('COUNT(*)', 'n')
        .where('c.tenantId = :tenantId AND c.status = :s', { tenantId, s: 'open' }).groupBy('c.assignedUserId').getRawMany(),
    ]);
    const open = new Map(openCounts.map((r: { id: string; n: string }) => [r.id, Number(r.n)]));
    return users.map((u) => ({
      id: u.id, name: u.name, email: u.email, role: u.role, active: u.active, maxConcurrent: u.maxConcurrent,
      agentStatus: u.agentStatus, totpEnabled: u.totpEnabled, remoteAccess: u.remoteAccess, online: online.has(u.id), openConversations: open.get(u.id) ?? 0,
      departmentIds: members.filter((m) => m.userId === u.id).map((m) => m.departmentId),
    }));
  }

  async create(actor: AuthUser, dto: CreateUserDto, ip?: string) {
    const email = dto.email.toLowerCase();
    if (await this.users.existsBy({ email })) throw new ConflictException('E-mail já cadastrado');
    await this.assertDepartments(actor.tenantId, dto.departmentIds);
    const passwordHash = await AuthService.hashPassword(dto.password);
    const user = await this.ds.transaction(async (em) => {
      const u = await em.save(User, em.create(User, {
        tenantId: actor.tenantId, name: dto.name, email, passwordHash, role: dto.role, maxConcurrent: dto.maxConcurrent ?? 5, remoteAccess: dto.remoteAccess ?? false,
      }));
      if (dto.departmentIds?.length) {
        await em.insert(DepartmentMember, dto.departmentIds.map((departmentId) => ({ departmentId, userId: u.id, tenantId: actor.tenantId })));
      }
      return u;
    });
    await this.audit.log({ tenantId: actor.tenantId, userId: actor.id, action: 'user.create', entity: 'user', entityId: user.id, meta: { role: dto.role }, ip });
    return { id: user.id };
  }

  /**
   * A conta de quem administra a plataforma (todas as empresas) só é alterada por outro administrador da plataforma:
   * um administrador comum da mesma empresa não pode trocar a senha dela, rebaixar, desativar ou desligar o 2FA.
   */
  private async assertCanTouchPlatformAdmin(actor: AuthUser, target: User) {
    if (target.id === actor.id || !(await this.platform.isAdminUser(target))) return;
    if (!(await this.platform.isAdmin(actor))) {
      throw new ForbiddenException('Esta conta administra a plataforma e só pode ser alterada por outro administrador da plataforma');
    }
  }

  async resetTotp(actor: AuthUser, id: string, ip?: string) {
    if (id === actor.id) throw new BadRequestException('Para desligar o seu próprio 2FA, use Minha conta');
    const user = await this.users.findOneBy({ id, tenantId: actor.tenantId });
    if (!user) throw new NotFoundException('Usuário não encontrado');
    if (!user.totpEnabled) throw new BadRequestException('Este usuário não tem 2FA ativo');
    await this.assertCanTouchPlatformAdmin(actor, user);
    await this.users.update(id, { totpEnabled: false, totpSecret: null, tokenVersion: user.tokenVersion + 1 });
    await this.auth.revokeAllSessions(id);
    this.tokens.invalidate(id);
    this.realtime.disconnectUser(id);
    await this.audit.log({ tenantId: actor.tenantId, userId: actor.id, action: 'user.2fa_reset', entity: 'user', entityId: id, ip });
  }

  async update(actor: AuthUser, id: string, dto: UpdateUserDto, ip?: string) {
    const user = await this.users.findOneBy({ id, tenantId: actor.tenantId });
    if (!user) throw new NotFoundException('Usuário não encontrado');
    if (id === actor.id && (dto.active === false || (dto.role && dto.role !== 'admin'))) {
      throw new BadRequestException('Você não pode desativar nem rebaixar o próprio usuário');
    }
    if (user.role === 'admin' && (dto.active === false || (dto.role && dto.role !== 'admin'))) {
      const admins = await this.users.countBy({ tenantId: actor.tenantId, role: 'admin', active: true });
      if (admins <= 1) throw new BadRequestException('A empresa precisa de ao menos um administrador ativo');
    }
    if (dto.password || dto.active === false || (dto.role && dto.role !== user.role)) await this.assertCanTouchPlatformAdmin(actor, user);
    await this.assertDepartments(actor.tenantId, dto.departmentIds);

    const revokeSessions = dto.active === false || (dto.role && dto.role !== user.role) || !!dto.password;
    let added: string[] = [];
    let removed: string[] = [];

    await this.ds.transaction(async (em) => {
      const patch: Partial<User> = {};
      if (dto.name !== undefined) patch.name = dto.name;
      if (dto.role !== undefined) patch.role = dto.role;
      if (dto.active !== undefined) patch.active = dto.active;
      if (dto.maxConcurrent !== undefined) patch.maxConcurrent = dto.maxConcurrent;
      if (dto.remoteAccess !== undefined) patch.remoteAccess = dto.remoteAccess;
      if (dto.password) patch.passwordHash = await AuthService.hashPassword(dto.password);
      if (revokeSessions) patch.tokenVersion = user.tokenVersion + 1;
      if (Object.keys(patch).length) await em.update(User, id, patch);

      if (dto.departmentIds) {
        const current = (await em.findBy(DepartmentMember, { userId: id, tenantId: actor.tenantId })).map((m) => m.departmentId);
        added = dto.departmentIds.filter((d) => !current.includes(d));
        removed = current.filter((d) => !dto.departmentIds!.includes(d));
        if (removed.length) await em.delete(DepartmentMember, { userId: id, departmentId: In(removed) });
        if (added.length) await em.insert(DepartmentMember, added.map((departmentId) => ({ departmentId, userId: id, tenantId: actor.tenantId })));
      }
    });

    this.tokens.invalidate(id);
    if (revokeSessions) {
      await this.auth.revokeAllSessions(id);
      this.realtime.disconnectUser(id);
    } else if (dto.remoteAccess === false && user.remoteAccess) {
      // Acesso remoto retirado: derruba o tempo real; quem estiver na rede da empresa reconecta sozinho.
      this.realtime.disconnectUser(id);
      if (added.length || removed.length) await this.routing.routeForUser(actor.tenantId, id);
    } else if (added.length || removed.length) {
      await this.realtime.syncUserDepartments(id, added, removed);
      await this.routing.routeForUser(actor.tenantId, id);
    }
    await this.audit.log({
      tenantId: actor.tenantId, userId: actor.id, action: 'user.update', entity: 'user', entityId: id,
      meta: { ...dto, password: dto.password ? '***' : undefined }, ip,
    });
    return { ok: true };
  }

  async setStatus(actor: AuthUser, status: 'available' | 'paused') {
    await this.users.update({ id: actor.id, tenantId: actor.tenantId }, { agentStatus: status });
    this.realtime.toAgents([rooms.user(actor.id)], 'agent_status', { status });
    if (status === 'available') await this.routing.routeForUser(actor.tenantId, actor.id);
    return { status };
  }

  private async assertDepartments(tenantId: string, ids?: string[]) {
    if (!ids?.length) return;
    const found = await this.departments.countBy({ tenantId, id: In(ids) });
    if (found !== new Set(ids).size) throw new BadRequestException('Setor inválido');
  }
}
