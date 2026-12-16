'use client';

import Link from 'next/link';
import { usePathname, useRouter } from 'next/navigation';
import { useEffect, useState, type ComponentType, type ReactNode } from 'react';
import {
  IconBook, IconBuilding, IconChart, IconChevronLeft, IconChevronRight, IconClock, IconDatabase, IconFlow, IconInbox, IconLogout, IconMonitor,
  IconMoon, IconPhone, IconPlug, IconReply, IconShield, IconSparkles, IconSun, IconSwitchboard, IconUsers,
} from '@/components/icons';
import { PhoneDock, PhoneStatusButton } from '@/components/PhoneWidget';
import { SoundAlerts } from '@/components/sound-alerts';
import { Avatar, cx } from '@/components/ui';
import { api } from '@/lib/api';
import { useAuth } from '@/lib/auth';
import { PhoneProvider } from '@/lib/phone';
import { SocketProvider, useSocket, useSocketEvent } from '@/lib/socket';
import { useTheme, type ThemeMode } from '@/lib/theme';
import { ROLE_LABEL, type Role } from '@/lib/types';

interface NavItem { href: string; label: string; icon: ComponentType<{ size?: number }>; roles?: Role[]; platform?: boolean }
const MENU_KEY = 'omnidesk:menu-recolhido';

const NAV: { section?: string; items: NavItem[] }[] = [
  { items: [
    { href: '/inbox', label: 'Atendimentos', icon: IconInbox },
    { href: '/dashboard', label: 'Painel', icon: IconChart, roles: ['admin', 'supervisor'] },
    { href: '/voice', label: 'Telefone', icon: IconPhone },
  ] },
  { section: 'Configurações', items: [
    { href: '/admin/users', label: 'Usuários', icon: IconUsers, roles: ['admin'] },
    { href: '/admin/departments', label: 'Setores', icon: IconBuilding, roles: ['admin'] },
    { href: '/admin/channels', label: 'Canais', icon: IconPlug, roles: ['admin'] },
    { href: '/admin/voice', label: 'Telefonia (PABX)', icon: IconSwitchboard, roles: ['admin'] },
    { href: '/admin/flows', label: 'Fluxos (chatbot/URA)', icon: IconFlow, roles: ['admin'] },
    { href: '/admin/business-hours', label: 'Horário de atendimento', icon: IconClock, roles: ['admin'] },
    { href: '/admin/ai', label: 'Inteligência artificial', icon: IconSparkles, roles: ['admin'] },
    { href: '/admin/knowledge', label: 'Base de conhecimento', icon: IconBook, roles: ['admin', 'supervisor'] },
    { href: '/admin/quick-replies', label: 'Respostas rápidas', icon: IconReply, roles: ['admin', 'supervisor'] },
    { href: '/admin/audit', label: 'Auditoria', icon: IconShield, roles: ['admin'] },
    { href: '/admin/backups', label: 'Backups', icon: IconDatabase, roles: ['admin'], platform: true },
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
      <PhoneProvider>
        <Shell>{children}</Shell>
      </PhoneProvider>
    </SocketProvider>
  );
}

function Shell({ children }: { children: ReactNode }) {
  const { user, logout, setUser } = useAuth();
  const { connected } = useSocket();
  const pathname = usePathname();
  const router = useRouter();
  const [busy, setBusy] = useState(false);
  const [collapsed, setCollapsed] = useState(false);
  useEffect(() => { setCollapsed(localStorage.getItem(MENU_KEY) === '1'); }, []);
  function toggleMenu() {
    setCollapsed((c) => {
      try { localStorage.setItem(MENU_KEY, c ? '0' : '1'); } catch { /* sem armazenamento */ }
      return !c;
    });
  }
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
      <aside className={cx('flex shrink-0 flex-col border-r border-slate-200 bg-white transition-[width] duration-200', collapsed ? 'w-16' : 'w-60')}>
        <div className="rgb-line h-0.5" />
        <div className={cx('flex items-center gap-2 py-4', collapsed ? 'justify-center px-2' : 'px-5')}>
          <div className="rgb-flow flex h-8 w-8 shrink-0 items-center justify-center rounded-lg font-bold text-on-brand shadow-sm">O</div>
          {!collapsed && (
            <div className="min-w-0">
              <div className="font-semibold leading-tight">OmniDesk</div>
              <div className="truncate text-xs text-slate-500">{user.tenantName}</div>
            </div>
          )}
        </div>

        <nav className={cx('flex-1 space-y-5 overflow-y-auto py-2', collapsed ? 'px-2' : 'px-3')}>
          {NAV.map((group, i) => {
            const items = group.items.filter((it) => (!it.roles || it.roles.includes(user.role)) && (!it.platform || platformAdmin));
            if (!items.length) return null;
            return (
              <div key={i} className="space-y-0.5">
                {group.section && (collapsed
                  ? <div className="mx-2 mb-2 border-t border-slate-200" />
                  : <div className="mb-1 px-2 text-xs font-semibold uppercase tracking-wide text-slate-400">{group.section}</div>)}
                {items.map((it) => {
                  const active = pathname.startsWith(it.href);
                  const Icon = it.icon;
                  return (
                    <Link key={it.href} href={it.href} title={collapsed ? it.label : undefined}
                      className={cx('group relative flex items-center gap-2.5 rounded-lg py-2 text-sm transition', collapsed ? 'justify-center px-2' : 'px-3',
                        active ? 'bg-brand-50 font-medium text-brand-700' : 'text-slate-600 hover:bg-slate-100')}>
                      {active && <span className="rgb-flow absolute inset-y-1.5 left-0 w-0.5 rounded-full" />}
                      <Icon size={18} />
                      {!collapsed && <span className="truncate">{it.label}</span>}
                    </Link>
                  );
                })}
              </div>
            );
          })}
        </nav>

        <div className={cx('space-y-2 border-t border-slate-200', collapsed ? 'p-2' : 'p-3')}>
          <PhoneStatusButton collapsed={collapsed} />
          <SoundAlerts compact={collapsed} />
          <button onClick={toggleStatus} disabled={busy} title={collapsed ? (available ? 'Disponível (clique para pausar)' : 'Em pausa (clique para ficar disponível)') : undefined}
            className={cx('flex w-full items-center justify-between rounded-lg py-2 text-sm font-medium transition', collapsed ? 'justify-center px-2' : 'px-3',
              available ? 'bg-emerald-50 text-emerald-800' : 'bg-amber-50 text-amber-800')}>
            <span className="flex items-center gap-2">
              <span className={cx('h-2.5 w-2.5 rounded-full', available ? 'bg-emerald-500' : 'bg-amber-500')} />
              {!collapsed && (available ? 'Disponível' : 'Em pausa')}
            </span>
            {!collapsed && <span className="text-xs opacity-70">alterar</span>}
          </button>
          {!connected && (
            <div className="rounded-lg bg-red-50 px-3 py-2 text-xs text-red-700" title="Sem conexão em tempo real. Reconectando...">
              {collapsed ? '⚠' : 'Sem conexão em tempo real. Reconectando...'}
            </div>
          )}
          <ThemeSwitch collapsed={collapsed} />
          <Link href="/account" title={collapsed ? user.name : undefined} className={cx('flex items-center gap-2 rounded-lg py-1.5 hover:bg-slate-100', collapsed ? 'justify-center px-1' : 'px-2')}>
            <Avatar name={user.name} className="h-8 w-8 text-xs" />
            {!collapsed && (
              <div className="min-w-0 flex-1">
                <div className="truncate text-sm font-medium">{user.name}</div>
                <div className="text-xs text-slate-500">{ROLE_LABEL[user.role]}</div>
              </div>
            )}
          </Link>
          <div className={cx('flex gap-1', collapsed && 'flex-col')}>
            <button onClick={async () => { await logout(); router.replace('/login'); }} title="Sair do sistema"
              className={cx('flex flex-1 items-center gap-2 rounded-lg py-1.5 text-sm text-slate-500 hover:bg-slate-100', collapsed ? 'justify-center px-2' : 'px-3')}>
              <IconLogout size={16} />{!collapsed && 'Sair'}
            </button>
            <button onClick={() => toggleMenu()} title={collapsed ? 'Expandir menu' : 'Recolher menu'} aria-label={collapsed ? 'Expandir menu' : 'Recolher menu'}
              className="flex items-center justify-center rounded-lg px-2 py-1.5 text-slate-500 hover:bg-slate-100">
              {collapsed ? <IconChevronRight size={16} /> : <IconChevronLeft size={16} />}
            </button>
          </div>
        </div>
      </aside>
      <main className={cx('min-w-0 flex-1', pathname.startsWith('/inbox') || /^\/admin\/flows\/[^/]+/.test(pathname) ? 'overflow-hidden' : 'overflow-y-auto p-8')}>
        {children}
      </main>
      <PhoneDock />
    </div>
  );
}

