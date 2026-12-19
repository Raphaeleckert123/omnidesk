'use client';

/**
 * Painéis de IA e satisfação: resumo e sentimento do atendimento, avaliação do atendente e a nota CSAT. Também guarda a consulta (em cache) de quais recursos de IA o canal tem ligados.
 */
import { useEffect, useState } from 'react';
import { ReviewDetails, scoreColor } from '@/components/review';
import { Badge, Button, ErrorText } from '@/components/ui';
import { api } from '@/lib/api';
import { useAuth } from '@/lib/auth';
import { isSupervisor, type AiInsights, type ConversationReview, type ConversationView } from '@/lib/types';
import { SENTIMENT, URGENCY } from './shared';

export const aiStatus = new Map<string, Promise<{ enabled: boolean; copilot: boolean }>>();

/** IA ativa e configurada neste canal (o canal pode desligar a IA ou só o copiloto). Uma consulta por canal e sessão. */
export function useAiEnabled(channelId: string, what: 'enabled' | 'copilot' = 'enabled') {
  const [enabled, setEnabled] = useState(false);
  useEffect(() => {
    let p = aiStatus.get(channelId);
    if (!p) {
      p = api.get<{ enabled: boolean; copilot: boolean }>(`/ai/status?channelId=${channelId}`)
        .catch(() => { aiStatus.delete(channelId); return { enabled: false, copilot: false }; });
      aiStatus.set(channelId, p);
    }
    let alive = true;
    void p.then((v) => alive && setEnabled(!!v[what]));
    return () => { alive = false; };
  }, [channelId, what]);
  return enabled;
}

/** Nota da pesquisa de satisfação (1 a 5). */
export function CsatBadge({ score }: { score: number }) {
  return <span title={`Nota ${score} de 5 na pesquisa de satisfação`}><Badge color={score >= 4 ? 'green' : score === 3 ? 'yellow' : 'red'}>{'★'.repeat(score)}{'☆'.repeat(5 - score)}</Badge></span>;
}

export function InsightsPanel({ conv, onSaved }: { conv: ConversationView; onSaved(c: ConversationView): void }) {
  const enabled = useAiEnabled(conv.channel.id);
  const [busy, setBusy] = useState<'' | 'classify' | 'summary'>('');
  const [error, setError] = useState('');
  const ins = conv.aiInsights;
  if (!enabled && !ins) return null;

  async function run(mode: 'classify' | 'summary') {
    setBusy(mode);
    setError('');
    try {
      const aiInsights = await api.post<AiInsights>(`/conversations/${conv.id}/ai/analyze`, { mode });
      onSaved({ ...conv, aiInsights });
    } catch (e) {
      setError((e as Error).message);
    } finally {
      setBusy('');
    }
  }

  return (
    <div className="space-y-2 rounded-lg border border-fuchsia-200 bg-fuchsia-50/50 p-3">
      <h3 className="text-xs font-semibold uppercase tracking-wide text-fuchsia-800">✨ Análise da IA</h3>
      {ins?.intent && <div className="text-sm font-medium text-slate-800">{ins.intent}</div>}
      {ins && (ins.sentiment || ins.urgency || ins.tags?.length) ? (
        <div className="flex flex-wrap gap-1">
          {ins.sentiment && SENTIMENT[ins.sentiment] && <Badge color={SENTIMENT[ins.sentiment]!.color}>{SENTIMENT[ins.sentiment]!.label}</Badge>}
          {ins.urgency && URGENCY[ins.urgency] && <Badge color={URGENCY[ins.urgency]!.color}>{URGENCY[ins.urgency]!.label}</Badge>}
          {ins.tags?.map((t) => <Badge key={t} color="purple">#{t}</Badge>)}
        </div>
      ) : null}
      {ins?.summary && <p className="whitespace-pre-wrap text-xs text-slate-700">{ins.summary}</p>}
      {!ins && <p className="text-xs text-slate-500">Ainda sem análise.</p>}
      <ErrorText>{error}</ErrorText>
      {enabled && (
        <div className="flex gap-1">
          <Button variant="secondary" className="flex-1 px-2 py-1 text-xs" disabled={!!busy} onClick={() => run('classify')}>{busy === 'classify' ? 'Analisando...' : 'Classificar'}</Button>
          <Button variant="secondary" className="flex-1 px-2 py-1 text-xs" disabled={!!busy} onClick={() => run('summary')}>{busy === 'summary' ? 'Resumindo...' : ins?.summary ? 'Atualizar resumo' : 'Gerar resumo'}</Button>
        </div>
      )}
    </div>
  );
}

/** Avaliação do atendente pela IA (supervisor vê todas; o atendente vê as próprias, se liberado). */
export function ReviewPanel({ conv }: { conv: ConversationView }) {
  const { user } = useAuth();
  const sup = isSupervisor(user?.role);
  const enabled = useAiEnabled(conv.channel.id);
  const [review, setReview] = useState<ConversationReview | null>(null);
  const [open, setOpen] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  // Atendimento finalizado: a avaliação automática chega depois (com a atualização da conversa), então recarrega a cada aviso.
  const reloadKey = conv.status === 'closed' ? conv : conv.id;
  useEffect(() => {
    let alive = true;
    api.get<ConversationReview | null>(`/conversations/${conv.id}/review`).then((r) => alive && setReview(r || null)).catch(() => {});
    return () => { alive = false; };
  }, [conv.id, reloadKey]);
  useEffect(() => { setReview(null); setOpen(false); }, [conv.id]);
  const canRun = sup && enabled && !!conv.assignedUser;
  if (!review && !canRun) return null;

  async function run() {
    setBusy(true);
    setError('');
    try { setReview(await api.post<ConversationReview>(`/conversations/${conv.id}/ai/review`)); setOpen(true); }
    catch (e) { setError((e as Error).message); }
    finally { setBusy(false); }
  }

  return (
    <div className="space-y-2 rounded-lg border border-sky-200 bg-sky-50/50 p-3">
      <div className="flex items-center justify-between gap-2">
        <h3 className="text-xs font-semibold uppercase tracking-wide text-sky-800">🎯 Avaliação do atendimento</h3>
        {review && <Badge color={scoreColor(review.score)}>{review.score}/100</Badge>}
      </div>
      {review ? (
        <>
          {review.details?.summary && !open && <p className="line-clamp-3 text-xs text-slate-700">{review.details.summary}</p>}
          {!!review.details?.alerts?.length && !open && <p className="text-xs font-medium text-red-700">⚠️ {review.details.alerts.length} alerta(s)</p>}
          {open && <ReviewDetails r={review} />}
          <button className="text-xs font-medium text-sky-700 hover:underline" onClick={() => setOpen((v) => !v)}>{open ? 'Ver menos' : 'Ver detalhes'}</button>
        </>
      ) : <p className="text-xs text-slate-500">{conv.status === 'closed' ? 'Ainda não avaliado.' : 'A avaliação fica pronta ao finalizar (se ativada).'}</p>}
      <ErrorText>{error}</ErrorText>
      {canRun && (
        <Button variant="secondary" className="w-full px-2 py-1 text-xs" disabled={busy} onClick={run}>
          {busy ? 'Avaliando...' : review ? 'Avaliar de novo' : 'Avaliar atendimento'}
        </Button>
      )}
    </div>
  );
}
