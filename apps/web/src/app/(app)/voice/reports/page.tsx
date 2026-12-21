'use client';

import Link from 'next/link';
import { useCallback, useEffect, useState, type ReactNode } from 'react';
import { Badge, Button, Card, ErrorText, Field, Input, PageHeader } from '@/components/ui';
import { api, getAccessToken } from '@/lib/api';
import { useAuth } from '@/lib/auth';
import { duration } from '@/lib/format';
import { Heatmap, WaitBands, type Band, type HeatCell } from './charts';
import { ReportSchedule } from './schedule';

interface Row {
  received: number; answered: number; abandoned: number; abandonRate: number | null; serviceLevel: number | null;
  averageWaitSeconds: number; averageTalkSeconds: number; longestWaitSeconds: number; closedHours: number;
  outbound: number; outboundConnected: number; averageOutboundTalkSeconds: number; totalTalkSeconds: number;
  day?: string; hour?: number; name?: string;
}
interface QueueLine {
  queueId: string; name: string; entries: number; answered: number; abandoned: number; timeout: number; full: number; empty: number; closed: number;
  callback: number; transfer: number; serviceLevel: number | null; metTarget: boolean | null; slaSeconds: number; slaTarget: number;
  averageWaitSeconds: number; averageAbandonSeconds: number; longestWaitSeconds: number; abandonRate: number | null;
}
interface AgentLine {
  userId: string; name: string; loggedSeconds: number; oncallSeconds: number; wrapupSeconds: number; pausedSeconds: number; pauses: number; missed: number;
  occupancy: number | null; utilization: number | null; averageTalkSeconds: number; averageHandleSeconds: number;
}
interface TrunkLine {
  channelId: string; name: string; received: number; attempts: number; connected: number; asr: number | null; ner: number | null;
  peakConcurrent: number; peakPerSecond: number; mos: number | null; lossPct: number | null;
}
interface Report {
  from: string; to: string; timezone: string; slaSeconds: number; total: Row; byDay: Row[]; byHour: Row[]; byDepartment: Row[]; byAgent: Row[];
  averageHandleSeconds: number;
  byQueue: QueueLine[]; waitBands: Band[]; agentTime: AgentLine[]; pauses: { reason: string; seconds: number; times: number }[]; heatmap: HeatCell[];
  repeat: { calls: number; within24h: number; within7d: number; firstCallResolution: number | null };
  quality: { measured: number; poor: number; mos: number | null; rttMs: number | null; jitterMs: number | null; lossPct: number | null };
  trunks: TrunkLine[]; causes: { cause: string; calls: number }[]; areas: { area: string; received: number; outbound: number; answered: number }[];
  rating: { count: number; average: number | null; satisfiedRate: number | null; distribution: { score: number; calls: number }[]; byAgent: { userId: string; name: string; count: number; average: number }[] };
}

/** Data de hoje (ou de n dias atrás) no fuso do navegador, no formato do campo de data. */
const ymd = (daysAgo = 0) => {
  const d = new Date();
  d.setDate(d.getDate() - daysAgo);
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
};
const pct = (v: number | null) => (v == null ? '—' : `${v}%`);
const count = (n: number, one: string, many: string) => `${n} ${n === 1 ? one : many}`;
/** Tempo médio sem nenhuma ligação atendida não é zero: não existe. */
const average = (s: number) => (s ? duration(s) : '—');
const num = (v: number | null, unit = '') => (v == null ? '—' : `${v.toLocaleString('pt-BR')}${unit}`);

function Grid({ title, hint, head, rows }: { title: string; hint?: string; head: string[]; rows: ReactNode[][] }) {
  if (!rows.length) return null;
  return (
    <Card className="overflow-x-auto">
      <div className="border-b border-slate-200 px-4 py-2">
        <h2 className="text-sm font-semibold">{title}</h2>
        {hint && <p className="text-xs text-slate-500">{hint}</p>}
      </div>
      <table className="w-full text-sm">
        <thead className="text-left text-xs uppercase text-slate-500">
          <tr className="[&>th]:px-3 [&>th]:py-2">{head.map((h, i) => <th key={i}>{h}</th>)}</tr>
        </thead>
        <tbody>
          {rows.map((r, i) => (
            <tr key={i} className="border-t border-slate-100 tabular-nums [&>td]:px-3 [&>td]:py-1.5 [&>td:first-child]:font-medium">
              {r.map((c, j) => <td key={j}>{c}</td>)}
            </tr>
          ))}
        </tbody>
      </table>
    </Card>
  );
}

