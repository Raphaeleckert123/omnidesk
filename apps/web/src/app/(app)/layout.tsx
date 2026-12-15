'use client';

import Link from 'next/link';
import { usePathname, useRouter } from 'next/navigation';
import { useEffect, useState, type ReactNode } from 'react';
import { NotificationInvite, NotificationWatcher } from '@/components/notifications';
import { Avatar, cx } from '@/components/ui';
import { api } from '@/lib/api';
import { useAuth } from '@/lib/auth';
import { SocketProvider, useSocket, useSocketEvent } from '@/lib/socket';
import { ROLE_LABEL, type Role } from '@/lib/types';

/** fullLoad: abre com recarga da página, para valerem os cabeçalhos de segurança próprios daquela tela. */
interface NavItem { href: string; label: string; roles?: Role[]; platform?: boolean; fullLoad?: boolean }

const NAV: { section?: string; items: NavItem[] }[] = [
  { items: [
    { href: '/inbox', label: 'Atendimentos' },
    { href: '/dashboard', label: 'Painel', roles: ['admin', 'supervisor'] },
  ] },
  { section: 'Configurações', items: [
    { href: '/admin/users', label: 'Usuários', roles: ['admin'] },
    { href: '/admin/departments', label: 'Setores', roles: ['admin'] },
    { href: '/admin/channels', label: 'Canais', roles: ['admin'], fullLoad: true },
    { href: '/admin/flows', label: 'Fluxos (chatbot/URA)', roles: ['admin'] },
    { href: '/admin/business-hours', label: 'Horário de atendimento', roles: ['admin'] },
    { href: '/admin/ai', label: 'Inteligência artificial', roles: ['admin'] },
    { href: '/admin/knowledge', label: 'Base de conhecimento', roles: ['admin', 'supervisor'] },
    { href: '/admin/quick-replies', label: 'Respostas rápidas', roles: ['admin', 'supervisor'] },
    { href: '/admin/audit', label: 'Auditoria', roles: ['admin'] },
    { href: '/admin/backups', label: 'Backups', roles: ['admin'], platform: true },
  ] },
];

export default function AppLayout({ children }: { children: ReactNode }) {
  const { user, loading } = useAuth();
  const router = useRouter();

  useEffect(() => { if (!loading && !user) router.replace('/login'); }, [loading, user, router]);

  if (loading || !user) {
    return <div className="flex h-full items-center justify-center text-sm text-slate-500">Carregando...</div>;
  }
  return (
    <SocketProvider>
      <Shell>{children}</Shell>
    </SocketProvider>
  );
}

function Shell({ children }: { children: ReactNode }) {
  const { user, logout, setUser } = useAuth();
  const { connected } = useSocket();
  const pathname = usePathname();
  const router = useRouter();
  const [busy, setBusy] = useState(false);
  // Backups cobrem o servidor inteiro: o menu só aparece para o administrador da plataforma.
  const [platformAdmin, setPlatformAdmin] = useState(false);
  useEffect(() => {
    if (user?.role !== 'admin') return;
    api.get<{ canManage: boolean }>('/backups/access').then((r) => setPlatformAdmin(r.canManage)).catch(() => {});
  }, [user?.role]);

  useSocketEvent<{ status: 'available' | 'paused' }>('agent_status', ({ status }) => user && setUser({ ...user, agentStatus: status }));

  if (!user) return null;
  const available = user.agentStatus === 'available';

  async function toggleStatus() {
    setBusy(true);
    try {
      const { status } = await api.patch<{ status: 'available' | 'paused' }>('/users/me/status', { status: available ? 'paused' : 'available' });
      setUser({ ...user!, agentStatus: status });
    } finally {
      setBusy(false);
    }
  }

  return (
    <div className="flex h-full">
      <NotificationWatcher />
      <aside className="flex w-60 shrink-0 flex-col border-r border-slate-200 bg-white">
        <div className="flex items-center gap-2 px-5 py-4">
          <div className="flex h-8 w-8 items-center justify-center rounded-lg bg-brand-600 font-bold text-white">O</div>
          <div className="min-w-0">
            <div className="font-semibold leading-tight">OmniDesk</div>
            <div className="truncate text-xs text-slate-500">{user.tenantName}</div>
          </div>
        </div>

        <nav className="flex-1 space-y-5 overflow-y-auto px-3 py-2">
          {NAV.map((group, i) => {
            const items = group.items.filter((it) => (!it.roles || it.roles.includes(user.role)) && (!it.platform || platformAdmin));
            if (!items.length) return null;
            return (
              <div key={i}>
                {group.section && <div className="mb-1 px-2 text-xs font-semibold uppercase tracking-wide text-slate-400">{group.section}</div>}
                {items.map((it) => {
                  const cls = cx('block rounded-lg px-3 py-2 text-sm', pathname.startsWith(it.href) ? 'bg-brand-50 font-medium text-brand-700' : 'text-slate-600 hover:bg-slate-100');
                  // Canais usa a janela da Meta, que só é liberada nos cabeçalhos daquela página.
                  return it.fullLoad
                    ? <a key={it.href} href={it.href} className={cls}>{it.label}</a>
                    : <Link key={it.href} href={it.href} className={cls}>{it.label}</Link>;
                })}
              </div>
            );
          })}
        </nav>

        <div className="space-y-3 border-t border-slate-200 p-3">
          <button onClick={toggleStatus} disabled={busy}
            className={cx('flex w-full items-center justify-between rounded-lg px-3 py-2 text-sm font-medium', available ? 'bg-emerald-50 text-emerald-800' : 'bg-amber-50 text-amber-800')}>
            <span className="flex items-center gap-2">
              <span className={cx('h-2.5 w-2.5 rounded-full', available ? 'bg-emerald-500' : 'bg-amber-500')} />
              {available ? 'Disponível' : 'Em pausa'}
            </span>
            <span className="text-xs opacity-70">alterar</span>
          </button>
          <NotificationInvite />
          {!connected && <div className="rounded-lg bg-red-50 px-3 py-2 text-xs text-red-700">Sem conexão em tempo real. Reconectando...</div>}
          <Link href="/account" className="flex items-center gap-2 rounded-lg px-2 py-1.5 hover:bg-slate-100">
            <Avatar name={user.name} className="h-8 w-8 text-xs" />
            <div className="min-w-0 flex-1">
              <div className="truncate text-sm font-medium">{user.name}</div>
              <div className="text-xs text-slate-500">{ROLE_LABEL[user.role]}</div>
            </div>
          </Link>
          <button onClick={async () => { await logout(); router.replace('/login'); }} className="w-full rounded-lg px-3 py-1.5 text-left text-sm text-slate-500 hover:bg-slate-100">
            Sair
          </button>
        </div>
      </aside>
      <main className={cx('min-w-0 flex-1', pathname.startsWith('/inbox') || /^\/admin\/flows\/[^/]+/.test(pathname) ? 'overflow-hidden' : 'overflow-y-auto p-8')}>
        {children}
      </main>
    </div>
  );
}

