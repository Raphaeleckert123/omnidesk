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
interface NavItem { href: string; label: string; roles?: Role[]; platform?: 'backups' | 'clients'; fullLoad?: boolean }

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
    { href: '/admin/backups', label: 'Backups', roles: ['admin'], platform: 'backups' },
  ] },
  { section: 'Plataforma', items: [
    { href: '/admin/clients', label: 'Empresas clientes', roles: ['admin'], platform: 'clients' },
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
  // No celular o menu vira uma gaveta, que fecha sozinha ao trocar de tela.
  const [menuOpen, setMenuOpen] = useState(false);
  useEffect(() => { setMenuOpen(false); }, [pathname]);
  // Backups e empresas clientes cobrem o servidor inteiro: só aparecem para o administrador da plataforma.
  const [platform, setPlatform] = useState({ backups: false, clients: false });
  useEffect(() => {
    if (user?.role !== 'admin') return;
    api.get<{ canManage: boolean }>('/backups/access').then((r) => setPlatform((p) => ({ ...p, backups: r.canManage }))).catch(() => {});
    api.get<{ canManage: boolean }>('/platform/access').then((r) => setPlatform((p) => ({ ...p, clients: r.canManage }))).catch(() => {});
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

  const current = NAV.flatMap((g) => g.items).find((it) => pathname.startsWith(it.href))?.label ?? (pathname.startsWith('/account') ? 'Minha conta' : 'OmniDesk');

  return (
    <div className="flex h-full flex-col md:flex-row">
      <NotificationWatcher />
      {/* Barra do topo, só no celular */}
      <header className="flex shrink-0 items-center gap-3 border-b border-slate-200 bg-white px-3 py-2 pt-[max(0.5rem,env(safe-area-inset-top))] md:hidden">
        <button onClick={() => setMenuOpen(true)} aria-label="Abrir menu" className="rounded-lg p-2 text-slate-600 hover:bg-slate-100">
          <svg viewBox="0 0 24 24" className="h-5 w-5" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round"><path d="M4 6h16M4 12h16M4 18h16" /></svg>
        </button>
        <div className="min-w-0 flex-1 truncate font-semibold">{current}</div>
        <span title={available ? 'Disponível' : 'Em pausa'} className={cx('h-2.5 w-2.5 rounded-full', available ? 'bg-emerald-500' : 'bg-amber-500')} />
        {!connected && <span title="Sem conexão em tempo real" className="h-2.5 w-2.5 rounded-full bg-red-500" />}
      </header>
      {menuOpen && <div className="fixed inset-0 z-30 bg-slate-900/40 md:hidden" onClick={() => setMenuOpen(false)} aria-hidden />}
      <aside className={cx(
        'fixed inset-y-0 left-0 z-40 flex w-72 max-w-[85vw] flex-col border-r border-slate-200 bg-white transition-transform md:static md:z-auto md:w-60 md:translate-x-0 md:transition-none',
        menuOpen ? 'translate-x-0 shadow-xl' : '-translate-x-full',
      )}>
        <div className="flex items-center gap-2 px-5 py-4">
          <div className="flex h-8 w-8 items-center justify-center rounded-lg bg-brand-600 font-bold text-white">O</div>
          <div className="min-w-0">
            <div className="font-semibold leading-tight">OmniDesk</div>
            <div className="truncate text-xs text-slate-500">{user.tenantName}</div>
          </div>
        </div>

        <nav className="flex-1 space-y-5 overflow-y-auto px-3 py-2">
          {NAV.map((group, i) => {
            const items = group.items.filter((it) => (!it.roles || it.roles.includes(user.role)) && (!it.platform || platform[it.platform]));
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
      <main className={cx('min-h-0 min-w-0 flex-1', pathname.startsWith('/inbox') || /^\/admin\/flows\/[^/]+/.test(pathname) ? 'overflow-hidden' : 'overflow-y-auto p-4 pb-[max(1rem,env(safe-area-inset-bottom))] md:p-8')}>
        {children}
      </main>
    </div>
  );
}

