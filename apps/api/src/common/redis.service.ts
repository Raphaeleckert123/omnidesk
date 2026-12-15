import { Injectable, OnApplicationShutdown } from '@nestjs/common';
import { Redis } from 'ioredis';
import { config } from '../config.js';

/** Conexão Redis compartilhada (contadores de login, sessões encerradas). Funciona com várias instâncias da API. */
@Injectable()
export class RedisService implements OnApplicationShutdown {
  readonly client = new Redis(config.redisUrl, { maxRetriesPerRequest: 2 });

  /** Conta mais um evento na janela `ttlSec`. Devolve o total atual (1 na primeira vez). */
  async hit(key: string, ttlSec: number): Promise<number> {
    const res = await this.client.multi().incr(key).expire(key, ttlSec, 'NX').exec();
    return Number(res?.[0]?.[1] ?? 0);
  }

  /** Marca `key` só se ainda não existir. Devolve false se já estava marcada (uso repetido). */
  async once(key: string, ttlSec: number): Promise<boolean> {
    return (await this.client.set(key, '1', 'EX', ttlSec, 'NX')) === 'OK';
  }

  async onApplicationShutdown() {
    await this.client.quit().catch(() => undefined);
  }
}
