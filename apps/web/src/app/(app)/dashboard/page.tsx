'use client';

import { useCallback, useEffect, useRef, useState } from 'react';
import { Badge, Card, PageHeader } from '@/components/ui';
import { api } from '@/lib/api';
import { duration, timeAgo } from '@/lib/format';
import { useSocketEvent } from '@/lib/socket';
import type { UserRow } from '@/lib/types';

interface Summary {
  totals: {
    bot: number; queued: number; open: number; closedToday: number; createdToday: number;
    avgWaitSeconds: number | null; avgFirstResponseSeconds: number | null; avgDurationSeconds: number | null;
  };
  byDepartment: { id: string; name: string; queued: number; open: number; oldestQueuedAt: string | null }[];
  agents: UserRow[];
}

function Stat({ label, value, tone }: { label: string; value: string | number; tone?: string }) {
  return (
    <Card className="p-4">
      <div className="text-xs font-medium uppercase tracking-wide text-slate-500">{label}</div>
      <div className={`mt-1 text-2xl font-semibold tabular-nums ${tone ?? ''}`}>{value}</div>
    </Card>
  );
}

export default function DashboardPage() {
  const [data, setData] = useState<Summary | null>(null);
  const timer = useRef<ReturnType<typeof setTimeout> | null>(null);

  const load = useCallback(() => { api.get<Summary>('/dashboard').then(setData).catch(() => {}); }, []);
  const schedule = useCallback(() => {
    if (timer.current) clearTimeout(timer.current);
    timer.current = setTimeout(load, 500);
  }, [load]);

  useEffect(() => {
    load();
    const id = setInterval(load, 30_000);
    return () => clearInterval(id);
  }, [load]);
  useSocketEvent('conversation', schedule);

  if (!data) return <p className="text-sm text-slate-500">Carregando...</p>;
  const t = data.totals;

  return (
    <div className="max-w-6xl">
      <PageHeader title="Painel" description="Visão em tempo real dos atendimentos de hoje." />
      <div className="grid grid-cols-2 gap-4 md:grid-cols-4">
        <Stat label="Na fila" value={t.queued} tone={t.queued > 0 ? 'text-amber-600' : ''} />
        <Stat label="Em atendimento" value={t.open} />
        <Stat label="No menu automático" value={t.bot} />
        <Stat label="Finalizados hoje" value={t.closedToday} />
        <Stat label="Novos hoje" value={t.createdToday} />
        <Stat label="Espera média" value={duration(t.avgWaitSeconds)} />
        <Stat label="1ª resposta média" value={duration(t.avgFirstResponseSeconds)} />
        <Stat label="Duração média" value={duration(t.avgDurationSeconds)} />
      </div>

      <div className="mt-8 grid gap-6 lg:grid-cols-2">
        <Card className="overflow-x-auto">
          <h2 className="border-b border-slate-200 px-4 py-3 text-sm font-semibold">Por setor</h2>
          <table className="w-full text-sm">
            <thead className="text-left text-xs text-slate-500">
              <tr><th className="px-4 py-2 font-medium">Setor</th><th className="px-4 py-2 font-medium">Fila</th><th className="px-4 py-2 font-medium">Em atendimento</th><th className="px-4 py-2 font-medium">Mais antigo na fila</th></tr>
            </thead>
            <tbody>
              {data.byDepartment.map((d) => (
                <tr key={d.id} className="border-t border-slate-100">
                  <td className="px-4 py-2">{d.name}</td>
                  <td className="px-4 py-2 tabular-nums">{d.queued > 0 ? <Badge color="yellow">{d.queued}</Badge> : 0}</td>
                  <td className="px-4 py-2 tabular-nums">{d.open}</td>
                  <td className="px-4 py-2 text-slate-500">{d.oldestQueuedAt ? `há ${timeAgo(d.oldestQueuedAt)}` : '—'}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </Card>

        <Card className="overflow-x-auto">
          <h2 className="border-b border-slate-200 px-4 py-3 text-sm font-semibold">Equipe</h2>
          <table className="w-full text-sm">
            <thead className="text-left text-xs text-slate-500">
              <tr><th className="px-4 py-2 font-medium">Atendente</th><th className="px-4 py-2 font-medium">Situação</th><th className="px-4 py-2 font-medium">Atendimentos</th></tr>
            </thead>
            <tbody>
              {data.agents.map((a) => (
                <tr key={a.id} className="border-t border-slate-100">
                  <td className="px-4 py-2">{a.name}</td>
                  <td className="px-4 py-2">
                    {!a.online ? <Badge>Offline</Badge> : a.agentStatus === 'available' ? <Badge color="green">Disponível</Badge> : <Badge color="yellow">Em pausa</Badge>}
                  </td>
                  <td className="px-4 py-2 tabular-nums">{a.openConversations ?? 0} / {a.maxConcurrent}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </Card>
      </div>
    </div>
  );
}