const THEME_OPTIONS: { mode: ThemeMode; label: string; icon: ComponentType<{ size?: number }> }[] = [
  { mode: 'light', label: 'Claro', icon: IconSun },
  { mode: 'dark', label: 'Escuro', icon: IconMoon },
  { mode: 'system', label: 'Automático (do sistema)', icon: IconMonitor },
];

/** Claro / escuro / automático e a animação de cores (gradiente azul que percorre o RGB). */
function ThemeSwitch({ collapsed }: { collapsed: boolean }) {
  const { prefs, setMode, setRgb } = useTheme();
  if (collapsed) {
    const i = THEME_OPTIONS.findIndex((o) => o.mode === prefs.mode);
    const next = THEME_OPTIONS[(i + 1) % THEME_OPTIONS.length]!;
    const Cur = THEME_OPTIONS[i]?.icon ?? IconMonitor;
    return (
      <button type="button" onClick={() => setMode(next.mode)} title={`Tema: ${THEME_OPTIONS[i]?.label}. Clique para ${next.label.toLowerCase()}`}
        className="flex w-full items-center justify-center rounded-lg px-2 py-1.5 text-slate-500 hover:bg-slate-100">
        <Cur size={16} />
      </button>
    );
  }
  return (
    <div className="flex items-center gap-1">
      <div className="flex flex-1 gap-0.5 rounded-lg bg-slate-100 p-0.5" role="radiogroup" aria-label="Tema">
        {THEME_OPTIONS.map(({ mode, label, icon: Icon }) => (
          <button key={mode} type="button" role="radio" aria-checked={prefs.mode === mode} title={label} onClick={() => setMode(mode)}
            className={cx('flex flex-1 items-center justify-center rounded-md py-1 transition', prefs.mode === mode ? 'bg-white text-brand-700 shadow-sm' : 'text-slate-500 hover:text-slate-700')}>
            <Icon size={15} />
          </button>
        ))}
      </div>
      <button type="button" onClick={() => setRgb(!prefs.rgb)} aria-pressed={prefs.rgb}
        title={prefs.rgb ? 'Animação de cores ligada (clique para desligar)' : 'Animação de cores desligada (clique para ligar)'}
        className={cx('h-7 w-7 shrink-0 rounded-lg transition', prefs.rgb ? 'rgb-flow shadow-sm' : 'bg-slate-200')}>
        <span className="sr-only">Animação de cores</span>
      </button>
    </div>
  );
}
