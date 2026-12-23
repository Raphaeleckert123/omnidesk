'use client';

import Link from 'next/link';
import { useRouter } from 'next/navigation';
import { useEffect, useState } from 'react';
import { Card, Input, PageHeader } from '@/components/ui';
import { api } from '@/lib/api';
import { useAuth } from '@/lib/auth';
import { canSee, NO_PLATFORM, plain, SETTINGS_GROUPS } from '@/lib/settings-menu';

/** Todas as configurações numa tela só, com busca pelas palavras de quem atende. */
export default function SettingsPage() {
  const { user } = useAuth();
  const router = useRouter();
  const [q, setQ] = useState('');
  const [platform, setPlatform] = useState(NO_PLATFORM);
  useEffect(() => {
    if (user?.role !== 'admin') return;
    api.get<{ canManage: boolean }>('/backups/access').then((r) => setPlatform((p) => ({ ...p, backups: r.canManage }))).catch(() => {});
    api.get<{ canManage: boolean }>('/platform/access').then((r) => setPlatform((p) => ({ ...p, clients: r.canManage }))).catch(() => {});
    api.get<{ canView: boolean }>('/engines/access').then((r) => setPlatform((p) => ({ ...p, server: r.canView }))).catch(() => {});
  }, [user?.role]);
  if (!user) return null;

  const terms = plain(q).split(/\s+/).filter(Boolean);
  const groups = SETTINGS_GROUPS.map((g) => ({
    ...g,
    items: g.items.filter((it) => canSee(user, it, platform)
      && terms.every((t) => plain(`${it.label} ${it.hint} ${it.words}`).includes(t))),
  })).filter((g) => g.items.length);
  const first = groups[0]?.items[0];

  return (
    <div className="max-w-5xl space-y-6">
      <PageHeader title="Configurações" description="Procure pelo que você quer resolver, ou escolha abaixo." />
      <form onSubmit={(e) => { e.preventDefault(); if (terms.length && first) router.push(first.href); }}>
        <Input type="search" autoFocus value={q} onChange={(e) => setQ(e.target.value)} aria-label="Procurar nas configurações"
          placeholder="Ex.: horário, áudio da URA, senha do atendente, WhatsApp" className="max-w-xl" />
      </form>
      {!groups.length && <p className="text-sm text-slate-500">Nada encontrado para “{q}”. Tente outra palavra.</p>}
      {groups.map((g) => (
        <section key={g.title} className="space-y-2">
          <h2 className="text-xs font-semibold uppercase tracking-wide text-slate-500">{g.title}</h2>
          <ul className="grid gap-3 sm:grid-cols-2 lg:grid-cols-3">
            {g.items.map((it) => {
              const Icon = it.icon;
              return (
                <li key={it.href}>
                  <Link href={it.href} className="block h-full rounded-xl focus-visible:outline-2 focus-visible:outline-brand-600">
                    <Card className="flex h-full gap-3 p-4 transition hover:border-brand-500">
                      <span className="mt-0.5 shrink-0 text-brand-700"><Icon size={18} /></span>
                      <span className="min-w-0">
                        <span className="block text-sm font-semibold text-slate-900">{it.label}</span>
                        <span className="block text-xs text-slate-500">{it.hint}</span>
                      </span>
                    </Card>
                  </Link>
                </li>
              );
            })}
          </ul>
        </section>
      ))}
    </div>
  );
}
