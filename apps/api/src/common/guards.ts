import { sel } from './types.js';
import { CanActivate, ExecutionContext, ForbiddenException, Injectable, UnauthorizedException } from '@nestjs/common';
import { Reflector } from '@nestjs/core';
import { JwtService } from '@nestjs/jwt';
import { InjectRepository } from '@nestjs/typeorm';
import { Repository } from 'typeorm';
import { config } from '../config.js';
import { User } from '../entities/index.js';
import { API_SCOPE_KEY, CAN_KEY, IS_PUBLIC, ROLES_KEY } from './decorators.js';
import { effectivePermissions } from './permissions.js';
import { ApiKeysService, looksLikeApiKey } from '../integrations/api-keys.service.js';
import { RedisService } from './redis.service.js';
import { HoneypotService } from '../security/honeypot.service.js';
import type { AuthUser, Role } from './types.js';

/** Chave no Redis que marca uma sessão encerrada (logout) até o token de acesso dela expirar. */
export const revokedSessionKey = (sid: string) => `rv:sid:${sid}`;

interface CachedState { tid: string; active: boolean; ver: number; role: Role; permissions: string[]; at: number }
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

  async verify(token: string): Promise<AuthUser> {
    const payload = await this.jwt.verifyAsync(token, { secret: config.jwtAccessSecret });
    if (payload.typ !== 'access') throw new Error('tipo de token inválido');
    const state = await this.state(payload.sub);
    if (!state?.active || state.ver !== payload.ver) throw new Error('sessão revogada');
    if (payload.sid && (await this.redis.client.exists(revokedSessionKey(payload.sid)))) throw new Error('sessão encerrada');
    if (state.tid !== payload.tid) throw new Error('empresa do token não confere');
    return { id: payload.sub, tenantId: state.tid, role: state.role, permissions: state.permissions, name: payload.name, sid: payload.sid };
  }

  invalidate(userId: string) {
    this.cache.delete(userId);
  }

  private async state(userId: string): Promise<CachedState | null> {
    const hit = this.cache.get(userId);
    if (hit && Date.now() - hit.at < STATE_TTL_MS) return hit;
    const u = await this.users.findOne({ where: { id: userId }, select: sel<User>('id', 'tenantId', 'active', 'tokenVersion', 'role', 'permissionsExtra', 'permissionsRevoked') });
    if (!u) return null;
    const s = { tid: u.tenantId, active: u.active, ver: u.tokenVersion, role: u.role, permissions: effectivePermissions(u.role, u.permissionsExtra, u.permissionsRevoked), at: Date.now() };
    this.cache.set(userId, s);
    if (this.cache.size > 10_000) this.cache.clear();
    return s;
  }
}

/** Guard global: exige access token válido, exceto em rotas @Public(). */
@Injectable()
export class JwtAuthGuard implements CanActivate {
  constructor(private readonly reflector: Reflector, private readonly tokens: TokenVerifier, private readonly apiKeys: ApiKeysService, private readonly honeypot: HoneypotService) {}

  async canActivate(ctx: ExecutionContext): Promise<boolean> {
    const isPublic = this.reflector.getAllAndOverride<boolean>(IS_PUBLIC, [ctx.getHandler(), ctx.getClass()]);
    if (isPublic) return true;

    const req = ctx.switchToHttp().getRequest();
    const header: string | undefined = req.headers.authorization;
    const bearer = header?.startsWith('Bearer ') ? header.slice(7).trim() : undefined;
    const xKey = typeof req.headers['x-api-key'] === 'string' ? (req.headers['x-api-key'] as string).trim() : undefined;
    const key = looksLikeApiKey(bearer) ? bearer : xKey;
    // Chave de API falsa publicada de propósito: quem a usa é bot varrendo o GitHub.
    if (this.honeypot.isCanaryKey(key)) {
      await this.honeypot.trip('canary_key', req.ip, { path: req.path });
      throw new UnauthorizedException('Chave de API inválida, revogada ou fora dos IPs permitidos');
    }
    const scope = this.reflector.getAllAndOverride<string>(API_SCOPE_KEY, [ctx.getHandler(), ctx.getClass()]);
    if (scope) {
      // API pública: só chave de API (nunca o login de um usuário do painel).
      if (!looksLikeApiKey(key)) throw new UnauthorizedException('Envie a chave de API (Authorization: Bearer odk_... ou X-Api-Key)');
      const user = await this.apiKeys.verify(key, req.ip);
      if (!user) throw new UnauthorizedException('Chave de API inválida, revogada ou fora dos IPs permitidos');
      if (!user.apiKey!.scopes.includes(scope)) throw new ForbiddenException(`A chave não tem a permissão ${scope}`);
      req.user = user;
      return true;
    }
    if (key) throw new UnauthorizedException('Chave de API só vale na API pública (/api/v1)');
    if (!header?.startsWith('Bearer ')) throw new UnauthorizedException();
    try {
      req.user = await this.tokens.verify(header.slice(7));
      return true;
    } catch {
      throw new UnauthorizedException();
    }
  }
}

@Injectable()
export class RolesGuard implements CanActivate {
  constructor(private readonly reflector: Reflector) {}

  canActivate(ctx: ExecutionContext): boolean {
    const roles = this.reflector.getAllAndOverride<Role[]>(ROLES_KEY, [ctx.getHandler(), ctx.getClass()]);
    const perms = this.reflector.getAllAndOverride<string[]>(CAN_KEY, [ctx.getHandler(), ctx.getClass()]);
    if (!roles?.length && !perms?.length) return true;
    const user: AuthUser | undefined = ctx.switchToHttp().getRequest().user;
    if (!user) throw new ForbiddenException('Sem permissão para esta ação');
    if (roles?.length && !roles.includes(user.role)) throw new ForbiddenException('Sem permissão para esta ação');
    if (perms?.length && !perms.every((p) => user.permissions?.includes(p))) throw new ForbiddenException('Sem permissão para esta ação');
    return true;
  }
}
