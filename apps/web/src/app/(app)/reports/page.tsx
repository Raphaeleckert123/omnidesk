'use client';

import { useCallback, useEffect, useMemo, useState } from 'react';
import { Badge, Button, Card, ErrorText, PageHeader, Select } from '@/components/ui';
import { api, ApiError, getAccessToken } from '@/lib/api';
import { useAuth } from '@/lib/auth';
import { CHANNEL_LABEL, type Department, type UserRow } from '@/lib/types';
import { duration } from '@/lib/format';

interface Overview {
  period: { from: string; to: string };
  totals: {
    created: number; closed: number; stillOpen: number; reopened: number; resolutionRate: number | null;
    avgFirstResponseSeconds: number | null; medianFirstResponseSeconds: number | null; avgWaitSeconds: number | null;
    avgHandleSeconds: number | null; medianHandleSeconds: number | null; csat: number | null; csatAnswers: number;
  };
  sla: { firstResponseCompliance: number | null; resolutionCompliance: number | null; firstTotal: number; resolutionTotal: number };
  byChannel: { id: string; name: string; type: string; total: number; closed: number }[];
  byDepartment: { id: string; name: string; total: number; closed: number; avgFirstResponse: number | null; avgHandle: number | null }[];
  byAgent: { id: string; name: string; total: number; closed: number; avgFirstResponse: number | null; avgHandle: number | null; csat: number | null }[];
  byDay: { day: string; created: number; closed: number }[];
}

const PERIODS = [{ d: 7, l: 'Últimos 7 dias' }, { d: 30, l: 'Últimos 30 dias' }, { d: 90, l: 'Últimos 90 dias' }, { d: 365, l: 'Último ano' }];

function Stat({ label, value, hint, tone }: { label: string; value: string | number; hint?: string; tone?: string }) {
  return (
    <Card className="p-4">
      <div className="text-xs font-medium uppercase tracking-wide text-slate-500">{label}</div>
      <div className={`mt-1 text-2xl font-semibold tabular-nums ${tone ?? ''}`}>{value}</div>
      {hint && <div className="text-xs text-slate-500">{hint}</div>}
    </Card>
  );
}

const pct = (v: number | null) => (v == null ? '—' : `${v.toString().replace('.', ',')}%`);
const toneOf = (v: number | null) => (v == null ? '' : v >= 90 ? 'text-emerald-600' : v >= 70 ? 'text-amber-600' : 'text-red-600');

