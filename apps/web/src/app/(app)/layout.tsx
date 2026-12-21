'use client';

import Link from 'next/link';
import { usePathname, useRouter } from 'next/navigation';
import { useEffect, useState, type ComponentType, type ReactNode } from 'react';
import {
  IconBolt, IconBook, IconBuilding, IconChart, IconChevronLeft, IconChevronRight, IconClock, IconDatabase, IconFlow, IconIdCard, IconLock, IconCode, IconInbox, IconLogout, IconTruck, IconMegaphone, IconMonitor,
  IconMoon, IconPhone, IconPlug, IconReply, IconShield, IconSparkles, IconStar, IconSun, IconTarget, IconSwitchboard, IconTag, IconUsers,
} from '@/components/icons';
import { PhoneDock, PhoneStatusButton } from '@/components/PhoneWidget';
import { WaCallDock } from '@/components/WaCallDock';
import { CodeCallCenter } from '@/components/code-call';
import { SoundAlerts } from '@/components/sound-alerts';
import { Avatar, cx } from '@/components/ui';
import { api } from '@/lib/api';
import { useAuth } from '@/lib/auth';
import { PhoneProvider } from '@/lib/phone';
import { AiBreakerBanner } from '@/components/ai-breaker';
import { IncidentBanner } from '@/components/incident';
import { SocketProvider, useSocket, useSocketEvent } from '@/lib/socket';
import { playSound } from '@/lib/sounds';
import { useTheme, type ThemeMode } from '@/lib/theme';
import { ROLE_LABEL, type Role } from '@/lib/types';

interface NavItem { href: string; label: string; icon: ComponentType<{ size?: number }>; roles?: Role[]; /** Se definida, vale no lugar do perfil: o administrador pode liberar ou retirar por usuário. */ perm?: string; platform?: boolean }
const MENU_KEY = 'omnidesk:menu-recolhido';

