'use client';

import Link from 'next/link';
import { useCallback, useEffect, useState } from 'react';
import { Button, Card, ErrorText, Field, Input, PageHeader } from '@/components/ui';
import { api, getAccessToken } from '@/lib/api';
import { duration } from '@/lib/format';

interface Row {
  received: number; answered: number; abandoned: number; abandonRate: number | null; serviceLevel: number | null;
  averageWaitSeconds: number; averageTalkSeconds: number; longestWaitSeconds: number; closedHours: number;
  outbound: number; outboundConnected: number; averageOutboundTalkSeconds: number; totalTalkSeconds: number;
  day?: string; hour?: number; name?: string;
}
interface Report { from: string; to: string; timezone: string; slaSeconds: number; total: Row; byDay: Row[]; byHour: Row[]; byDepartment: Row[]; byAgent: Row[] }

const ymd = (d: Date) => d.toISOString().slice(0, 10);
const pct = (v: number | null) => (v == null ? '—' : `${v}%`);

function Table({ title, first, rows }: { title: string; first: (r: Row) => string; rows: Row[] }) {
  if (!rows.length) return null;
  return (
    <Card className="overflow-x-auto">
      <div className="border-b border-slate-200 px-4 py-2 text-sm font-semibold">{title}</div>
      <table className="w-full text-sm">
        <thead className="text-left text-xs uppercase text-slate-500">
          <tr className="[&>th]:px-3 [&>th]:py-2">
            <th></th><th>Recebidas</th><th>Atendidas</th><th>Abandono</th><th>Nível de serviço</th><th>Espera média</th><th>Conversa média</th><th>Feitas</th><th>Completadas</th>
          </tr>
        </thead>
        <tbody>
          {rows.map((r, i) => (
            <tr key={i} className="border-t border-slate-100 tabular-nums [&>td]:px-3 [&>td]:py-1.5">
              <td className="font-medium">{first(r)}</td><td>{r.received}</td><td>{r.answered}</td><td>{pct(r.abandonRate)}</td>
              <td>{pct(r.serviceLevel)}</td><td>{duration(r.averageWaitSeconds)}</td><td>{duration(r.averageTalkSeconds)}</td>
              <td>{r.outbound}</td><td>{r.outboundConnected}</td>
            </tr>
          ))}
        </tbody>
      </table>
    </Card>
  );
}

/** Relatório de telefonia do período: recebidas, abandono, nível de serviço, tempos e ligações feitas. */
export default function VoiceReportsPage() {
  const [from, setFrom] = useState(ymd(new Date(Date.now() - 6 * 86_400_000)));
  const [to, setTo] = useState(ymd(new Date()));
  const [data, setData] = useState<Report | null>(null);
  const [error, setError] = useState('');

  const load = useCallback(() => {
    setError('');
    api.get<Report>(`/voice/reports?from=${from}&to=${to}`).then(setData).catch((e) => setError((e as Error).message));
  }, [from, to]);
  useEffect(load, [load]);

  async function csv() {
    const r = await fetch(`/api/voice/reports.csv?from=${from}&to=${to}`, { headers: { Authorization: `Bearer ${getAccessToken() ?? ''}` } });
    if (!r.ok) return setError('Não foi possível gerar a planilha');
    const url = URL.createObjectURL(await r.blob());
    const a = document.createElement('a');
    a.href = url; a.download = `telefonia-${from}-a-${to}.csv`; a.click();
    URL.revokeObjectURL(url);
  }

  const t = data?.total;
  return (
    <div className="space-y-4 p-6">
      <PageHeader title="Relatórios de telefonia" description="Chamadas recebidas e feitas no período, no fuso da empresa."
        actions={<Link href="/voice"><Button variant="secondary">Voltar ao painel</Button></Link>} />
      <div className="flex flex-wrap items-end gap-3">
        <Field label="De"><Input type="date" value={from} onChange={(e) => setFrom(e.target.value)} /></Field>
        <Field label="Até"><Input type="date" value={to} onChange={(e) => setTo(e.target.value)} /></Field>
        <Button variant="secondary" onClick={csv}>Baixar planilha (CSV)</Button>
      </div>
      <ErrorText>{error}</ErrorText>
      {t && (
        <div className="grid grid-cols-2 gap-3 md:grid-cols-4">
          <Card className="p-4"><div className="text-xs text-slate-500">Recebidas</div><div className="text-2xl font-semibold">{t.received}</div><div className="text-xs text-slate-500">{t.answered} atendidas · {t.closedHours} fora do horário</div></Card>
          <Card className="p-4"><div className="text-xs text-slate-500">Abandono</div><div className="text-2xl font-semibold">{pct(t.abandonRate)}</div><div className="text-xs text-slate-500">{t.abandoned} chamadas · maior espera {duration(t.longestWaitSeconds)}</div></Card>
          <Card className="p-4"><div className="text-xs text-slate-500">Nível de serviço ({data.slaSeconds} s)</div><div className="text-2xl font-semibold">{pct(t.serviceLevel)}</div><div className="text-xs text-slate-500">espera média {duration(t.averageWaitSeconds)} · conversa {duration(t.averageTalkSeconds)}</div></Card>
          <Card className="p-4"><div className="text-xs text-slate-500">Ligações feitas</div><div className="text-2xl font-semibold">{t.outbound}</div><div className="text-xs text-slate-500">{t.outboundConnected} completadas · conversa {duration(t.averageOutboundTalkSeconds)}</div></Card>
        </div>
      )}
      {data && (
        <>
          <Table title="Por dia" first={(r) => (r.day ? r.day.split('-').reverse().join('/') : '')} rows={data.byDay} />
          <Table title="Por atendente" first={(r) => r.name ?? ''} rows={data.byAgent} />
          <Table title="Por setor" first={(r) => r.name ?? ''} rows={data.byDepartment} />
          <Table title="Por hora do dia" first={(r) => `${String(r.hour).padStart(2, '0')}h`} rows={data.byHour} />
        </>
      )}
    </div>
  );
}
