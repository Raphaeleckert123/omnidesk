import { Injectable, OnApplicationShutdown } from '@nestjs/common';
import { Redis } from 'ioredis';
import { config } from '../config.js';

/** Conexão Redis compartilhada (contadores de login, sessões encerradas). Funciona com várias instâncias da API. */
@Injectable()
export class RedisService implements OnApplicationShutdown {
  readonly client = new Redis(config.redisUrl, { maxRetriesPerRequest: 2 });

  async onApplicationShutdown() {
    await this.client.quit().catch(() => undefined);
  }
}
