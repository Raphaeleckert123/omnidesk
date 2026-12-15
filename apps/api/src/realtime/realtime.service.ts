import { Injectable } from '@nestjs/common';
import type { Namespace } from 'socket.io';

export const rooms = {
  tenant: (tenantId: string) => `tenant:${tenantId}`,
  supervisors: (tenantId: string) => `sup:${tenantId}`,
  user: (userId: string) => `user:${userId}`,
  session: (sid: string) => `sess:${sid}`,
  dept: (deptId: string) => `dept:${deptId}`,
  contact: (contactId: string) => `contact:${contactId}`,
};

/** Ponto central para emitir eventos em tempo real e consultar quem está online. */
@Injectable()
export class RealtimeService {
  agents: Namespace | undefined;
  visitors: Namespace | undefined;

  toAgents(roomList: string[], event: string, payload: unknown) {
    if (!this.agents || roomList.length === 0) return;
    this.agents.to(roomList).emit(event, payload);
  }

  toVisitor(contactId: string, event: string, payload: unknown) {
    this.visitors?.to(rooms.contact(contactId)).emit(event, payload);
  }

  /** IDs dos usuários conectados em uma sala (funciona entre instâncias via Redis). */
  async onlineUserIds(room: string): Promise<Set<string>> {
    if (!this.agents) return new Set();
    const sockets = await this.agents.in(room).fetchSockets();
    return new Set(sockets.map((s) => s.data.user?.id as string).filter(Boolean));
  }

  /** Atualiza as salas de setor de um usuário conectado (após mudar os setores dele). */
  async syncUserDepartments(userId: string, add: string[], remove: string[]) {
    if (!this.agents) return;
    const target = this.agents.in(rooms.user(userId));
    if (remove.length) target.socketsLeave(remove.map(rooms.dept));
    if (add.length) target.socketsJoin(add.map(rooms.dept));
  }

  disconnectSession(sid: string) {
    this.agents?.in(rooms.session(sid)).disconnectSockets(true);
  }

  disconnectUser(userId: string) {
    this.agents?.in(rooms.user(userId)).disconnectSockets(true);
  }
}
