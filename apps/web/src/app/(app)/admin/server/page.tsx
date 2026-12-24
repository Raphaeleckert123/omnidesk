'use client';

// Movimento do servidor: quantos motores estão ligados, quanto cada um trabalha e se já é hora de aumentar a máquina.
import { useCallback, useEffect, useState } from 'react';
import { Badge, Card, ErrorText, PageHeader } from '@/components/ui';
import { api, ApiError } from '@/lib/api';
import { recentShortage, SHORTAGE, type EnginesState } from '@/lib/engines';
import { dateTime } from '@/lib/format';

const pct = (v: number) => `${Math.round(Math.min(1, v) * 100)}%`;

function Meter({ value, label }: { value: number; label: string }) {
  const tone = value >= 0.8 ? 'bg-red-500' : value >= 0.7 ? 'bg-amber-500' : 'bg-brand-600';
  return (
    <div role="meter" aria-label={label} aria-valuemin={0} aria-valuemax={100} aria-valuenow={Math.round(Math.min(1, value) * 100)} className="h-2 w-full overflow-hidden rounded-full bg-slate-100">
      <div className={`h-full rounded-full transition-[width] ${tone}`} style={{ width: pct(value) }} />
    </div>
  );
}

export default function ServerPage() {
  const [state, setState] = useState<EnginesState | null>(null);
  const [error, setError] = useState('');
  const load = useCallback(() => api.get<{ state: EnginesState | null }>('/engines').then((r) => { setState(r.state); setError(''); }).catch((e) => {
    setError(e instanceof ApiError && e.status === 403 ? 'Só quem administra o servidor vê esta tela.' : 'Não consegui ler o movimento do servidor.');
  }), []);
  useEffect(() => {
    void load();
    const t = setInterval(() => void load(), 5_000);
    return () => clearInterval(t);
  }, [load]);

  const short = recentShortage(state);
  const on = state?.engines.filter((e) => e.status === 'on').length ?? 0;
  return (
    <div className="max-w-4xl space-y-6">
      <PageHeader title="Servidor" description="Quanto o sistema está trabalhando agora." />
      <ErrorText>{error}</ErrorText>
      {short && state && (
        <div role="status" className={`rounded-lg px-4 py-3 text-sm ${state.shortage ? 'bg-red-50 text-red-800' : 'bg-amber-50 text-amber-900'}`}>
          <p className="font-semibold">Hora de aumentar o servidor</p>
          <p>{SHORTAGE[short.reason]} {state.shortage ? 'Está assim agora.' : `Aconteceu em ${dateTime(new Date(short.at).toISOString())}.`} Com mais núcleos de processador{short.reason === 'memory' ? ' e memória' : ''}, o sistema passa a usar sozinho.</p>
        </div>
      )}
      {state && (
        <>
          <div className="grid gap-4 sm:grid-cols-2">
            <Card className="space-y-2 p-5">
              <div className="text-sm text-slate-500">Motores ligados</div>
              <div className="text-3xl font-semibold">{on}<span className="text-base font-normal text-slate-500"> de até {state.max}</span></div>
              <p className="text-xs text-slate-500">{state.automatic
                ? 'Automático: liga mais um quando o movimento passa de 70% por 2 minutos e desliga depois de 30 minutos de calma.'
                : state.max > 1 ? 'Quantidade fixa: todos ficam sempre ligados.' : 'Neste servidor cabe um motor. Com mais núcleos de processador e memória, a quantidade passa a ser automática.'}</p>
            </Card>
            <Card className="space-y-2 p-5">
              <div className="text-sm text-slate-500">Processador do servidor</div>
              <div className="text-3xl font-semibold">{pct(state.cpu)}<span className="text-base font-normal text-slate-500"> de {state.cores} núcleo{state.cores > 1 ? 's' : ''}</span></div>
              <Meter value={state.cpu} label="Processador do servidor" />
            </Card>
          </div>
          <Card className="space-y-4 p-5">
            <div>
              <h2 className="font-semibold">Motores</h2>
              <p className="text-xs text-slate-500">Cada motor é uma cópia do sistema trabalhando ao mesmo tempo. As telas dos atendentes são divididas entre eles.</p>
            </div>
            <ul className="space-y-3">
              {state.engines.map((e) => (
                <li key={e.id} className="space-y-1">
                  <div className="flex flex-wrap items-center gap-2 text-sm">
                    <span className="font-medium">Motor {e.id}</span>
                    {e.leader && <Badge color="purple">Comanda as ligações</Badge>}
                    {e.status === 'starting' && <Badge color="blue">Ligando</Badge>}
                    {e.status === 'leaving' && <Badge color="gray">Desligando</Badge>}
                    <span className="ml-auto text-xs text-slate-500">{e.screens} tela{e.screens === 1 ? '' : 's'} · {pct(e.load)}</span>
                  </div>
                  <Meter value={e.load} label={`Motor ${e.id}`} />
                </li>
              ))}
            </ul>
          </Card>
          {state.max > 1 && (
            <Card className="space-y-2 p-5">
              <h2 className="font-semibold">Últimas mudanças</h2>
              {!state.changes.length && <p className="text-sm text-slate-500">Nenhuma desde que o sistema foi ligado.</p>}
              <ul className="divide-y divide-slate-100 text-sm">
                {state.changes.map((c) => (
                  <li key={c.at} className="flex justify-between gap-3 py-1.5"><span>{c.text} <span className="text-slate-500">({c.from} → {c.to})</span></span><span className="shrink-0 text-xs text-slate-500">{dateTime(new Date(c.at).toISOString())}</span></li>
                ))}
              </ul>
            </Card>
          )}
        </>
      )}
    </div>
  );
}
