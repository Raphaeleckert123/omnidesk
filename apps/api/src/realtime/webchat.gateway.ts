import { OnGatewayConnection, OnGatewayInit, WebSocketGateway } from '@nestjs/websockets';
import type { Namespace, Socket } from 'socket.io';
import { VisitorTokenService } from '../webchat/visitor-token.service.js';
import { RealtimeService, rooms } from './realtime.service.js';

/** Conexão do widget de webchat (visitantes do site). Aceita qualquer origem: a autenticação é pelo token do visitante. */
@WebSocketGateway({ namespace: '/webchat', cors: { origin: true } })
export class WebchatGateway implements OnGatewayInit, OnGatewayConnection {
  constructor(private readonly realtime: RealtimeService, private readonly visitorTokens: VisitorTokenService) {}

  afterInit(ns: Namespace) {
    this.realtime.visitors = ns;
  }

  async handleConnection(socket: Socket) {
    try {
      const visitor = await this.visitorTokens.verify(socket.handshake.auth?.token);
      socket.data.visitor = visitor;
      await socket.join(rooms.contact(visitor.contactId));
    } catch {
      socket.emit('auth_error');
      socket.disconnect(true);
    }
  }
}
