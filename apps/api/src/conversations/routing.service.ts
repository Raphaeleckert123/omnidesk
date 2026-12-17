import { Injectable, Logger } from '@nestjs/common';
import { InjectDataSource, InjectRepository } from '@nestjs/typeorm';
import { DataSource, In, Repository } from 'typeorm';
import { Conversation, Department, DepartmentMember, Message, User } from '../entities/index.js';
import { RealtimeService, rooms } from '../realtime/realtime.service.js';
import { MessagingService } from './messaging.service.js';

interface Assignment { conv: Conversation; agent: User; msgs: Message[] }

/**
 * Distribui conversas da fila entre os atendentes online e disponíveis do setor.
 * - least_busy: quem tem menos atendimentos abertos (empate: quem recebeu há mais tempo)
 * - round_robin: rodízio por quem recebeu há mais tempo
 * - manual: ninguém recebe automaticamente; atendentes puxam da fila
 */
@Injectable()
export class RoutingService {
  private readonly logger = new Logger(RoutingService.name);

  constructor(
    @InjectDataSource() private readonly ds: DataSource,
    private readonly realtime: RealtimeService,
    private readonly messaging: MessagingService,
    @InjectRepository(Department) private readonly departments: Repository<Department>,
    @InjectRepository(DepartmentMember) private readonly members: Repository<DepartmentMember>,
  ) {}

  async routeForUser(tenantId: string, userId: string) {
    const memberships = await this.members.findBy({ tenantId, userId });
    for (const m of memberships) await this.routeDepartment(tenantId, m.departmentId);
  }

  async routeDepartment(tenantId: string, departmentId: string): Promise<void> {
    try {
      const dept = await this.departments.findOneBy({ id: departmentId, tenantId });
      if (!dept || dept.distribution === 'manual') return;

      const online = await this.realtime.onlineUserIds(rooms.dept(departmentId));
      if (online.size === 0) return;

      const assignments = await this.ds.transaction(async (em) => {
        // Trava por setor: evita que duas instâncias distribuam a mesma fila ao mesmo tempo.
        await em.query('SELECT pg_advisory_xact_lock(hashtext($1))', [`route:${departmentId}`]);

        const agents = await em
          .createQueryBuilder(User, 'u')
          .innerJoin(DepartmentMember, 'dm', 'dm.userId = u.id AND dm.departmentId = :departmentId', { departmentId })
          .where('u.tenantId = :tenantId AND u.active = true AND u.agentStatus = :st', { tenantId, st: 'available' })
          .andWhere('u.id IN (:...ids)', { ids: [...online] })
          .getMany();
        if (agents.length === 0) return [];

        const counts = new Map<string, number>();
        const rows: { userId: string; total: string }[] = await em
          .createQueryBuilder(Conversation, 'c')
          .select('c.assignedUserId', 'userId')
          .addSelect('COUNT(*)', 'total')
          .where('c.status = :s AND c.assignedUserId IN (:...ids)', { s: 'open', ids: agents.map((a) => a.id) })
          .groupBy('c.assignedUserId')
          .getRawMany();
        for (const r of rows) counts.set(r.userId, Number(r.total));

        const queued = await em
          .createQueryBuilder(Conversation, 'c')
          .where('c.tenantId = :tenantId AND c.departmentId = :departmentId AND c.status = :s', { tenantId, departmentId, s: 'queued' })
          // Chamadas de voz têm distribuição própria (PABX): ficam fora da fila de mensagens.
          .andWhere(`c.channelId NOT IN (SELECT ch.id FROM channels ch WHERE ch."tenantId" = :tenantId AND ch.type = 'voice')`)
          .orderBy('c.priority', 'DESC').addOrderBy('c.queuedAt', 'ASC')
          .limit(50)
          .setLock('pessimistic_write')
          .setOnLocked('skip_locked')
          .getMany();

        const done: Assignment[] = [];
        for (const conv of queued) {
          const agent = this.pick(agents, counts, dept.distribution);
          if (!agent) break;
          const now = new Date();
          await em.update(Conversation, conv.id, { status: 'open', assignedUserId: agent.id, assignedAt: now });
          await em.update(User, agent.id, { lastAssignedAt: now });
          Object.assign(conv, { status: 'open', assignedUserId: agent.id, assignedAt: now });
          agent.lastAssignedAt = now;
          counts.set(agent.id, (counts.get(agent.id) ?? 0) + 1);

          const msgs = [
            await this.messaging.save(conv, { senderType: 'system', internal: true, body: `Atendimento distribuído automaticamente para ${agent.name}` }, em),
            await this.messaging.save(conv, { senderType: 'bot', body: `Você está sendo atendido(a) por ${agent.name}.` }, em),
          ];
          done.push({ conv, agent, msgs });
        }
        return done;
      });

      for (const a of assignments) {
        for (const m of a.msgs) await this.messaging.publish(a.conv, m);
        await this.messaging.emitConversation(a.conv.id);
      }
    } catch (err) {
      this.logger.error(`Falha ao distribuir fila do setor ${departmentId}: ${(err as Error).message}`);
    }
  }

  private pick(agents: User[], counts: Map<string, number>, strategy: string): User | undefined {
    const free = agents.filter((a) => (counts.get(a.id) ?? 0) < a.maxConcurrent);
    const lastAt = (a: User) => a.lastAssignedAt?.getTime() ?? 0;
    if (strategy === 'least_busy') {
      free.sort((a, b) => (counts.get(a.id) ?? 0) - (counts.get(b.id) ?? 0) || lastAt(a) - lastAt(b));
    } else {
      free.sort((a, b) => lastAt(a) - lastAt(b));
    }
    return free[0];
  }

  /** Setores em que o usuário atua (usado para liberar vagas após fechar/transferir). */
  async departmentsOf(tenantId: string, userId: string) {
    return (await this.members.findBy({ tenantId, userId })).map((m) => m.departmentId);
  }

  async memberOf(tenantId: string, userId: string, departmentId: string) {
    return this.members.existsBy({ tenantId, userId, departmentId });
  }

  async membersByDepartments(tenantId: string, departmentIds: string[]) {
    return departmentIds.length ? this.members.findBy({ tenantId, departmentId: In(departmentIds) }) : [];
  }
}
