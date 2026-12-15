import { Logger } from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { OnGatewayConnection, OnGatewayInit, WebSocketGateway } from '@nestjs/websockets';
import type { Namespace, Socket } from 'socket.io';
import { Repository } from 'typeorm';
import { clientIpOf, isPanelAllowed } from '../common/network.js';
import { TokenVerifier } from '../common/guards.js';
import { isSupervisor } from '../common/types.js';
import { config } from '../config.js';
import { RoutingService } from '../conversations/routing.service.js';
import { DepartmentMember } from '../entities/index.js';
import { RealtimeService, rooms } from './realtime.service.js';

/** Conexão em tempo real do painel dos atendentes. Só recebe eventos; ações são feitas via REST. */
@WebSocketGateway({ namespace: '/agents', cors: { origin: config.corsOrigins } })
export class AgentsGateway implements OnGatewayInit, OnGatewayConnection {
  private readonly logger = new Logger(AgentsGateway.name);

  constructor(
    private readonly realtime: RealtimeService,
    private readonly tokens: TokenVerifier,
    private readonly routing: RoutingService,
    @InjectRepository(DepartmentMember) private readonly members: Repository<DepartmentMember>,
  ) {}

  afterInit(ns: Namespace) {
    this.realtime.agents = ns;
  }

  async handleConnection(socket: Socket) {
    try {
      const ip = clientIpOf(socket.request);
      if (!isPanelAllowed(ip)) throw new Error('rede não autorizada');
      const token = socket.handshake.auth?.token;
      if (typeof token !== 'string') throw new Error('sem token');
      const user = await this.tokens.verify(token, ip);
      socket.data.user = user;

      const deptIds = (await this.members.findBy({ userId: user.id, tenantId: user.tenantId })).map((m) => m.departmentId);
      const join = [rooms.tenant(user.tenantId), rooms.user(user.id), ...deptIds.map(rooms.dept)];
      if (user.sid) join.push(rooms.session(user.sid));
      if (isSupervisor(user)) join.push(rooms.supervisors(user.tenantId));
      await socket.join(join);

      // Atendente ficou online: pode receber conversas que estavam na fila.
      void this.routing.routeForUser(user.tenantId, user.id);
    } catch {
      socket.emit('auth_error');
      socket.disconnect(true);
    }
  }
}