const NAV: { section?: string; items: NavItem[] }[] = [
  { items: [
    { href: '/inbox', label: 'Atendimentos', icon: IconInbox },
    { href: '/customers', label: 'Clientes', icon: IconIdCard },
    { href: '/suppliers', label: 'Fornecedores', icon: IconTruck },
    { href: '/dashboard', label: 'Painel', icon: IconChart, perm: 'reports.view' },
    { href: '/reports', label: 'Relatórios', icon: IconChart, perm: 'reports.view' },
    { href: '/voice', label: 'Telefone', icon: IconPhone },
    { href: '/quality', label: 'Qualidade', icon: IconTarget },
    { href: '/campaigns', label: 'Campanhas', icon: IconMegaphone, perm: 'campaigns.manage' },
  ] },
  { section: 'Configurações', items: [
    { href: '/admin/automations', label: 'Automações', icon: IconBolt, perm: 'automation.manage' },
    { href: '/admin/users', label: 'Usuários', icon: IconUsers, roles: ['admin'] },
    { href: '/admin/departments', label: 'Setores', icon: IconBuilding, roles: ['admin'] },
    { href: '/admin/channels', label: 'Canais', icon: IconPlug, roles: ['admin'] },
    { href: '/admin/voice', label: 'Telefonia (PABX)', icon: IconSwitchboard, roles: ['admin'] },
    { href: '/admin/flows', label: 'Fluxos (chatbot/URA)', icon: IconFlow, roles: ['admin'] },
    { href: '/admin/business-hours', label: 'Horário de atendimento', icon: IconClock, roles: ['admin'] },
    { href: '/admin/ai', label: 'Inteligência artificial', icon: IconSparkles, roles: ['admin'] },
    { href: '/admin/csat', label: 'Pesquisa de satisfação', icon: IconStar, roles: ['admin'] },
    { href: '/admin/knowledge', label: 'Base de conhecimento', icon: IconBook, roles: ['admin', 'supervisor'] },
    { href: '/admin/quick-replies', label: 'Respostas rápidas', icon: IconReply, roles: ['admin', 'supervisor'] },
    { href: '/admin/tags', label: 'Etiquetas', icon: IconTag, perm: 'tags.manage' },
    { href: '/admin/integrations', label: 'Integrações (API)', icon: IconCode, roles: ['admin'] },
    { href: '/admin/privacy', label: 'Privacidade (LGPD)', icon: IconLock, roles: ['admin'] },
    { href: '/admin/audit', label: 'Auditoria', icon: IconShield, perm: 'audit.view' },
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
  const [collapsedPref, setCollapsed] = useState(false);
  useEffect(() => { setCollapsed(localStorage.getItem(MENU_KEY) === '1'); }, []);
  // Celular: o menu vira gaveta (sempre expandida) aberta pelo botão da barra do topo.
  const [mobile, setMobile] = useState(false);
  const [drawer, setDrawer] = useState(false);
  useEffect(() => {
    const mq = window.matchMedia('(max-width: 767px)');
    const on = () => setMobile(mq.matches);
    on(); mq.addEventListener('change', on);
    return () => mq.removeEventListener('change', on);
  }, []);
  useEffect(() => { setDrawer(false); }, [pathname]);
  const collapsed = collapsedPref && !mobile;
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

  // Sinal de abuso (login antigo ou chave de API inexistente): aviso para administradores e supervisores.
  const [securityAlert, setSecurityAlert] = useState<{ kind: string; ip: string | null; at: string } | null>(null);
  useSocketEvent<{ kind: string; ip: string | null; at: string }>('security_alert', (a) => { setSecurityAlert(a); playSound('queue'); });

  // Flood de atendimentos: canal em contenção ou cliente silenciado (supervisores e administradores).
  const [floodAlert, setFloodAlert] = useState<{ kind: string; channel: string; contact?: string; minutes?: number } | null>(null);
  useSocketEvent<{ kind: string; channel: string; contact?: string; minutes?: number }>('flood_alert', (a) => {
    if (a.kind === 'released') { setFloodAlert(null); return; }
    setFloodAlert(a); playSound('queue');
  });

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
    <div className="print-shell flex h-full flex-col md:flex-row">
      <header className="flex shrink-0 items-center gap-3 border-b border-slate-200 bg-white px-3 py-2 md:hidden">
        <button type="button" onClick={() => setDrawer(true)} aria-label="Abrir menu" className="rounded-md p-1.5 text-xl leading-none text-slate-700 hover:bg-slate-100">☰</button>
        <div className="rgb-flow flex h-6 w-6 items-center justify-center rounded-md text-xs font-bold text-on-brand">O</div>
        <span className="text-sm font-semibold text-slate-900">OmniDesk</span>
        <span className={cx('ml-auto h-2 w-2 rounded-full', available ? 'bg-emerald-500' : 'bg-amber-500')} title={available ? 'Disponível' : 'Em pausa'} />
      </header>
      {drawer && <div className="fixed inset-0 z-30 bg-black/40 md:hidden" onClick={() => setDrawer(false)} aria-hidden />}
      <aside className={cx('flex shrink-0 flex-col border-r border-slate-200 bg-white transition-[width,transform] duration-200',
        'max-md:fixed max-md:inset-y-0 max-md:left-0 max-md:z-40 max-md:w-64 max-md:shadow-xl', drawer ? 'max-md:translate-x-0' : 'max-md:-translate-x-full',
        collapsed ? 'w-14' : 'w-56')}>
        <div className="rgb-line h-0.5" />
        <div className={cx('flex items-center gap-2 py-2.5', collapsed ? 'justify-center px-2' : 'px-4')}>
          <div className="rgb-flow flex h-7 w-7 shrink-0 items-center justify-center rounded-lg text-sm font-bold text-on-brand shadow-sm">O</div>
          {!collapsed && (
            <div className="min-w-0">
              <div className="text-sm font-semibold leading-tight text-slate-900">OmniDesk</div>
              <div className="truncate text-[11px] text-slate-500">{user.tenantName}</div>
            </div>
          )}
        </div>

        <nav className={cx('flex-1 space-y-2.5 overflow-y-auto pb-2 [@media(max-height:820px)]:space-y-1.5', collapsed ? 'px-1.5' : 'px-2')}>
          {NAV.map((group, i) => {
            const items = group.items.filter((it) => (it.perm ? !!user.permissions?.includes(it.perm) : !it.roles || it.roles.includes(user.role)) && (!it.platform || platformAdmin));
            if (!items.length) return null;
            return (
              <div key={i} className="space-y-px">
                {group.section && (collapsed
                  ? <div className="mx-2 mb-1.5 border-t border-slate-200" />
                  : <div className="mb-1 px-2.5 text-[11px] font-semibold uppercase tracking-wide text-slate-500">{group.section}</div>)}
                {items.map((it) => {
                  const active = pathname.startsWith(it.href);
                  const Icon = it.icon;
                  return (
                    <Link key={it.href} href={it.href} title={collapsed ? it.label : undefined}
                      className={cx('group relative flex items-center gap-2 rounded-md py-[5px] text-[13px] leading-5 transition [@media(max-height:820px)]:py-[2px]', collapsed ? 'justify-center px-2' : 'px-2.5',
                        active ? 'bg-brand-50 font-semibold text-brand-700' : 'font-medium text-slate-700 hover:bg-slate-100 hover:text-slate-900')}>
                      {active && <span className="rgb-flow absolute inset-y-1 left-0 w-0.5 rounded-full" />}
                      <Icon size={16} />
                      {!collapsed && <span className="truncate">{it.label}</span>}
                    </Link>
                  );
                })}
              </div>
            );
          })}
        </nav>

        <div className={cx('space-y-1.5 border-t border-slate-200', collapsed ? 'p-1.5' : 'p-2')}>
          {!connected && (
            <div className="rounded-md bg-red-50 px-2.5 py-1.5 text-[11px] text-red-700" title="Sem conexão em tempo real. Reconectando...">
              {collapsed ? '⚠' : 'Sem conexão em tempo real. Reconectando...'}
            </div>
          )}
          <div className={cx('flex gap-1', collapsed && 'flex-col')}>
            <button onClick={toggleStatus} disabled={busy} title={available ? 'Disponível (clique para pausar)' : 'Em pausa (clique para ficar disponível)'}
              className={cx('flex flex-1 items-center gap-2 rounded-md py-1.5 text-[13px] font-medium transition', collapsed ? 'justify-center px-2' : 'px-2.5',
                available ? 'bg-emerald-50 text-emerald-800' : 'bg-amber-50 text-amber-800')}>
              <span className={cx('h-2 w-2 shrink-0 rounded-full', available ? 'bg-emerald-500' : 'bg-amber-500')} />
              {!collapsed && (available ? 'Disponível' : 'Em pausa')}
            </button>
            <div className={collapsed ? '' : 'w-9 shrink-0'}><PhoneStatusButton collapsed /></div>
          </div>
          <div className={cx('flex gap-1', collapsed && 'flex-col')}>
            <div className="min-w-0 flex-1"><SoundAlerts compact={collapsed} /></div>
            <ThemeSwitch collapsed={collapsed} />
          </div>
          <div className={cx('flex items-center gap-0.5', collapsed && 'flex-col')}>
            <Link href="/account" title={user.name} className={cx('flex min-w-0 items-center gap-2 rounded-md py-1 hover:bg-slate-100', collapsed ? 'justify-center px-1' : 'flex-1 px-1.5')}>
              <Avatar name={user.name} className="h-7 w-7 shrink-0 text-[11px]" />
              {!collapsed && (
                <div className="min-w-0 flex-1 leading-tight">
                  <div className="truncate text-[13px] font-medium text-slate-800">{user.name}</div>
                  <div className="text-[11px] text-slate-500">{ROLE_LABEL[user.role]}</div>
                </div>
              )}
            </Link>
            <button onClick={async () => { await logout(); router.replace('/login'); }} title="Sair do sistema" aria-label="Sair do sistema"
              className="flex items-center justify-center rounded-md p-1.5 text-slate-500 hover:bg-slate-100 hover:text-slate-800">
              <IconLogout size={16} />
            </button>
            <button onClick={() => toggleMenu()} title={collapsed ? 'Expandir menu' : 'Recolher menu'} aria-label={collapsed ? 'Expandir menu' : 'Recolher menu'}
              className="flex items-center justify-center rounded-md p-1.5 text-slate-500 hover:bg-slate-100 hover:text-slate-800">
              {collapsed ? <IconChevronRight size={16} /> : <IconChevronLeft size={16} />}
            </button>
          </div>
        </div>
      </aside>
      {floodAlert && (
        <div role="alert" className="fixed inset-x-0 top-0 z-50 flex items-center justify-between gap-3 bg-amber-500 px-4 py-2 text-sm text-black shadow">
          <span>
            <strong>Flood de atendimentos:</strong>{' '}
            {floodAlert.kind === 'containment'
              ? `o canal “${floodAlert.channel}” recebeu atendimentos novos demais e entrou em contenção por ${floodAlert.minutes} min. Só clientes cadastrados abrem atendimento; os outros recebem um aviso.`
              : `o cliente “${floodAlert.contact}” (${floodAlert.channel}) enviou mensagens demais e foi silenciado por ${floodAlert.minutes} min.`}
          </span>
          <span className="flex gap-2">
            <a className="rounded bg-black/15 px-2 py-0.5 hover:bg-black/25" href="/admin/channels">Ver / liberar</a>
            <button className="rounded bg-black/15 px-2 py-0.5 hover:bg-black/25" onClick={() => setFloodAlert(null)}>Dispensar</button>
          </span>
        </div>
      )}
      {securityAlert && (
        <div role="alert" className="fixed inset-x-0 top-0 z-50 flex items-center justify-between gap-3 bg-red-600 px-4 py-2 text-sm text-white shadow">
          <span>
            <strong>Alerta de segurança:</strong> {securityAlert.kind === 'stale_key' ? 'alguém tentou usar uma chave de API inexistente' : 'alguém tentou entrar com um login antigo que não existe mais'}
            {securityAlert.ip ? ` a partir de ${securityAlert.ip}` : ''}. O endereço foi bloqueado por algumas horas. Veja em Auditoria.
          </span>
          <button className="rounded bg-white/20 px-2 py-0.5 hover:bg-white/30" onClick={() => setSecurityAlert(null)}>Dispensar</button>
        </div>
      )}
      <main className={cx('print-main min-w-0 flex-1', pathname.startsWith('/inbox') || /^\/admin\/flows\/[^/]+/.test(pathname) ? 'overflow-hidden' : 'overflow-y-auto p-4 md:p-8')}>
        {children}
      </main>
      <IncidentBanner />
      <AiBreakerBanner canReset={user.role === 'admin' || user.role === 'supervisor'} />
      <PhoneDock />
      <WaCallDock />
      <CodeCallCenter />
    </div>
  );
}

const THEME_OPTIONS: { mode: ThemeMode; label: string; icon: ComponentType<{ size?: number }> }[] = [
  { mode: 'light', label: 'Claro', icon: IconSun },
  { mode: 'dark', label: 'Escuro', icon: IconMoon },
  { mode: 'system', label: 'Automático (do sistema)', icon: IconMonitor },
];

/** Claro / escuro / automático (um botão que alterna) e a animação de cores (gradiente azul que percorre o RGB). */
function ThemeSwitch({ collapsed }: { collapsed: boolean }) {
  const { prefs, setMode, setRgb } = useTheme();
  const i = Math.max(0, THEME_OPTIONS.findIndex((o) => o.mode === prefs.mode));
  const next = THEME_OPTIONS[(i + 1) % THEME_OPTIONS.length]!;
  const Cur = THEME_OPTIONS[i]!.icon;
  return (
    <div className={cx('flex gap-1', collapsed && 'flex-col')}>
      <button type="button" onClick={() => setMode(next.mode)} title={`Tema: ${THEME_OPTIONS[i]!.label}. Clique para ${next.label.toLowerCase()}`}
        aria-label={`Tema: ${THEME_OPTIONS[i]!.label}`}
        className="flex h-7 items-center justify-center rounded-md bg-slate-100 px-2 text-slate-600 transition hover:text-slate-900">
        <Cur size={15} />
      </button>
      <button type="button" onClick={() => setRgb(!prefs.rgb)} aria-pressed={prefs.rgb}
        title={prefs.rgb ? 'Animação de cores ligada (clique para desligar)' : 'Animação de cores desligada (clique para ligar)'}
        className={cx('h-7 rounded-md transition', collapsed ? 'w-full' : 'w-7 shrink-0', prefs.rgb ? 'rgb-flow shadow-sm' : 'bg-slate-200')}>
        <span className="sr-only">Animação de cores</span>
      </button>
    </div>
  );
}
