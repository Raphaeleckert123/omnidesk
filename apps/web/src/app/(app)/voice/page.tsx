'use client';

import Link from 'next/link';
import { useCallback, useEffect, useState } from 'react';
import { openCodeCall, useCanReceiveCode } from '@/components/code-call';
import { IconLock } from '@/components/icons';
import { Badge, Button, Card, ErrorText, PageHeader } from '@/components/ui';
import { api } from '@/lib/api';
import { useAuth } from '@/lib/auth';
import { dateTime, duration } from '@/lib/format';
import { requestOpenConversation } from '@/lib/phone';
import { useReconnected, useSocketEvent } from '@/lib/socket';
import { INTERNAL_CALL_LABEL, isSupervisor, VOICE_STATUS_LABEL, type InternalCallRow, type VoiceBoard, type VoiceCallbackRow, type VoiceCallRow, type VoiceCallView } from '@/lib/types';

const STATUS_COLOR: Record<string, 'gray' | 'green' | 'yellow' | 'blue' | 'red' | 'purple'> = {
  offline: 'gray', available: 'green', paused: 'yellow', ringing: 'blue', oncall: 'red', wrapup: 'purple',
};
const CALL_LABEL: Record<string, string> = {
  ivr: 'Na URA', queued: 'Na fila', ringing: 'Tocando', dialing: 'Chamando', answered: 'Em ligação', survey: 'Na pesquisa', completed: 'Atendida',
  abandoned: 'Abandonada', unanswered: 'Sem atendimento', closed_hours: 'Fora do horário', failed: 'Não completada', callback: 'Pediu retorno',
};
const CALLBACK_LABEL: Record<VoiceCallbackRow['status'], string> = {
  pending: 'Aguardando atendente', calling: 'Ligando', done: 'Retornado', failed: 'Não conseguiu', cancelled: 'Cancelado',
};

function Stat({ label, value, tone }: { label: string; value: string | number; tone?: string }) {
  return (
    <Card className="p-4">
      <div className="text-xs font-medium uppercase tracking-wide text-slate-500">{label}</div>
      <div className={`mt-1 text-2xl font-semibold tabular-nums ${tone ?? ''}`}>{value}</div>
    </Card>
  );
}

const secondsSince = (ms: number | null) => (ms ? Math.max(0, Math.round((Date.now() - ms) / 1000)) : null);

