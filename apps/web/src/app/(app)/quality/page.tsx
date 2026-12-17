'use client';

import Link from 'next/link';
import { useEffect, useState } from 'react';
import { CriterionBar, ReviewDetails, scoreColor } from '@/components/review';
import { Badge, Card, cx } from '@/components/ui';
import { api } from '@/lib/api';
import { useAuth } from '@/lib/auth';
import { dateTime } from '@/lib/format';
import { requestOpenConversation } from '@/lib/phone';
import { isSupervisor, type ConversationReview } from '@/lib/types';

interface Summary {
  days: number; criteria: { key: string; label: string }[];
  total: { reviews: number; score: number | null; criteria: Record<string, number | null> };
  agents: { id: string; name: string; reviews: number; score: number | null; low: number; criteria: Record<string, number | null> }[];
}

const PERIODS = [7, 30, 90, 365];

/** Qualidade do atendimento: avaliações feitas pela IA, por atendente e por critério. */
export default function QualityPage() {
  const { user } = useAuth();
  const sup = isSupervisor(user?.role);
  const [days, setDays] = useState(30);
  const [agentId, setAgentId] = useState('');
  const [low, setLow] = useState(false);
  const [summary, setSummary] = useState<Summary | null>(null);
  const [reviews, setReviews] = useState<ConversationReview[] | null>(null);
  const [blocked, setBlocked] = useState('');
  const [openId, setOpenId] = useState<string | null>(null);

  useEffect(() => {
    if (sup) api.get<Summary>(`/quality/summary?days=${days}`).then(setSummary).catch(() => setSummary(null));
  }, [sup, days]);
  useEffect(() => {
    const q = new URLSearchParams({ days: String(days), ...(agentId ? { agentId } : {}), ...(low ? { low: 'true' } : {}) });
    api.get<ConversationReview[]>(`/quality/reviews?${q}`).then((r) => { setReviews(r); setBlocked(''); })
      .catch((e) => { setReviews([]); setBlocked((e as Error).message); });
  }, [days, agentId, low]);

  // Atendente: médias calculadas das próprias avaliações.
  const mine = !sup && reviews?.length ? {
    score: Math.round(reviews.reduce((a, r) => a + r.score, 0) / reviews.length),
    criteria: reviews[0]!.criteria.map((c) => ({ ...c, score: Math.round((reviews.reduce((a, r) => a + (r.scores[c.key] ?? 0), 0) / reviews.length) * 10) / 10 })),
  } : null;

  return (
    <div className="mx-auto max-w-6xl space-y-5 p-6">
      <div className="flex flex-wrap items-end justify-between gap-3">
        <div>
          <h1 className="text-xl font-semibold">Qualidade do atendimento</h1>
          <p className="text-sm text-slate-500">
            {sup ? 'A IA avalia cada atendimento finalizado: cordialidade, clareza e escrita, empatia, resolução, agilidade e procedimentos.'
              : 'Como a IA avaliou os seus atendimentos — use os comentários para melhorar.'}
            {user?.role === 'admin' && <> Configure em <Link className="text-brand-600 underline" href="/admin/ai">Inteligência artificial</Link>.</>}
          </p>
        </div>
        <select className="rounded-lg border border-slate-300 bg-white px-2 py-1 text-sm" value={days} onChange={(e) => setDays(Number(e.target.value))} aria-label="Período">
          {PERIODS.map((d) => <option key={d} value={d}>Últimos {d} dias</option>)}
        </select>
      </div>

      {blocked && <Card className="p-5 text-sm text-slate-600">{blocked}</Card>}

      {sup && summary && (
        <>
          <div className="grid gap-4 sm:grid-cols-3">
            <Card className="p-4">
              <div className="text-xs text-slate-500">Nota média</div>
              <div className="mt-1 flex items-center gap-2 text-2xl font-semibold">{summary.total.score ?? '—'}<span className="text-sm font-normal text-slate-400">/100</span></div>
            </Card>
            <Card className="p-4">
              <div className="text-xs text-slate-500">Atendimentos avaliados</div>
              <div className="mt-1 text-2xl font-semibold">{summary.total.reviews}</div>
            </Card>
            <Card className="p-4">
              <div className="text-xs text-slate-500">Notas baixas (abaixo de 50)</div>
              <div className="mt-1 text-2xl font-semibold">{summary.agents.reduce((a, g) => a + g.low, 0)}</div>
            </Card>
          </div>

          <div className="grid gap-4 lg:grid-cols-3">
            <Card className="space-y-2 p-4">
              <h2 className="text-sm font-semibold">Média por critério (1 a 5)</h2>
              {summary.criteria.map((c) => <CriterionBar key={c.key} label={c.label} score={summary.total.criteria[c.key] ?? null} />)}
            </Card>
            <Card className="overflow-x-auto p-0 lg:col-span-2">
              <table className="w-full text-sm">
                <thead className="bg-slate-50 text-left text-xs text-slate-500">
                  <tr>
                    <th className="px-3 py-2">Atendente</th><th className="px-2 py-2">Nota</th><th className="px-2 py-2">Avaliados</th>
                    {summary.criteria.map((c) => <th key={c.key} className="px-2 py-2" title={c.label}>{c.label.split(' ')[0]}</th>)}
                    <th className="px-2 py-2">Baixas</th>
                  </tr>
                </thead>
                <tbody>
                  {summary.agents.map((a) => (
                    <tr key={a.id} className={cx('cursor-pointer border-t border-slate-100 hover:bg-slate-50', agentId === a.id && 'bg-brand-50')}
                      onClick={() => setAgentId(agentId === a.id ? '' : a.id)} title="Clique para ver só as avaliações deste atendente">
                      <td className="px-3 py-2 font-medium">{a.name}</td>
                      <td className="px-2 py-2"><Badge color={scoreColor(a.score)}>{a.score ?? '—'}</Badge></td>
                      <td className="px-2 py-2">{a.reviews}</td>
                      {summary.criteria.map((c) => <td key={c.key} className="px-2 py-2 text-slate-600">{a.criteria[c.key] ?? '—'}</td>)}
                      <td className={cx('px-2 py-2', a.low ? 'font-semibold text-red-600' : 'text-slate-400')}>{a.low}</td>
                    </tr>
                  ))}
                  {!summary.agents.length && <tr><td colSpan={4 + summary.criteria.length} className="px-3 py-6 text-center text-slate-500">Nenhuma avaliação no período.</td></tr>}
                </tbody>
              </table>
            </Card>
          </div>
        </>
      )}

      {mine && (
        <div className="grid gap-4 sm:grid-cols-3">
          <Card className="p-4">
            <div className="text-xs text-slate-500">Sua nota média</div>
            <div className="mt-1 text-2xl font-semibold">{mine.score}<span className="text-sm font-normal text-slate-400">/100</span></div>
            <div className="text-xs text-slate-500">{reviews!.length} atendimento(s) avaliado(s)</div>
          </Card>
          <Card className="space-y-2 p-4 sm:col-span-2">
            {mine.criteria.map((c) => <CriterionBar key={c.key} label={c.label} score={c.score} />)}
          </Card>
        </div>
      )}

      {!blocked && (
        <Card className="p-0">
          <div className="flex flex-wrap items-center justify-between gap-2 border-b border-slate-100 px-4 py-3">
            <h2 className="text-sm font-semibold">
              Avaliações{agentId && summary ? ` · ${summary.agents.find((a) => a.id === agentId)?.name ?? ''}` : ''}
              {agentId && <button className="ml-2 text-xs font-normal text-brand-600 hover:underline" onClick={() => setAgentId('')}>ver todos</button>}
            </h2>
            <label className="flex items-center gap-2 text-sm text-slate-600">
              <input type="checkbox" checked={low} onChange={(e) => setLow(e.target.checked)} /> Só notas baixas
            </label>
          </div>
          {reviews === null ? <p className="p-4 text-sm text-slate-500">Carregando...</p> : !reviews.length ? (
            <p className="p-6 text-center text-sm text-slate-500">Nenhuma avaliação no período.</p>
          ) : (
            <ul className="divide-y divide-slate-100">
              {reviews.map((r) => (
                <li key={r.id} className="px-4 py-3">
                  <button className="flex w-full flex-wrap items-center gap-x-3 gap-y-1 text-left" onClick={() => setOpenId(openId === r.id ? null : r.id)}>
                    <Badge color={scoreColor(r.score)}>{r.score}</Badge>
                    <span className="text-sm font-medium">{r.agentName}</span>
                    <span className="text-xs text-slate-500">Protocolo {r.protocol ?? '—'} · {dateTime(r.createdAt)}</span>
                    {!!r.details?.alerts?.length && <Badge color="red">⚠️ {r.details.alerts.length}</Badge>}
                    <span className="min-w-0 flex-1 truncate text-xs text-slate-600">{r.details?.summary}</span>
                    <span className="text-xs text-brand-600">{openId === r.id ? 'fechar' : 'detalhes'}</span>
                  </button>
                  {openId === r.id && (
                    <div className="mt-3 max-w-2xl">
                      <ReviewDetails r={r} />
                      <Link href="/inbox" onClick={() => requestOpenConversation(r.conversationId)} className="mt-2 inline-block text-xs text-brand-600 hover:underline">Abrir o atendimento →</Link>
                    </div>
                  )}
                </li>
              ))}
            </ul>
          )}
        </Card>
      )}
    </div>
  );
}
