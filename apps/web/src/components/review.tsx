'use client';

import { duration } from '@/lib/format';
import type { ConversationReview } from '@/lib/types';

export const scoreColor = (n: number | null | undefined) => (n == null ? 'gray' : n >= 75 ? 'green' : n >= 50 ? 'yellow' : 'red') as 'gray' | 'green' | 'yellow' | 'red';

/** Barra de 1 a 5 de um critério. */
export function CriterionBar({ label, score, comment }: { label: string; score: number | null; comment?: string }) {
  const pct = score == null ? 0 : (score / 5) * 100;
  const bar = score == null ? 'bg-slate-300' : score >= 4 ? 'bg-emerald-500' : score >= 3 ? 'bg-amber-400' : 'bg-red-500';
  return (
    <div title={comment || undefined}>
      <div className="flex justify-between text-xs"><span className="text-slate-600">{label}</span><span className="font-medium text-slate-800">{score ?? '—'}</span></div>
      <div className="mt-0.5 h-1.5 rounded-full bg-slate-200"><div className={`h-1.5 rounded-full ${bar}`} style={{ width: `${pct}%` }} /></div>
      {comment && <p className="mt-0.5 text-[11px] leading-snug text-slate-500">{comment}</p>}
    </div>
  );
}

/** Detalhes de uma avaliação (a nota geral fica com quem mostra): tempos, critérios, pontos fortes, o que melhorar e alertas. */
export function ReviewDetails({ r, compact = false }: { r: ConversationReview; compact?: boolean }) {
  const d = r.details ?? {};
  return (
    <div className="space-y-3">
      {r.timing && (
        <p className="text-[11px] text-slate-500">
          ⏱️ 1ª resposta {duration(r.timing.firstResponse)} · média {duration(r.timing.avgResponse)} · maior espera {duration(r.timing.longestWait)}
        </p>
      )}
      {d.summary && <p className="text-xs text-slate-700">{d.summary}</p>}
      {!!d.alerts?.length && (
        <ul className="space-y-1 rounded-md bg-red-50 px-2 py-1.5 text-xs text-red-800">
          {d.alerts.map((a, i) => <li key={i}>⚠️ {a}</li>)}
        </ul>
      )}
      <div className="space-y-2">
        {r.criteria.map((c) => <CriterionBar key={c.key} label={c.label} score={c.score} comment={compact ? undefined : c.comment} />)}
      </div>
      {!!d.strengths?.length && (
        <div>
          <div className="text-[11px] font-semibold uppercase tracking-wide text-emerald-700">Pontos fortes</div>
          <ul className="list-disc pl-4 text-xs text-slate-700">{d.strengths.map((s, i) => <li key={i}>{s}</li>)}</ul>
        </div>
      )}
      {!!d.improvements?.length && (
        <div>
          <div className="text-[11px] font-semibold uppercase tracking-wide text-amber-700">Pode melhorar</div>
          <ul className="list-disc pl-4 text-xs text-slate-700">{d.improvements.map((s, i) => <li key={i}>{s}</li>)}</ul>
        </div>
      )}
    </div>
  );
}
