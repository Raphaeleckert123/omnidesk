import { createParamDecorator, ExecutionContext, SetMetadata } from '@nestjs/common';
import type { Permission } from './permissions.js';
import type { Role } from './types.js';

export const IS_PUBLIC = 'isPublic';
/** Rota sem autenticação de usuário (login, webchat público, webhooks). */
export const Public = () => SetMetadata(IS_PUBLIC, true);

export const ROLES_KEY = 'roles';
/** Restringe a rota aos perfis informados. */
export const Roles = (...roles: Role[]) => SetMetadata(ROLES_KEY, roles);

export const CAN_KEY = 'can';
/** Exige TODAS as permissões informadas (padrão do perfil + ajustes do administrador). */
export const Can = (...perms: Permission[]) => SetMetadata(CAN_KEY, perms);

export const CurrentUser = createParamDecorator((_: unknown, ctx: ExecutionContext) => {
  return ctx.switchToHttp().getRequest().user;
});

export const ClientIp = createParamDecorator((_: unknown, ctx: ExecutionContext) => {
  const req = ctx.switchToHttp().getRequest();
  return req.ip as string;
});

export const API_SCOPE_KEY = 'apiScope';
/** Rota da API pública (/api/v1): só aceita chave de API com esta permissão. */
export const ApiScope = (scope: string) => SetMetadata(API_SCOPE_KEY, scope);
