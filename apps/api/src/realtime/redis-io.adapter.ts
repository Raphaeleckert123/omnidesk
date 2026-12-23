import { INestApplicationContext, Logger } from '@nestjs/common';
import { IoAdapter } from '@nestjs/platform-socket.io';
import { createAdapter } from '@socket.io/redis-adapter';
import { Redis } from 'ioredis';
import type { Server, ServerOptions } from 'socket.io';

/** Adapter Socket.IO via Redis: permite rodar várias instâncias da API com eventos sincronizados. */
export class RedisIoAdapter extends IoAdapter {
  private adapterConstructor: ReturnType<typeof createAdapter> | undefined;
  private readonly log = new Logger(RedisIoAdapter.name);
  private readonly servers: Server[] = [];

  constructor(app: INestApplicationContext, private readonly redisUrl: string) {
    super(app);
  }

  async connect(): Promise<void> {
    const pub = new Redis(this.redisUrl, { lazyConnect: true, maxRetriesPerRequest: 3 });
    const sub = pub.duplicate();
    await Promise.all([pub.connect(), sub.connect()]);
    this.adapterConstructor = createAdapter(pub, sub);
    this.log.log('Socket.IO usando Redis adapter');
  }

  createIOServer(port: number, options?: ServerOptions) {
    const server = super.createIOServer(port, { ...options, maxHttpBufferSize: 64 * 1024 } as ServerOptions) as Server;
    this.servers.push(server);
    if (this.adapterConstructor) server.adapter(this.adapterConstructor);
    return server;
  }

  /** Navegadores ligados a este motor (painel e chat do site). */
  clients(): { close(): void }[] {
    return this.servers.flatMap((s) => Object.values((s.engine as unknown as { clients: Record<string, { close(): void }> }).clients));
  }
}
