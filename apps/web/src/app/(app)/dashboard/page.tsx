'use client';

import { useCallback, useEffect, useRef, useState } from 'react';
import { Badge, Card, PageHeader } from '@/components/ui';
import { api } from '@/lib/api';
import { duration, timeAgo } from '@/lib/format';
import { useReconnected, useSocketEvent } from '@/lib/socket';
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
  // No máximo uma atualização a cada 5 s, por mais movimento que haja.
  const schedule = useCallback(() => {
    timer.current ??= setTimeout(() => { timer.current = null; load(); }, 5_000);
  }, [load]);

  useEffect(() => {
    load();
    const id = setInterval(load, 30_000);
    return () => clearInterval(id);
  }, [load]);
  useSocketEvent('conversation', schedule);
  useReconnected(schedule);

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

      <CsatSection />
    </div>
  );
}

interface CsatData {
  days: number; asked: number; answered: number; avg: number | null; satisfaction: number | null; detractors: number;
  distribution: { score: number; n: number }[];
  byAgent: { id: string; name: string; answered: number; avg: number | null }[];
  byChannel: { id: string; name: string; type: string; answered: number; avg: number | null }[];
}

const fmtAvg = (v: number | null) => (v == null ? '—' : v.toLocaleString('pt-BR', { minimumFractionDigits: 1, maximumFractionDigits: 1 }));

/** Pesquisa de satisfação: notas de 1 a 5 dadas pelos clientes depois de finalizar. */
function CsatSection() {
  const [days, setDays] = useState(30);
  const [d, setD] = useState<CsatData | null>(null);
  useEffect(() => { api.get<CsatData>(`/dashboard/csat?days=${days}`).then(setD).catch(() => setD(null)); }, [days]);
  if (!d) return null;
  const max = Math.max(1, ...d.distribution.map((x) => x.n));
  return (
    <div className="mt-8">
      <div className="mb-3 flex items-center justify-between">
        <h2 className="text-base font-semibold">Satisfação dos clientes</h2>
        <select className="rounded-lg border border-slate-300 bg-white px-2 py-1 text-sm" value={days} onChange={(e) => setDays(Number(e.target.value))}>
          <option value={7}>Últimos 7 dias</option><option value={30}>Últimos 30 dias</option><option value={90}>Últimos 90 dias</option>
        </select>
      </div>
      {d.asked === 0 && d.answered === 0 ? (
        <Card className="p-4 text-sm text-slate-500">Nenhuma pesquisa no período. Ligue a pesquisa em Administração → Pesquisa de satisfação.</Card>
      ) : (
        <div className="grid gap-6 lg:grid-cols-3">
          <Card className="space-y-3 p-4">
            <div className="grid grid-cols-2 gap-3">
              <div><div className="text-xs text-slate-500">Nota média</div><div className="text-2xl font-semibold tabular-nums">{fmtAvg(d.avg)}<span className="text-sm text-slate-400"> / 5</span></div></div>
              <div><div className="text-xs text-slate-500">Satisfeitos (4 e 5)</div><div className="text-2xl font-semibold tabular-nums">{d.satisfaction == null ? '—' : `${d.satisfaction}%`}</div></div>
              <div><div className="text-xs text-slate-500">Respostas</div><div className="text-lg font-semibold tabular-nums">{d.answered} <span className="text-sm font-normal text-slate-400">de {d.asked}</span></div></div>
              <div><div className="text-xs text-slate-500">Notas 1 e 2</div><div className={`text-lg font-semibold tabular-nums ${d.detractors ? 'text-red-600' : ''}`}>{d.detractors}</div></div>
            </div>
            <div className="space-y-1 pt-1">
              {[...d.distribution].reverse().map((x) => (
                <div key={x.score} className="flex items-center gap-2 text-xs">
                  <span className="w-6 text-right tabular-nums text-slate-500">{x.score}★</span>
                  <div className="h-2.5 flex-1 rounded bg-slate-100">
                    <div className="h-2.5 rounded bg-brand-500" style={{ width: `${(x.n / max) * 100}%` }} />
                  </div>
                  <span className="w-8 tabular-nums text-slate-600">{x.n}</span>
                </div>
              ))}
            </div>
          </Card>
          <CsatTable title="Por atendente" rows={d.byAgent} />
          <CsatTable title="Por canal" rows={d.byChannel} />
        </div>
      )}
    </div>
  );
}

function CsatTable({ title, rows }: { title: string; rows: { id: string; name: string; answered: number; avg: number | null }[] }) {
  return (
    <Card>
      <h3 className="border-b border-slate-200 px-4 py-3 text-sm font-semibold">{title}</h3>
      <table className="w-full text-sm">
        <thead className="text-left text-xs text-slate-500">
          <tr><th className="px-4 py-2 font-medium">Nome</th><th className="px-4 py-2 text-right font-medium">Média</th><th className="px-4 py-2 text-right font-medium">Respostas</th></tr>
        </thead>
        <tbody>
          {rows.map((r) => (
            <tr key={r.id} className="border-t border-slate-100">
              <td className="px-4 py-2">{r.name}</td>
              <td className="px-4 py-2 text-right tabular-nums">{r.avg == null ? '—' : <Badge color={r.avg >= 4 ? 'green' : r.avg >= 3 ? 'yellow' : 'red'}>{fmtAvg(r.avg)}</Badge>}</td>
              <td className="px-4 py-2 text-right tabular-nums">{r.answered}</td>
            </tr>
          ))}
          {rows.length === 0 && <tr><td colSpan={3} className="px-4 py-3 text-slate-400">Sem respostas.</td></tr>}
        </tbody>
      </table>
    </Card>
  );
}
