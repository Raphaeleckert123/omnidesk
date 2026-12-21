'use client';

import { Card, cx } from '@/components/ui';

/** Cores das séries (conferidas para daltonismo no fundo claro e no escuro). */
const ANSWERED = 'bg-[#257de0] dark:bg-[#338ced]';
const ABANDONED = 'bg-[#f47230] dark:bg-[#e76624]';

export interface Band { from: number; to: number | null; answered: number; abandoned: number }
export interface HeatCell { day: number; hour: number; calls: number }

const short = (s: number) => (s < 60 ? `${s} s` : `${s / 60} min`);
const bandLabel = (b: Band) => (b.to == null ? `${short(b.from)} ou mais` : `${short(b.from)} a ${short(b.to)}`);

/** Quanto se esperou na fila até ser atendido ou desistir: barras por faixa, com o número em cada uma. */
export function WaitBands({ bands: all }: { bands: Band[] }) {
  const last = all.reduce((n, b, i) => (b.answered || b.abandoned ? i : n), -1);
  if (last < 0) return null;
  // Sem as faixas vazias do fim (mantém pelo menos quatro, para dar a escala).
  const bands = all.slice(0, Math.max(4, last + 1));
  const max = Math.max(1, ...bands.flatMap((b) => [b.answered, b.abandoned]));
  const bar = (value: number, color: string, label: string) => (
    <div className="flex h-4 items-center gap-2" title={`${label}: ${value}`}>
      <div className={cx('h-3 rounded-r', color)} style={{ width: `${(value / max) * 85}%`, minWidth: value ? 3 : 0 }} />
      {value > 0 ? <span className="text-xs tabular-nums text-slate-600">{value}</span> : <span className="sr-only">0</span>}
    </div>
  );
  return (
    <Card className="space-y-2 p-4">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <h2 className="text-sm font-semibold">Tempo de espera na fila</h2>
        <div className="flex gap-3 text-xs text-slate-600">
          <span className="flex items-center gap-1.5"><span className={cx('h-2.5 w-2.5 rounded-sm', ANSWERED)} />Atendidas</span>
          <span className="flex items-center gap-1.5"><span className={cx('h-2.5 w-2.5 rounded-sm', ABANDONED)} />Abandonadas</span>
        </div>
      </div>
      {bands.map((b) => (
        <div key={b.from} className="grid grid-cols-[8rem_1fr] items-center gap-3">
          <div className="text-right text-xs text-slate-500">{bandLabel(b)}</div>
          <div className="space-y-0.5">
            {bar(b.answered, ANSWERED, 'Atendidas')}
            {bar(b.abandoned, ABANDONED, 'Abandonadas')}
          </div>
        </div>
      ))}
    </Card>
  );
}

const WEEK = [[1, 'Seg'], [2, 'Ter'], [3, 'Qua'], [4, 'Qui'], [5, 'Sex'], [6, 'Sáb'], [0, 'Dom']] as const;

/** Chamadas recebidas por dia da semana e hora: mais escuro (ou mais claro, no tema escuro) = mais ligações. */
export function Heatmap({ cells }: { cells: HeatCell[] }) {
  if (!cells.length) return null;
  const max = Math.max(...cells.map((c) => c.calls));
  const at = new Map(cells.map((c) => [`${c.day}:${c.hour}`, c.calls]));
  const hours = Array.from({ length: 24 }, (_, h) => h);
  return (
    <Card className="space-y-2 overflow-x-auto p-4">
      <h2 className="text-sm font-semibold">Quando o telefone toca</h2>
      <table className="w-full min-w-[640px] table-fixed border-separate border-spacing-0.5 text-[10px] text-slate-500">
        <thead>
          <tr><th className="w-9" />{hours.map((h) => <th key={h} className="font-normal">{h % 2 ? '' : `${h}h`}</th>)}</tr>
        </thead>
        <tbody>
          {WEEK.map(([day, label]) => (
            <tr key={day}>
              <th className="text-left font-normal">{label}</th>
              {hours.map((hour) => {
                const n = at.get(`${day}:${hour}`) ?? 0;
                return (
                  <td key={hour} title={`${label}, ${hour}h: ${n} ${n === 1 ? 'chamada' : 'chamadas'}`} className="h-5 rounded-sm bg-slate-100"
                    style={n ? { backgroundColor: `color-mix(in oklab, #257de0 ${Math.round(18 + (n / max) * 82)}%, var(--color-white))` } : undefined}>
                    <span className="sr-only">{n}</span>
                  </td>
                );
              })}
            </tr>
          ))}
        </tbody>
      </table>
      <p className="text-xs text-slate-500">Passe o mouse para ver o número. A casa mais forte tem {max} {max === 1 ? 'chamada' : 'chamadas'} no período.</p>
    </Card>
  );
}
