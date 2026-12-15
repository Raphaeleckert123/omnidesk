import { sel } from './types.js';
import { CanActivate, ExecutionContext, ForbiddenException, Injectable, UnauthorizedException } from '@nestjs/common';
import { Reflector } from '@nestjs/core';
import { JwtService } from '@nestjs/jwt';
import { InjectRepository } from '@nestjs/typeorm';
import { Repository } from 'typeorm';
import { config } from '../config.js';
import { User } from '../entities/index.js';
import { IS_PUBLIC, ROLES_KEY } from './decorators.js';
import { panelZone, REMOTE_DENIED } from './network.js';
import { RedisService } from './redis.service.js';
import type { AuthUser, Role } from './types.js';

/** Chave no Redis que marca uma sessão encerrada (logout) até o token de acesso dela expirar. */
export const revokedSessionKey = (sid: string) => `rv:sid:${sid}`;

interface CachedState { active: boolean; ver: number; role: Role; remote: boolean; at: number }

/** Conta sem acesso remoto tentando entrar pela VPN de acesso remoto. */
export class RemoteAccessDenied extends Error {}
const STATE_TTL_MS = 10_000;

/**
 * Valida tokens de acesso e confere se o usuário segue ativo e com a mesma versão de sessão.
 * Assim, desativar um usuário ou trocar a senha derruba o acesso em até 10 segundos.
 */
@Injectable()
export class TokenVerifier {
  private readonly cache = new Map<string, CachedState>();

  constructor(
    private readonly jwt: JwtService,
    private readonly redis: RedisService,
    @InjectRepository(User) private readonly users: Repository<User>,
  ) {}

  /** ip: de onde vem a requisição; pela VPN de acesso remoto, a conta precisa estar liberada e com 2FA. */
  async verify(token: string, ip?: string): Promise<AuthUser> {
    const payload = await this.jwt.verifyAsync(token, { secret: config.jwtAccessSecret });
    if (payload.typ !== 'access') throw new Error('tipo de token inválido');
    let state = await this.state(payload.sub);
    if (!state?.active || state.ver !== payload.ver) throw new Error('sessão revogada');
    if (payload.sid && (await this.redis.client.exists(revokedSessionKey(payload.sid)))) throw new Error('sessão encerrada');
    if (ip !== undefined && panelZone(ip) === 'remote' && !state.remote) {
      // Pode ter acabado de ativar o 2FA ou ganhar a liberação: confere no banco antes de recusar.
      this.cache.delete(payload.sub);
      state = await this.state(payload.sub);
      if (!state?.remote) throw new RemoteAccessDenied(REMOTE_DENIED);
    }
    return { id: payload.sub, tenantId: payload.tid, role: state.role, name: payload.name, sid: payload.sid };
  }

  invalidate(userId: string) {
    this.cache.delete(userId);
  }

  private async state(userId: string): Promise<CachedState | null> {
    const hit = this.cache.get(userId);
    if (hit && Date.now() - hit.at < STATE_TTL_MS) return hit;
    const u = await this.users.findOne({ where: { id: userId }, select: sel<User>('id', 'active', 'tokenVersion', 'role', 'remoteAccess', 'totpEnabled') });
    if (!u) return null;
    const s = { active: u.active, ver: u.tokenVersion, role: u.role, remote: u.remoteAccess && u.totpEnabled, at: Date.now() };
    this.cache.set(userId, s);
    if (this.cache.size > 10_000) this.cache.clear();
    return s;
  }
}

/** Guard global: exige access token válido, exceto em rotas @Public(). */
@Injectable()
export class JwtAuthGuard implements CanActivate {
  constructor(private readonly reflector: Reflector, private readonly tokens: TokenVerifier) {}

  async canActivate(ctx: ExecutionContext): Promise<boolean> {
    const isPublic = this.reflector.getAllAndOverride<boolean>(IS_PUBLIC, [ctx.getHandler(), ctx.getClass()]);
    if (isPublic) return true;

    const req = ctx.switchToHttp().getRequest();
    const header: string | undefined = req.headers.authorization;
    if (!header?.startsWith('Bearer ')) throw new UnauthorizedException();
    try {
      req.user = await this.tokens.verify(header.slice(7), req.ip ?? '');
      return true;
    } catch (e) {
      if (e instanceof RemoteAccessDenied) throw new ForbiddenException(e.message);
      throw new UnauthorizedException();
    }
  }
}

@Injectable()
export class RolesGuard implements CanActivate {
  constructor(private readonly reflector: Reflector) {}

  canActivate(ctx: ExecutionContext): boolean {
    const roles = this.reflector.getAllAndOverride<Role[]>(ROLES_KEY, [ctx.getHandler(), ctx.getClass()]);
    if (!roles?.length) return true;
    const user: AuthUser | undefined = ctx.switchToHttp().getRequest().user;
    if (!user || !roles.includes(user.role)) throw new ForbiddenException('Sem permissão para esta ação');
    return true;
  }
}
