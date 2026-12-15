import { diffFromRole, effectivePermissions, type Permission } from '../common/permissions.js';
import type { Role } from '../common/types.js';
import { BadRequestException, ConflictException, Injectable, NotFoundException } from '@nestjs/common';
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
      permissions: effectivePermissions(u.role, u.permissionsExtra, u.permissionsRevoked),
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
        ...(dto.permissions && dto.role !== 'admin' ? (({ extra, revoked }) => ({ permissionsExtra: extra, permissionsRevoked: revoked }))(diffFromRole(dto.role, dto.permissions as Permission[])) : {}),
      }));
      if (dto.departmentIds?.length) {
        await em.insert(DepartmentMember, dto.departmentIds.map((departmentId) => ({ departmentId, userId: u.id, tenantId: actor.tenantId })));
      }
      return u;
    });
    await this.audit.log({ tenantId: actor.tenantId, userId: actor.id, action: 'user.create', entity: 'user', entityId: user.id, meta: { role: dto.role }, ip });
    return { id: user.id };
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
      // Permissões: guarda só a diferença em relação ao perfil final (se o perfil mudar sem lista nova, zera os ajustes).
      const finalRole = (dto.role ?? user.role) as Role;
      if (dto.permissions !== undefined || (dto.role !== undefined && dto.role !== user.role)) {
        const d = diffFromRole(finalRole, (dto.permissions ?? effectivePermissions(finalRole, [], [])) as Permission[]);
        patch.permissionsExtra = finalRole === 'admin' ? [] : d.extra;
        patch.permissionsRevoked = finalRole === 'admin' ? [] : d.revoked;
      }
      if (dto.password) patch.passwordHash = await AuthService.hashPassword(dto.password);
      // Senha trocada pelo administrador ou conta desativada: o telefone de mesa também perde o acesso.
      if (dto.password || dto.active === false) { patch.deskKey = null; patch.voiceDevice = 'web'; }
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
