import { type ExecutionContext, Inject, Injectable } from '@nestjs/common';
import { JwtService } from '@nestjs/jwt';
import { ThrottlerGuard } from '@nestjs/throttler';
import { config } from '../config.js';
import { IS_PUBLIC } from './decorators.js';
import { clientKey } from './ip.js';

/**
 * Limite de requisições. Quem está logado é contado por usuário: uma empresa inteira costuma sair para a internet
 * por um IP só, e contar por IP travaria o painel de todos. Sem login (ou em rota pública, como a de entrar), conta
 * por IPv4 ou por faixa /64 de IPv6 (ver clientKey).
 */
@Injectable()
export class ClientThrottlerGuard extends ThrottlerGuard {
  @Inject(JwtService) private readonly jwt!: JwtService;

  protected override async getTracker(req: Record<string, any>, context?: ExecutionContext): Promise<string> {
    const isPublic = !context || this.reflector.getAllAndOverride<boolean>(IS_PUBLIC, [context.getHandler(), context.getClass()]);
    const header: unknown = req.headers?.authorization;
    if (!isPublic && typeof header === 'string' && header.startsWith('Bearer ')) {
      try {
        const token = await this.jwt.verifyAsync(header.slice(7), { secret: config.jwtAccessKey });
        if (token.typ === 'access' && typeof token.sub === 'string') return `u:${token.sub}`;
      } catch { /* token falso, vencido ou chave de API: conta pelo IP */ }
    }
    return clientKey(req.ip);
  }
}