export default function ReportsPage() {
  const { user } = useAuth();
  const canExport = !!user?.permissions?.includes('reports.export');
  const [days, setDays] = useState(30);
  const [departmentId, setDepartmentId] = useState('');
  const [userId, setUserId] = useState('');
  const [departments, setDepartments] = useState<Department[]>([]);
  const [agents, setAgents] = useState<UserRow[]>([]);
  const [data, setData] = useState<Overview | null>(null);
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);

  const query = useMemo(() => {
    const to = new Date();
    const p = new URLSearchParams({ from: new Date(to.getTime() - days * 86_400_000).toISOString(), to: to.toISOString() });
    if (departmentId) p.set('departmentId', departmentId);
    if (userId) p.set('userId', userId);
    return p.toString();
  }, [days, departmentId, userId]);

  useEffect(() => {
    api.get<Department[]>('/departments').then(setDepartments).catch(() => {});
    api.get<UserRow[]>('/users').then((u) => setAgents(u.filter((x) => x.active !== false))).catch(() => {});
  }, []);
  const load = useCallback(() => {
    setError('');
    api.get<Overview>(`/reports/overview?${query}`).then(setData).catch((e) => setError(e instanceof ApiError ? e.message : 'Não consegui carregar os relatórios.'));
  }, [query]);
  useEffect(load, [load]);

  async function exportCsv() {
    setBusy(true); setError('');
    try {
      const res = await fetch(`/api/reports/export?${query}`, { headers: { Authorization: `Bearer ${getAccessToken()}` }, credentials: 'same-origin' });
      if (!res.ok) throw new Error('Não consegui exportar.');
      const url = URL.createObjectURL(await res.blob());
      const a = document.createElement('a');
      a.href = url; a.download = 'atendimentos.csv'; a.click();
      URL.revokeObjectURL(url);
    } catch (e) { setError((e as Error).message); } finally { setBusy(false); }
  }

  const t = data?.totals;
  const max = Math.max(1, ...(data?.byDay.map((d) => Math.max(d.created, d.closed)) ?? [1]));

  return (
    <div className="max-w-6xl space-y-4">
      <PageHeader title="Relatórios" description="Tempos de atendimento, taxa de resolução, volume, cumprimento de SLA e produtividade da equipe."
        actions={canExport && <Button variant="secondary" onClick={exportCsv} disabled={busy}>{busy ? 'Exportando...' : 'Exportar CSV'}</Button>} />
      <div className="flex flex-wrap gap-2">
        <Select className="max-w-[12rem]" value={days} onChange={(e) => setDays(Number(e.target.value))} aria-label="Período">
          {PERIODS.map((p) => <option key={p.d} value={p.d}>{p.l}</option>)}
        </Select>
        <Select className="max-w-xs" value={departmentId} onChange={(e) => setDepartmentId(e.target.value)} aria-label="Setor">
          <option value="">Todos os setores</option>{departments.map((d) => <option key={d.id} value={d.id}>{d.name}</option>)}
        </Select>
        <Select className="max-w-xs" value={userId} onChange={(e) => setUserId(e.target.value)} aria-label="Atendente">
          <option value="">Todos os atendentes</option>{agents.map((u) => <option key={u.id} value={u.id}>{u.name}</option>)}
        </Select>
      </div>
      <ErrorText>{error}</ErrorText>

      {t && data && (
        <>
          <div className="grid gap-3 sm:grid-cols-2 lg:grid-cols-4">
            <Stat label="Atendimentos" value={t.created} hint={`${t.closed} encerrados · ${t.stillOpen} em aberto`} />
            <Stat label="Taxa de resolução" value={pct(t.resolutionRate)} hint={t.reopened ? `${t.reopened} reaberto(s)` : undefined} tone={toneOf(t.resolutionRate)} />
            <Stat label="Primeira resposta" value={duration(t.avgFirstResponseSeconds)} hint={`mediana ${duration(t.medianFirstResponseSeconds)}`} />
            <Stat label="Tempo de atendimento" value={duration(t.avgHandleSeconds)} hint={`mediana ${duration(t.medianHandleSeconds)}`} />
            <Stat label="Espera na fila" value={duration(t.avgWaitSeconds)} />
            <Stat label="SLA: primeira resposta" value={pct(data.sla.firstResponseCompliance)} hint={data.sla.firstTotal ? `${data.sla.firstTotal} com meta` : 'sem meta nos setores'} tone={toneOf(data.sla.firstResponseCompliance)} />
            <Stat label="SLA: resolução" value={pct(data.sla.resolutionCompliance)} hint={data.sla.resolutionTotal ? `${data.sla.resolutionTotal} com meta` : 'sem meta nos setores'} tone={toneOf(data.sla.resolutionCompliance)} />
            <Stat label="Satisfação (CSAT)" value={t.csat ?? '—'} hint={`${t.csatAnswers} resposta(s)`} />
          </div>

          <Card className="p-4">
            <h2 className="mb-3 text-sm font-semibold">Volume por dia</h2>
            {data.byDay.length === 0 ? <p className="text-sm text-slate-400">Sem atendimentos no período.</p> : (
              <div className="flex h-36 items-end gap-1 overflow-x-auto" role="img" aria-label="Atendimentos abertos e encerrados por dia">
                {data.byDay.map((d) => (
                  <div key={d.day} className="flex min-w-[14px] flex-1 flex-col items-center justify-end gap-0.5" title={`${d.day}: ${d.created} abertos, ${d.closed} encerrados`}>
                    <div className="flex w-full items-end gap-px" style={{ height: '7rem' }}>
                      <div className="w-1/2 rounded-t bg-brand-500" style={{ height: `${(d.created / max) * 100}%` }} />
                      <div className="w-1/2 rounded-t bg-emerald-500" style={{ height: `${(d.closed / max) * 100}%` }} />
                    </div>
                    <span className="text-[9px] text-slate-400">{d.day.slice(8)}</span>
                  </div>
                ))}
              </div>
            )}
            <div className="mt-2 flex gap-4 text-xs text-slate-500"><span><span className="mr-1 inline-block h-2 w-2 rounded-sm bg-brand-500" />abertos</span><span><span className="mr-1 inline-block h-2 w-2 rounded-sm bg-emerald-500" />encerrados</span></div>
          </Card>

          <div className="grid gap-4 lg:grid-cols-2">
            <Card className="overflow-x-auto p-4">
              <h2 className="mb-2 text-sm font-semibold">Por canal</h2>
              <table className="w-full text-sm"><tbody>
                {data.byChannel.map((c) => <tr key={c.id} className="border-t border-slate-100"><td className="py-1.5">{c.name} <Badge color="blue">{CHANNEL_LABEL[c.type] ?? c.type}</Badge></td><td className="py-1.5 text-right tabular-nums">{c.total}</td><td className="py-1.5 text-right text-xs text-slate-500">{c.closed} enc.</td></tr>)}
                {data.byChannel.length === 0 && <tr><td className="py-2 text-slate-400">—</td></tr>}
              </tbody></table>
            </Card>
            <Card className="overflow-x-auto p-4">
              <h2 className="mb-2 text-sm font-semibold">Por setor</h2>
              <table className="w-full text-sm">
                <thead className="text-left text-xs text-slate-500"><tr><th className="py-1 font-medium">Setor</th><th className="text-right font-medium">Total</th><th className="text-right font-medium">1ª resposta</th><th className="text-right font-medium">Duração</th></tr></thead>
                <tbody>{data.byDepartment.map((d) => <tr key={d.id} className="border-t border-slate-100"><td className="py-1.5">{d.name}</td><td className="text-right tabular-nums">{d.total}</td><td className="text-right text-slate-600">{duration(d.avgFirstResponse)}</td><td className="text-right text-slate-600">{duration(d.avgHandle)}</td></tr>)}</tbody>
              </table>
            </Card>
          </div>

          <Card className="overflow-x-auto p-4">
            <h2 className="mb-2 text-sm font-semibold">Produtividade por atendente</h2>
            <table className="w-full text-sm">
              <thead className="text-left text-xs text-slate-500"><tr><th className="py-1 font-medium">Atendente</th><th className="text-right font-medium">Atendimentos</th><th className="text-right font-medium">Encerrados</th><th className="text-right font-medium">1ª resposta</th><th className="text-right font-medium">Duração média</th><th className="text-right font-medium">CSAT</th></tr></thead>
              <tbody>
                {data.byAgent.map((a) => <tr key={a.id} className="border-t border-slate-100"><td className="py-1.5">{a.name}</td><td className="text-right tabular-nums">{a.total}</td><td className="text-right tabular-nums">{a.closed}</td><td className="text-right text-slate-600">{duration(a.avgFirstResponse)}</td><td className="text-right text-slate-600">{duration(a.avgHandle)}</td><td className="text-right">{a.csat ?? '—'}</td></tr>)}
                {data.byAgent.length === 0 && <tr><td colSpan={6} className="py-3 text-slate-400">Nenhum atendimento atribuído no período.</td></tr>}
              </tbody>
            </table>
          </Card>
        </>
      )}
    </div>
  );
}