export default function VoicePage() {
  const { user } = useAuth();
  const sup = isSupervisor(user?.role);
  const canCode = useCanReceiveCode();
  const [board, setBoard] = useState<VoiceBoard | null>(null);
  const [history, setHistory] = useState<VoiceCallRow[]>([]);
  const [internal, setInternal] = useState<InternalCallRow[]>([]);
  const [playing, setPlaying] = useState<string | null>(null);
  const [callbacks, setCallbacks] = useState<VoiceCallbackRow[]>([]);
  const [error, setError] = useState('');
  const [, tick] = useState(0);

  const loadHistory = useCallback(() => {
    api.get<VoiceCallRow[]>('/voice/calls?limit=50').then(setHistory).catch(() => {});
    api.get<InternalCallRow[]>('/voice/internal-calls?limit=50').then(setInternal).catch(() => {});
  }, []);
  const loadCallbacks = useCallback(() => { if (sup) api.get<VoiceCallbackRow[]>('/voice/callbacks').then(setCallbacks).catch(() => {}); }, [sup]);
  const loadBoard = useCallback(() => {
    if (sup) api.get<VoiceBoard>('/voice/board').then(setBoard).catch((e) => setError((e as Error).message));
  }, [sup]);

  useEffect(() => {
    loadBoard(); loadHistory(); loadCallbacks();
    const t = setInterval(() => tick((n) => n + 1), 1000);
    const h = setInterval(() => { loadHistory(); loadCallbacks(); }, 30_000);
    return () => { clearInterval(t); clearInterval(h); };
  }, [loadBoard, loadHistory, loadCallbacks]);
  useSocketEvent<VoiceBoard>('voice_board', useCallback((b) => { setBoard(b); loadCallbacks(); }, [loadCallbacks]));
  useSocketEvent('connect', loadBoard);
  useReconnected(useCallback(() => { loadHistory(); loadCallbacks(); }, [loadHistory, loadCallbacks]));
  // Ligação interna terminou: a gravação chega logo depois.
  useSocketEvent<{ status: string }>('voice_internal', useCallback((e) => { if (e.status === 'ended') setTimeout(loadHistory, 1500); }, [loadHistory]));

  async function agentState(userId: string, status: 'paused' | 'offline') {
    setError('');
    try { await api.put(`/voice/agents/${userId}/state`, { status }); loadBoard(); } catch (e) { setError((e as Error).message); }
  }
  async function cancelCallback(c: VoiceCallbackRow) {
    if (!confirm(`Cancelar o retorno para ${c.contactName}? O cliente não receberá a ligação.`)) return;
    try { await api.post(`/voice/callbacks/${c.id}/cancel`); loadCallbacks(); } catch (e) { setError((e as Error).message); }
  }
  async function hangup(c: VoiceCallView) {
    if (!confirm(`Encerrar a chamada de ${c.contactName || c.from}?`)) return;
    try { await api.post(`/voice/calls/${c.id}/hangup`); } catch (e) { setError((e as Error).message); }
  }

  return (
    <div className="max-w-6xl space-y-6">
      <PageHeader title="Telefone" description={sup ? 'Filas, atendentes e chamadas em tempo real.' : 'Suas chamadas recentes. Entre no telefone pela barra lateral.'}
        actions={(
          <div className="flex flex-wrap gap-2">
            {(sup || user?.permissions?.includes('voice.monitor')) && <Link href="/voice/wallboard"><Button>Painel ao vivo</Button></Link>}
            {sup && <Link href="/voice/reports"><Button variant="secondary">Relatórios</Button></Link>}
            {canCode && <Button variant="secondary" onClick={openCodeCall}><IconLock size={15} /> Receber código</Button>}
          </div>
        )} />
      <ErrorText>{error}</ErrorText>

      {sup && board && (
        <>
          {!board.connected && (
            <div className="rounded-lg bg-red-50 px-4 py-3 text-sm text-red-800">O servidor de voz (Asterisk) está fora do ar ou sem conexão com o OmniDesk. Chamadas não estão sendo recebidas.</div>
          )}
          <div className="grid grid-cols-2 gap-4 md:grid-cols-6">
            <Stat label="Recebidas hoje" value={board.today.received} />
            <Stat label="Atendidas" value={board.today.answered} />
            <Stat label="Abandonadas" value={board.today.abandoned} tone={board.today.abandoned ? 'text-amber-600' : ''} />
            <Stat label="Nível de serviço" value={board.today.serviceLevel == null ? '—' : `${board.today.serviceLevel}%`}
              tone={board.today.serviceLevel != null && board.today.serviceLevel < 80 ? 'text-red-600' : 'text-emerald-700'} />
            <Stat label="Espera média" value={duration(board.today.averageWaitSeconds)} />
            <Stat label="Conversa média" value={duration(board.today.averageTalkSeconds)} />
            <Stat label="Ligações feitas" value={`${board.today.outbound ?? 0} (${board.today.outboundConnected ?? 0} atendidas)`} />
          </div>
          <p className="-mt-3 text-xs text-slate-500">Nível de serviço: atendidas em até 20 s ÷ (atendidas + abandonadas depois de 5 s).</p>

          <div className="grid gap-6 lg:grid-cols-2">
            <Card className="p-5">
              <h2 className="mb-3 font-semibold">Filas</h2>
              <table className="w-full text-sm">
                <thead className="text-left text-xs text-slate-500"><tr><th className="pb-2">Fila</th><th>Esperando</th><th>Maior espera</th><th>Livres</th></tr></thead>
                <tbody className="divide-y divide-slate-100">
                  {board.queues.map((q) => (
                      <tr key={q.queueId}>
                        <td className="py-2">{q.name}</td>
                        <td className={q.waiting ? 'font-semibold text-amber-700' : ''}>{q.waiting}{q.callbacks ? <span className="ml-1 text-xs font-normal text-slate-500">({q.callbacks} retorno{q.callbacks > 1 ? 's' : ''})</span> : null}</td>
                        <td>{q.waiting ? duration(q.longestWaitSeconds) : '—'}</td>
                        <td className={!q.agentsAvailable && q.waiting ? 'font-semibold text-red-600' : ''}>{q.agentsAvailable}</td>
                      </tr>
                  ))}
                </tbody>
              </table>
            </Card>

            <Card className="p-5">
              <h2 className="mb-3 font-semibold">Atendentes no telefone</h2>
              {board.agents.length === 0 && <p className="text-sm text-slate-500">Ninguém entrou no telefone ainda.</p>}
              <ul className="divide-y divide-slate-100">
                {board.agents.map((a) => (
                  <li key={a.userId} className="flex items-center justify-between gap-2 py-2 text-sm">
                    <div className="min-w-0">
                      <div className="flex items-center gap-2">
                        <span className="truncate font-medium">{a.name}</span>
                        <Badge color={STATUS_COLOR[a.status]}>{VOICE_STATUS_LABEL[a.status]}</Badge>
                      </div>
                      <div className="text-xs text-slate-500">
                        {a.since ? `há ${duration(secondsSince(a.since))}` : ''}{a.reason ? ` · ${a.reason}` : ''}
                      </div>
                    </div>
                    {a.status !== 'offline' && (
                      <div className="flex shrink-0 gap-1">
                        {a.status === 'available' && <Button variant="ghost" className="px-2 py-1 text-xs" onClick={() => agentState(a.userId, 'paused')}>Pausar</Button>}
                        {!['ringing', 'oncall'].includes(a.status) && (
                          <Button variant="ghost" className="px-2 py-1 text-xs" onClick={() => agentState(a.userId, 'offline')}>Tirar</Button>
                        )}
                      </div>
                    )}
                  </li>
                ))}
              </ul>
            </Card>
          </div>

          <Card className="p-5">
            <h2 className="mb-3 font-semibold">Chamadas agora ({board.calls.length})</h2>
            {board.calls.length === 0 && <p className="text-sm text-slate-500">Nenhuma chamada em curso.</p>}
            <table className="w-full text-sm">
              <tbody className="divide-y divide-slate-100">
                {board.calls.map((c) => (
                  <tr key={c.id}>
                    <td className="py-2"><div className="font-medium">{c.contactName || c.from}</div><div className="text-xs text-slate-500">{c.from}</div></td>
                    <td><Badge color={c.status === 'answered' ? 'red' : c.status === 'queued' ? 'yellow' : 'blue'}>{CALL_LABEL[c.status] ?? c.status}</Badge>{c.held && <span className="ml-1 text-xs text-slate-500">em espera</span>}</td>
                    <td className="text-slate-600">{c.departmentName || '—'}</td>
                    <td className="text-slate-600">{c.agentName || '—'}</td>
                    <td className="tabular-nums text-slate-600">{duration(secondsSince(c.answeredAt ?? c.queuedAt ?? c.startedAt))}</td>
                    <td className="text-right"><Button variant="ghost" className="px-2 py-1 text-xs" onClick={() => hangup(c)}>Encerrar</Button></td>
                  </tr>
                ))}
              </tbody>
            </table>
          </Card>
        </>
      )}

      {sup && callbacks.length > 0 && (
        <Card className="p-5">
          <h2 className="mb-3 font-semibold">Retornos pedidos ({callbacks.filter((c) => c.status === 'pending').length} aguardando)</h2>
          <table className="w-full text-sm">
            <thead className="text-left text-xs text-slate-500"><tr><th className="pb-2">Pedido em</th><th>Cliente</th><th>Fila</th><th>Situação</th><th>Tentativas</th><th /></tr></thead>
            <tbody className="divide-y divide-slate-100">
              {callbacks.slice(0, 30).map((c) => (
                <tr key={c.id}>
                  <td className="py-2">{dateTime(c.requestedAt)}</td>
                  <td>{c.contactName}<div className="text-xs text-slate-500">{c.number}</div></td>
                  <td>{board?.queues.find((q) => q.queueId === c.queueId)?.name ?? '—'}</td>
                  <td>{CALLBACK_LABEL[c.status]}{c.result && c.status !== 'done' ? <div className="text-xs text-slate-500">{c.result}</div> : null}</td>
                  <td className="tabular-nums">{c.attempts}</td>
                  <td className="text-right">{c.status === 'pending' && <Button variant="ghost" className="px-2 py-1 text-xs" onClick={() => cancelCallback(c)}>Cancelar</Button>}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </Card>
      )}

      <Card className="p-5">
        <h2 className="mb-3 font-semibold">{sup ? 'Últimas chamadas' : 'Minhas últimas chamadas'}</h2>
        {history.length === 0 && <p className="text-sm text-slate-500">Nenhuma chamada ainda.</p>}
        <table className="w-full text-sm">
          <thead className="text-left text-xs text-slate-500"><tr><th className="pb-2">Quando</th><th>Número</th><th>Situação</th><th>Espera</th><th>Conversa</th><th /></tr></thead>
          <tbody className="divide-y divide-slate-100">
            {history.map((c) => (
              <tr key={c.id}>
                <td className="py-2">{dateTime(c.startedAt)}</td>
                <td title={c.direction === 'out' && c.fromNumber ? `Saiu por ${c.fromNumber}` : undefined}>{c.direction === 'out' ? `↗ ${c.toNumber}` : c.fromNumber}</td>
                <td>{CALL_LABEL[c.status] ?? c.status}{c.transfers ? ` · ${c.transfers} transf.` : ''}{c.recordingMediaId ? ' · 🎙️' : ''}{c.rating ? ` · nota ${c.rating}` : ''}
                  {c.mos != null && c.mos < 3.5 ? <span className="ml-1 text-xs text-amber-700" title={`Qualidade do áudio estimada (MOS): ${c.mos}`}>· áudio ruim</span> : null}</td>
                <td>{duration(c.waitSeconds)}</td>
                <td>{duration(c.talkSeconds)}</td>
                <td className="text-right">
                  <Link href="/inbox" onClick={() => requestOpenConversation(c.conversationId)} className="text-xs text-brand-700 hover:underline">Abrir</Link>
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      </Card>

      <Card className="p-5">
        <h2 className="mb-1 font-semibold">{sup ? 'Ligações entre ramais' : 'Minhas ligações entre ramais'}</h2>
        <p className="mb-3 text-xs text-slate-500">Ligações internas também passam pela central: ficam gravadas (cifradas) e registradas aqui.</p>
        {internal.length === 0 && <p className="text-sm text-slate-500">Nenhuma ligação interna ainda.</p>}
        {internal.length > 0 && (
          <table className="w-full text-sm">
            <thead className="text-left text-xs text-slate-500"><tr><th className="pb-2">Quando</th><th>De</th><th>Para</th><th>Situação</th><th>Conversa</th><th className="text-right">Gravação</th></tr></thead>
            <tbody className="divide-y divide-slate-100">
              {internal.map((c) => (
                <tr key={c.id} className="align-middle">
                  <td className="py-2">{dateTime(c.startedAt)}</td>
                  <td>{c.fromName} <span className="text-xs text-slate-500">({c.fromExt})</span></td>
                  <td>{c.toName} <span className="text-xs text-slate-500">({c.toExt})</span></td>
                  <td>{INTERNAL_CALL_LABEL[c.status] ?? c.status}</td>
                  <td>{duration(c.talkSeconds)}</td>
                  <td className="py-1 text-right">
                    {c.recording && playing === c.id && <audio src={c.recording.url} controls autoPlay className="ml-auto h-8 w-60" />}
                    {c.recording && playing !== c.id && <Button variant="secondary" className="px-2 py-1 text-xs" onClick={() => setPlaying(c.id)}>▶ Ouvir</Button>}
                    {!c.recording && <span className="text-xs text-slate-400">—</span>}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        )}
      </Card>
    </div>
  );
}
