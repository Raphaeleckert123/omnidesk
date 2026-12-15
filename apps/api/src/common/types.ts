export const ROLES = ['admin', 'supervisor', 'agent'] as const;
export type Role = (typeof ROLES)[number];

/** Usuário autenticado extraído do access token. */
export interface AuthUser {
  id: string;
  tenantId: string;
  role: Role;
  /** Sessão (família de refresh tokens) a que o token de acesso pertence. */
  sid?: string;
  name: string;
}

/** Visitante do webchat extraído do token do widget. */
export interface VisitorAuth {
  contactId: string;
  tenantId: string;
  channelId: string;
}

export function isSupervisor(user: AuthUser): boolean {
  return user.role === 'admin' || user.role === 'supervisor';
}

/** Monta o `select` do TypeORM (formato objeto exigido a partir da v1). */
export function sel<T>(...keys: (keyof T & string)[]): { [K in keyof T]?: true } {
  return Object.fromEntries(keys.map((k) => [k, true])) as { [K in keyof T]?: true };
}
