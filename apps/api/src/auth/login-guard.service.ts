import { HttpException, Injectable } from '@nestjs/common';
import { RedisService } from '../common/redis.service.js';
import { config } from '../config.js';
import { clientKey } from '../common/ip.js';

const WRONG_PER_IP = 10; // por minuto

/**
 * Proteção contra força bruta SEM permitir que um estranho tranque a conta de outra pessoa.
 *
 * - Conta + IP: após N senhas erradas, só AQUELE IP (ou faixa /64, em IPv6) fica bloqueado para AQUELA conta.
 *   O dono da conta, entrando de outro lugar, continua conseguindo.
 * - Conta (todos os IPs): muitas falhas na mesma conta (ataque distribuído) bloqueiam a conta
 *   apenas para aparelhos desconhecidos. Quem já tem sessão válida neste navegador entra normalmente.
 * - Empresa: muitas falhas somadas em uma empresa (password spraying em várias contas) também
 *   passam a exigir aparelho conhecido por um tempo.
 * Os contadores ficam no Redis e não dependem do IP para as duas últimas regras.
 */
@Injectable()
export class LoginGuardService {
  constructor(private readonly redis: RedisService) {}

  private keys(userId: string, tenantId: string, ip: string) {
    return { pair: `lg:pair:${userId}:${clientKey(ip)}`, acct: `lg:acct:${userId}`, tenant: `lg:tenant:${tenantId}` };
  }

  /** Motivo do bloqueio, ou null se pode tentar. */
  async blocked(userId: string, tenantId: string, ip: string, knownDevice: boolean): Promise<'pair' | 'account' | 'tenant' | null> {
    const k = this.keys(userId, tenantId, ip);
    const [pair, acct, tenant] = (await this.redis.client.mget(k.pair, k.acct, k.tenant)).map((v) => Number(v ?? 0));
    if (pair >= config.maxLoginAttempts) return 'pair';
    if (knownDevice) return null;
    if (acct >= config.accountFailLimit) return 'account';
    if (tenant >= config.tenantFailLimit) return 'tenant';
    return null;
  }

  /** Registra uma senha errada. Devolve true se este erro acabou de bloquear o par conta+IP. */
  async fail(userId: string, tenantId: string, ip: string): Promise<boolean> {
    const k = this.keys(userId, tenantId, ip);
    const ttl = config.lockMinutes * 60;
    const res = await this.redis.client
      .multi()
      .incr(k.pair).expire(k.pair, ttl, 'NX')
      .incr(k.acct).expire(k.acct, 3600, 'NX')
      .incr(k.tenant).expire(k.tenant, ttl, 'NX')
      .exec();
    return Number(res?.[0]?.[1]) === config.maxLoginAttempts;
  }

  /**
   * Erros por IP: 10 por minuto, em qualquer conta. Quem acerta não conta, porque uma empresa inteira costuma entrar
   * pelo mesmo IP no começo do turno. A tentativa é contada antes e devolvida se der certo, então disparar várias ao
   * mesmo tempo não passa do limite.
   */
  async attempt<T>(kind: 'login' | 'mfa', ip: string | undefined, run: () => Promise<T>): Promise<T> {
    const key = `lg:ip:${kind}:${clientKey(ip)}`;
    if ((await this.redis.hit(key, 60)) > WRONG_PER_IP) throw new HttpException('Muitas tentativas erradas a partir desta rede. Aguarde um minuto e tente de novo.', 429);
    const result = await run();
    await this.redis.client.eval("if redis.call('EXISTS', KEYS[1]) == 1 then return redis.call('DECR', KEYS[1]) end return 0", 1, key);
    return result;
  }

  async success(userId: string, tenantId: string, ip: string) {
    await this.redis.client.del(this.keys(userId, tenantId, ip).pair);
  }
}