const volume = (title: string, first: (r: Row) => string, rows: Row[]) => (
  <Grid title={title} head={['', 'Recebidas', 'Atendidas', 'Abandono', 'Nível de serviço', 'Espera média', 'Conversa média', 'Feitas', 'Completadas']}
    rows={rows.map((r) => [first(r), r.received, r.answered, pct(r.abandonRate), pct(r.serviceLevel), duration(r.averageWaitSeconds), duration(r.averageTalkSeconds), r.outbound, r.outboundConnected])} />
);

function Stat({ label, value, detail }: { label: string; value: ReactNode; detail: ReactNode }) {
  return (
    <Card className="p-4">
      <div className="text-xs text-slate-500">{label}</div>
      <div className="text-2xl font-semibold">{value}</div>
      <div className="text-xs text-slate-500">{detail}</div>
    </Card>
  );
}

/** Relatório de telefonia do período: volume, filas, atendentes, qualidade, linhas e satisfação. */
export default function VoiceReportsPage() {
  const { user } = useAuth();
  const [from, setFrom] = useState(ymd(6));
  const [to, setTo] = useState(ymd());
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

  /** O PDF sai pela impressão do navegador, sempre em fundo claro. */
  function print() {
    const root = document.documentElement;
    const dark = root.classList.contains('dark');
    root.classList.remove('dark');
    window.print();
    if (dark) root.classList.add('dark');
  }

  const t = data?.total;
  const br = (d: string) => d.split('-').reverse().join('/');
  return (
    <div className="space-y-4">
      <PageHeader title="Relatórios de telefonia" description={data ? `${br(data.from)} a ${br(data.to)}, no fuso da empresa.` : 'Chamadas recebidas e feitas no período, no fuso da empresa.'}
        actions={<Link href="/voice" className="no-print"><Button variant="secondary">Voltar ao painel</Button></Link>} />
      <div className="no-print flex flex-wrap items-end gap-3">
        <Field label="De"><Input type="date" value={from} onChange={(e) => setFrom(e.target.value)} /></Field>
        <Field label="Até"><Input type="date" value={to} onChange={(e) => setTo(e.target.value)} /></Field>
        <Button variant="secondary" onClick={csv}>Baixar planilha (CSV)</Button>
        <Button variant="secondary" onClick={print}>Imprimir / salvar PDF</Button>
      </div>
      <ErrorText>{error}</ErrorText>
      {data && t && (
        <>
          <div className="grid grid-cols-2 gap-3 md:grid-cols-4">
            <Stat label="Recebidas" value={t.received} detail={`${count(t.answered, 'atendida', 'atendidas')} · ${t.closedHours} fora do horário`} />
            <Stat label="Abandono" value={pct(t.abandonRate)} detail={`${count(t.abandoned, 'chamada', 'chamadas')} · maior espera ${duration(t.longestWaitSeconds)}`} />
            <Stat label={`Nível de serviço (${data.slaSeconds} s)`} value={pct(t.serviceLevel)} detail={`espera média ${duration(t.averageWaitSeconds)}`} />
            <Stat label="Ligações feitas" value={t.outbound} detail={`${count(t.outboundConnected, 'completada', 'completadas')} · conversa ${duration(t.averageOutboundTalkSeconds)}`} />
            <Stat label="Tempo de operação (TMO)" value={duration(data.averageHandleSeconds)} detail={`conversa ${duration(t.averageTalkSeconds)} + pós-atendimento`} />
            <Stat label="Resolvidas no 1º contato" value={pct(data.repeat.firstCallResolution)} detail={`${count(data.repeat.within24h, 'ligou', 'ligaram')} de novo em 24 h · ${data.repeat.within7d} em 7 dias`} />
            <Stat label="Satisfação" value={data.rating.average == null ? '—' : `${num(data.rating.average)} de 5`}
              detail={data.rating.count ? `${count(data.rating.count, 'nota', 'notas')} · ${pct(data.rating.satisfiedRate)} com 4 ou 5` : 'ligue a pesquisa na fila'} />
            <Stat label="Qualidade do áudio (MOS)" value={num(data.quality.mos)}
              detail={data.quality.measured ? `${count(data.quality.poor, 'ruim', 'ruins')} de ${data.quality.measured} · perda ${num(data.quality.lossPct, '%')} · atraso ${num(data.quality.rttMs, ' ms')}` : 'sem medições no período'} />
          </div>
          <Grid title="Filas" hint="Cada passagem pela fila conta: uma chamada transbordada aparece nas duas."
            head={['Fila', 'Entradas', 'Atendidas', 'Abandonadas', 'Saíram sem atendimento', 'Retorno', 'Nível de serviço', 'Espera média', 'Maior espera']}
            rows={data.byQueue.map((q) => [
              q.name, q.entries, q.answered, `${q.abandoned} (${pct(q.abandonRate)})`,
              <span key="x" title={`Tempo esgotado ${q.timeout} · fila cheia ${q.full} · sem atendente ${q.empty} · fora do horário ${q.closed} · transferidas ${q.transfer}`}>{q.timeout + q.full + q.empty + q.closed}</span>,
              q.callback,
              <span key="s" className="flex items-center gap-2">{pct(q.serviceLevel)}
                {q.metTarget != null && <span className="whitespace-nowrap"><Badge color={q.metTarget ? 'green' : 'red'}>{q.metTarget ? 'na meta' : 'abaixo'} ({q.slaTarget}% em {q.slaSeconds} s)</Badge></span>}</span>,
              duration(q.averageWaitSeconds), duration(q.longestWaitSeconds),
            ])} />
          <WaitBands bands={data.waitBands} />
          <Heatmap cells={data.heatmap} />
          <Grid title="Tempo dos atendentes" hint="Ocupação: atendendo ÷ (atendendo + livre). Utilização: atendendo ÷ tempo conectado."
            head={['Atendente', 'Conectado', 'Ocupação', 'Utilização', 'Em ligação', 'Pós-atendimento', 'Em pausa', 'Pausas', 'Não atendidas', 'TMA', 'TMO', 'Nota']}
            rows={data.agentTime.map((a) => {
              const r = data.rating.byAgent.find((x) => x.userId === a.userId);
              return [a.name, duration(a.loggedSeconds), pct(a.occupancy), pct(a.utilization), duration(a.oncallSeconds), duration(a.wrapupSeconds),
                duration(a.pausedSeconds), a.pauses, a.missed, average(a.averageTalkSeconds), average(a.averageHandleSeconds), r ? `${num(r.average)} (${r.count})` : '—'];
            })} />
          <Grid title="Pausas por motivo" head={['Motivo', 'Tempo', 'Vezes', 'Média']}
            rows={data.pauses.map((p) => [p.reason, duration(p.seconds), p.times, duration(p.times ? Math.round(p.seconds / p.times) : 0)])} />
          {volume('Por atendente (volume)', (r) => r.name ?? '', data.byAgent)}
          {volume('Por setor', (r) => r.name ?? '', data.byDepartment)}
          {volume('Por dia', (r) => (r.day ? br(r.day) : ''), data.byDay)}
          {volume('Por hora do dia', (r) => `${String(r.hour).padStart(2, '0')}h`, data.byHour)}
          <Grid title="Linhas" hint="ASR: chamadas feitas que foram atendidas. NER: que a operadora entregou (atendida, ocupada ou não atendida)."
            head={['Linha', 'Recebidas', 'Feitas', 'Completadas', 'ASR', 'NER', 'Pico simultâneas', 'Pico por segundo', 'MOS', 'Perda']}
            rows={data.trunks.map((l) => [l.name, l.received, l.attempts, l.connected, pct(l.asr), pct(l.ner), l.peakConcurrent, l.peakPerSecond, num(l.mos), num(l.lossPct, '%')])} />
          <div className="grid items-start gap-4 lg:grid-cols-2">
            <Grid title="Como as ligações terminaram" head={['Motivo', 'Chamadas']} rows={data.causes.map((c) => [c.cause, c.calls])} />
            <Grid title="Por DDD" head={['DDD', 'Recebidas', 'Feitas', 'Atendidas']} rows={data.areas.map((a) => [a.area, a.received, a.outbound, a.answered])} />
          </div>
          {user?.role === 'admin' && <ReportSchedule />}
        </>
      )}
    </div>
  );
}
