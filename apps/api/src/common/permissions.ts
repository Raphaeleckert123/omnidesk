import type { Role } from './types.js';

/** Permissões que o administrador pode liberar ou tirar por usuário, além do perfil (admin / supervisor / atendente). */
export const PERMISSIONS = {
  'history.read': { label: 'Ler e pesquisar todo o histórico do cliente durante o atendimento (conversas e gravações)', roles: ['admin', 'supervisor', 'agent'] },
  'reports.view': { label: 'Ver painel e relatórios', roles: ['admin', 'supervisor'] },
  'reports.export': { label: 'Exportar relatórios (CSV)', roles: ['admin', 'supervisor'] },
  'voice.monitor': { label: 'Monitorar ligações (ouvir, sussurrar, entrar e mover de fila)', roles: ['admin', 'supervisor'] },
  'campaigns.manage': { label: 'Gerenciar campanhas', roles: ['admin', 'supervisor'] },
  'customers.import': { label: 'Importar clientes (CSV)', roles: ['admin', 'supervisor'] },
  'customers.export': { label: 'Exportar clientes (CSV)', roles: ['admin', 'supervisor'] },
  'customers.merge': { label: 'Mesclar clientes duplicados', roles: ['admin', 'supervisor'] },
  'customers.fields': { label: 'Gerenciar campos personalizados de clientes', roles: ['admin', 'supervisor'] },
  'customers.delete': { label: 'Excluir clientes', roles: ['admin'] },
  'suppliers.delete': { label: 'Excluir fornecedores', roles: ['admin'] },
  'automation.manage': { label: 'Gerenciar automações', roles: ['admin', 'supervisor'] },
  'tags.manage': { label: 'Gerenciar etiquetas', roles: ['admin', 'supervisor'] },
  'voice.code': { label: 'Receber ligação com código de acesso (WhatsApp, banco...)', roles: ['admin'] },
  'audit.view': { label: 'Ver a auditoria', roles: ['admin'] },
} as const satisfies Record<string, { label: string; roles: readonly Role[] }>;

export type Permission = keyof typeof PERMISSIONS;
export const PERMISSION_KEYS = Object.keys(PERMISSIONS) as Permission[];

export const isPermission = (v: string): v is Permission => v in PERMISSIONS;

/** Permissões padrão do perfil. */
export function roleDefaults(role: Role): Permission[] {
  return PERMISSION_KEYS.filter((k) => (PERMISSIONS[k].roles as readonly Role[]).includes(role));
}

/** Permissões efetivas: padrão do perfil + liberadas − retiradas. O administrador sempre tem todas (não dá para se trancar para fora). */
export function effectivePermissions(role: Role, extra: string[] | null | undefined, revoked: string[] | null | undefined): Permission[] {
  if (role === 'admin') return [...PERMISSION_KEYS];
  const set = new Set<string>(roleDefaults(role));
  for (const p of extra ?? []) set.add(p);
  for (const p of revoked ?? []) set.delete(p);
  return PERMISSION_KEYS.filter((k) => set.has(k));
}

/** Converte a lista desejada de permissões de um usuário em (liberadas, retiradas) em relação ao padrão do perfil. */
export function diffFromRole(role: Role, wanted: Permission[]): { extra: Permission[]; revoked: Permission[] } {
  const base = new Set<Permission>(roleDefaults(role));
  const want = new Set(wanted);
  return { extra: PERMISSION_KEYS.filter((k) => want.has(k) && !base.has(k)), revoked: PERMISSION_KEYS.filter((k) => base.has(k) && !want.has(k)) };
}
