'use client';

import Link from 'next/link';
import { useCallback, useEffect, useRef, useState } from 'react';
import { Badge, Button, Card, cx, ErrorText, PageHeader, Select } from '@/components/ui';
import { api } from '@/lib/api';
import { useAuth } from '@/lib/auth';
import { duration } from '@/lib/format';
import { usePhone } from '@/lib/phone';
import { useSocketEvent } from '@/lib/socket';
import { playSound } from '@/lib/sounds';
import { isSupervisor, MONITOR_LABEL, VOICE_STATUS_LABEL, type MonitorMode, type VoiceBoard } from '@/lib/types';

type BoardQueue = VoiceBoard['queues'][number];
type BoardCall = VoiceBoard['calls'][number];
interface Alert { key: string; level: 'critical' | 'warning'; text: string }

const STATUS_COLOR: Record<string, 'gray' | 'green' | 'yellow' | 'blue' | 'red' | 'purple'> = {
  offline: 'gray', available: 'green', paused: 'yellow', ringing: 'blue', oncall: 'red', wrapup: 'purple',
};
const CALL_LABEL: Record<string, string> = { ivr: 'Na URA', queued: 'Na fila', ringing: 'Tocando', dialing: 'Chamando', answered: 'Em ligação', survey: 'Na pesquisa' };
const ORDER: Record<string, number> = { oncall: 0, ringing: 1, available: 2, wrapup: 3, paused: 4, offline: 5 };
const SOUND_KEY = 'omnidesk:painel-som';
const MONITORING_TITLE: Record<MonitorMode, string> = { listen: 'Ouvindo a ligação', whisper: 'Sussurrando para o atendente', barge: 'Você está na ligação' };

const secondsSince = (ms: number | null) => (ms ? Math.max(0, Math.round((Date.now() - ms) / 1000)) : null);

function queueAlerts(q: BoardQueue): Alert[] {
  const out: Alert[] = [];
  const holding = q.waiting - q.callbacks;
  const longest = secondsSince(q.oldestQueuedAt);
  if (holding > 0 && q.agentsOnline === 0) out.push({ key: `${q.queueId}:empty`, level: 'critical', text: `${q.name}: ${holding} esperando e ninguém da fila no telefone` });
  if (q.alertWaitSeconds && longest !== null && longest >= q.alertWaitSeconds) {
    out.push({ key: `${q.queueId}:wait`, level: 'critical', text: `${q.name}: cliente esperando há ${duration(longest)} (limite ${duration(q.alertWaitSeconds)})` });
  }
  if (q.today.serviceLevel !== null && q.today.serviceLevel < q.slaTarget) {
    out.push({ key: `${q.queueId}:sla`, level: 'warning', text: `${q.name}: nível de serviço de hoje em ${q.today.serviceLevel}% (meta ${q.slaTarget}%)` });
  }
  return out;
}

function Tile({ label, value, tone }: { label: string; value: string | number; tone?: string }) {
  return (
    <Card className="p-4">
      <div className="text-xs font-medium uppercase tracking-wide text-slate-500">{label}</div>
      <div className={cx('mt-1 text-3xl font-semibold tabular-nums', tone)}>{value}</div>
    </Card>
  );
}

export default function WallboardPage() {
  const { user } = useAuth();
  const phone = usePhone();
  const sup = isSupervisor(user?.role);
  const canMonitor = !!user?.permissions?.includes('voice.monitor');
  const allowed = sup || canMonitor;
  const [board, setBoard] = useState<VoiceBoard | null>(null);
  const [error, setError] = useState('');
  const [sound, setSound] = useState(false);
  const [full, setFull] = useState(false);
  const [busy, setBusy] = useState('');
  const [, tick] = useState(0);
  const root = useRef<HTMLDivElement>(null);
  const known = useRef(new Set<string>());

  const load = useCallback(() => {
    if (allowed) api.get<VoiceBoard>('/voice/board').then((b) => { setBoard(b); }).catch((e) => setError((e as Error).message));
  }, [allowed]);

  useEffect(() => {
    load();
    const t = setInterval(() => tick((n) => n + 1), 1000);
    // O tempo real avisa na hora; a consulta periódica cobre reconexões e os números do dia.
    const h = setInterval(load, 15_000);
    return () => { clearInterval(t); clearInterval(h); };
  }, [load]);
  useSocketEvent<VoiceBoard>('voice_board', useCallback((b) => setBoard(b), []));
  useSocketEvent('connect', load);

  useEffect(() => {
    try { setSound(localStorage.getItem(SOUND_KEY) === '1'); } catch { /* sem armazenamento */ }
    const onFull = () => setFull(document.fullscreenElement === root.current);
    document.addEventListener('fullscreenchange', onFull);
    return () => document.removeEventListener('fullscreenchange', onFull);
  }, []);

  const alerts: Alert[] = board ? [
    ...(!board.connected ? [{ key: 'pbx', level: 'critical' as const, text: 'Servidor de voz fora do ar: as chamadas não estão sendo recebidas' }] : []),
    ...board.queues.flatMap(queueAlerts),
  ].sort((a, b) => (a.level === b.level ? 0 : a.level === 'critical' ? -1 : 1)) : [];

  // Toca só quando aparece um alerta grave novo (não fica repetindo enquanto ele continua).
  const critical = alerts.filter((a) => a.level === 'critical').map((a) => a.key).join('|');
  useEffect(() => {
    const keys = critical ? critical.split('|') : [];
    if (sound && keys.some((k) => !known.current.has(k))) playSound('queue');
    known.current = new Set(keys);
  }, [critical, sound]);

  function toggleSound() {
    const on = !sound;
    setSound(on);
    try { localStorage.setItem(SOUND_KEY, on ? '1' : '0'); } catch { /* sem armazenamento */ }
    if (on) setTimeout(() => playSound('queue'), 0);
  }
  function toggleFull() {
    if (document.fullscreenElement) void document.exitFullscreen();
    else void root.current?.requestFullscreen?.().catch(() => setError('O navegador não permitiu a tela cheia.'));
  }

  async function act(key: string, fn: () => Promise<unknown>) {
    setError(''); setBusy(key);
    try { await fn(); load(); } catch (e) { setError((e as Error).message); }
    setBusy('');
  }
  const monitor = (c: BoardCall, mode: MonitorMode) => act(`${c.id}:${mode}`, () => phone!.monitor(c.id, mode));
  const agentState = (userId: string, status: 'available' | 'paused' | 'offline') => act(userId, () => api.put(`/voice/agents/${userId}/state`, { status }));
  const move = (c: BoardCall, queueId: string) => act(c.id, () => api.post(`/voice/calls/${c.id}/move`, { queueId }));
  function hangup(c: BoardCall) {
    if (confirm(`Encerrar a chamada de ${c.contactName || c.from}?`)) void act(c.id, () => api.post(`/voice/calls/${c.id}/hangup`));
  }

  if (user && !allowed) return <p className="text-sm text-slate-500">Seu usuário não tem acesso ao painel de call center.</p>;

  const monitoring = phone?.me?.monitoring ?? null;
  const agents = [...(board?.agents ?? [])].sort((a, b) => (ORDER[a.status] - ORDER[b.status]) || a.name.localeCompare(b.name));
  const calls = [...(board?.calls ?? [])].sort((a, b) => (a.queuedAt ?? a.startedAt) - (b.queuedAt ?? b.startedAt));
  const holding = calls.filter((c) => c.status === 'queued' && !c.callback);
  const longest = holding.length ? secondsSince(Math.min(...holding.map((c) => c.queuedAt ?? c.startedAt))) : null;
  const online = agents.filter((a) => a.status !== 'offline');

  return (
    <div ref={root} className={cx('space-y-4', full ? 'overflow-auto bg-slate-50 p-6' : 'max-w-7xl')}>
      <PageHeader title="Painel ao vivo" description="Filas, ligações e atendentes agora."
        actions={(
          <div className="flex flex-wrap gap-2">
            <Button variant="secondary" onClick={toggleSound} aria-pressed={sound}>Som dos alertas: {sound ? 'ligado' : 'desligado'}</Button>
            <Button variant="secondary" onClick={toggleFull}>{full ? 'Sair da tela cheia' : 'Tela cheia'}</Button>
            {!full && <Link href="/voice"><Button variant="ghost">Telefone</Button></Link>}
          </div>
        )} />
      <ErrorText>{error}</ErrorText>

      {monitoring && (
        <div className="flex flex-wrap items-center gap-3 rounded-lg bg-sky-50 px-4 py-3 text-sm text-sky-900" role="status">
          <span className="font-medium">
            {monitoring.connected ? MONITORING_TITLE[monitoring.mode] : 'Chamando o seu ramal'}
            {monitoring.agentName ? ` · ${monitoring.agentName}` : ''}{monitoring.contactName ? ` com ${monitoring.contactName}` : ''}
          </span>
          <Button variant="secondary" className="px-3 py-1 text-xs" onClick={() => act('stop', () => phone!.stopMonitor())}>Sair da monitoria</Button>
        </div>
      )}

      {alerts.length > 0 && (
        <ul className="space-y-1" aria-live="polite">
          {alerts.map((a) => (
            <li key={a.key} className={cx('rounded-lg px-4 py-2 text-sm font-medium', a.level === 'critical' ? 'bg-red-50 text-red-800' : 'bg-amber-50 text-amber-800')}>
              {a.level === 'critical' ? '⛔ ' : '⚠ '}{a.text}
            </li>
          ))}
        </ul>
      )}

      {!board && <p className="text-sm text-slate-500">Carregando...</p>}
      {board && (
        <>
          <div className="grid grid-cols-2 gap-3 md:grid-cols-4 xl:grid-cols-7">
            <Tile label="Esperando" value={holding.length} tone={holding.length ? 'text-amber-600' : ''} />
            <Tile label="Maior espera" value={longest === null ? '—' : duration(longest)} />
            <Tile label="Livres" value={online.filter((a) => a.status === 'available').length} tone="text-emerald-700" />
            <Tile label="Em ligação" value={online.filter((a) => a.status === 'oncall').length} />
            <Tile label="Recebidas hoje" value={board.today.received} />
            <Tile label="Abandonadas" value={board.today.abandoned} tone={board.today.abandoned ? 'text-amber-600' : ''} />
            <Tile label="Nível de serviço" value={board.today.serviceLevel == null ? '—' : `${board.today.serviceLevel}%`} />
          </div>

          <div className="grid gap-3 md:grid-cols-2 xl:grid-cols-3">
            {board.queues.map((q) => {
              const own = queueAlerts(q);
              const worst = own.some((a) => a.level === 'critical') ? 'critical' : own.length ? 'warning' : 'ok';
              const waiting = q.waiting - q.callbacks;
              return (
                <Card key={q.queueId} className={cx('p-4', worst === 'critical' && 'ring-2 ring-red-500', worst === 'warning' && 'ring-2 ring-amber-400')}>
                  <div className="flex items-baseline justify-between gap-2">
                    <h2 className="truncate font-semibold">{q.name}</h2>
                    {q.callbacks > 0 && <span className="text-xs text-slate-500">{q.callbacks} retorno{q.callbacks > 1 ? 's' : ''}</span>}
                  </div>
                  <div className="mt-2 flex items-end gap-6">
                    <div><div className={cx('text-5xl font-semibold tabular-nums', waiting > 0 && 'text-amber-600')}>{waiting}</div><div className="text-xs text-slate-500">esperando</div></div>
                    <div><div className="text-2xl font-semibold tabular-nums">{waiting ? duration(secondsSince(q.oldestQueuedAt)) : '—'}</div><div className="text-xs text-slate-500">maior espera</div></div>
                  </div>
                  <dl className="mt-3 grid grid-cols-4 gap-2 border-t border-slate-100 pt-3 text-center">
                    {([['Livres', q.agentsAvailable], ['Ocupados', q.agentsBusy], ['Pausa', q.agentsPaused], ['No telefone', q.agentsOnline]] as const).map(([label, n]) => (
                      <div key={label}><dd className="text-lg font-semibold tabular-nums">{n}</dd><dt className="text-[11px] text-slate-500">{label}</dt></div>
                    ))}
                  </dl>
                  <div className="mt-2 text-xs text-slate-500">
                    Hoje: {q.today.answered} atendida{q.today.answered === 1 ? '' : 's'}, {q.today.abandoned} abandonada{q.today.abandoned === 1 ? '' : 's'}
                    {q.today.serviceLevel !== null && <> · serviço <b className={q.today.serviceLevel < q.slaTarget ? 'text-red-600' : 'text-emerald-700'}>{q.today.serviceLevel}%</b> (meta {q.slaTarget}% em {q.slaSeconds} s)</>}
                  </div>
                </Card>
              );
            })}
          </div>

          <Card className="overflow-x-auto p-4">
            <h2 className="mb-2 font-semibold">Ligações agora ({calls.length})</h2>
            {calls.length === 0 && <p className="text-sm text-slate-500">Nenhuma ligação em curso.</p>}
            {calls.length > 0 && (
              <table className="w-full text-sm">
                <thead className="text-left text-xs text-slate-500"><tr><th className="pb-2">Cliente</th><th>Situação</th><th>Fila</th><th>Atendente</th><th>Tempo</th><th /></tr></thead>
                <tbody className="divide-y divide-slate-100">
                  {calls.map((c) => {
                    const mine = monitoring?.callId === c.id;
                    return (
                      <tr key={c.id}>
                        <td className="py-2"><div className="font-medium">{c.contactName || c.from}</div><div className="text-xs text-slate-500">{c.direction === 'out' ? '↗ ' : ''}{c.from}</div></td>
                        <td>
                          <Badge color={c.status === 'answered' ? 'red' : c.status === 'queued' ? 'yellow' : 'blue'}>{c.callback && c.status === 'queued' ? 'Retorno na fila' : CALL_LABEL[c.status] ?? c.status}</Badge>
                          {c.held && <span className="ml-1 text-xs text-slate-500">em espera</span>}
                          {c.monitors.length > 0 && <div className="text-xs text-sky-800">{c.monitors.map((m) => `${m.name} (${MONITOR_LABEL[m.mode].toLowerCase()})`).join(', ')}</div>}
                        </td>
                        <td className="text-slate-600">{c.departmentName || '—'}</td>
                        <td className="text-slate-600">{c.agentName || '—'}</td>
                        <td className="tabular-nums text-slate-600">{duration(secondsSince(c.answeredAt ?? c.queuedAt ?? c.startedAt))}</td>
                        <td>
                          <div className="flex flex-wrap items-center justify-end gap-1">
                            {canMonitor && phone && c.status === 'answered' && c.agentId !== user?.id && (Object.keys(MONITOR_LABEL) as MonitorMode[]).map((mode) => (
                              <Button key={mode} variant={mine && monitoring.mode === mode ? 'primary' : 'ghost'} className="px-2 py-1 text-xs"
                                disabled={!!busy || (mine && monitoring.mode === mode)} onClick={() => monitor(c, mode)}
                                title={mode === 'listen' ? 'Só ouvir: ninguém ouve você' : mode === 'whisper' ? 'Falar só com o atendente (o cliente não ouve)' : 'Entrar na conversa: cliente e atendente ouvem você'}>
                                {MONITOR_LABEL[mode]}
                              </Button>
                            ))}
                            {canMonitor && c.status === 'queued' && !c.callback && board.queues.length > 1 && (
                              <div className="w-40">
                                <Select aria-label="Mover para outra fila" className="text-xs" value="" disabled={!!busy} onChange={(e) => e.target.value && move(c, e.target.value)}>
                                  <option value="">Mover para…</option>
                                  {board.queues.filter((q) => q.queueId !== c.queueId).map((q) => <option key={q.queueId} value={q.queueId}>{q.name}</option>)}
                                </Select>
                              </div>
                            )}
                            {sup && <Button variant="ghost" className="px-2 py-1 text-xs" disabled={!!busy} onClick={() => hangup(c)}>Encerrar</Button>}
                          </div>
                        </td>
                      </tr>
                    );
                  })}
                </tbody>
              </table>
            )}
          </Card>

          <Card className="overflow-x-auto p-4">
            <h2 className="mb-2 font-semibold">Atendentes ({online.length} no telefone)</h2>
            {agents.length === 0 && <p className="text-sm text-slate-500">Ninguém entrou no telefone ainda.</p>}
            {agents.length > 0 && (
              <table className="w-full text-sm">
                <thead className="text-left text-xs text-slate-500"><tr><th className="pb-2">Atendente</th><th>Situação</th><th>Há</th><th>Motivo</th><th>Atendidas hoje</th><th /></tr></thead>
                <tbody className="divide-y divide-slate-100">
                  {agents.map((a) => (
                    <tr key={a.userId}>
                      <td className="py-2 font-medium">{a.name}</td>
                      <td><Badge color={STATUS_COLOR[a.status]}>{VOICE_STATUS_LABEL[a.status]}</Badge></td>
                      <td className="tabular-nums text-slate-600">{a.since ? duration(secondsSince(a.since)) : '—'}</td>
                      <td className="text-slate-600">{a.reason || '—'}</td>
                      <td className="tabular-nums">{a.answeredToday}</td>
                      <td className="text-right">
                        {sup && a.status !== 'offline' && !['ringing', 'oncall'].includes(a.status) && (
                          <div className="flex justify-end gap-1">
                            {a.status === 'available' && <Button variant="ghost" className="px-2 py-1 text-xs" disabled={!!busy} onClick={() => agentState(a.userId, 'paused')}>Pausar</Button>}
                            {a.status === 'paused' && <Button variant="ghost" className="px-2 py-1 text-xs" disabled={!!busy} onClick={() => agentState(a.userId, 'available')}>Liberar</Button>}
                            <Button variant="ghost" className="px-2 py-1 text-xs" disabled={!!busy} onClick={() => agentState(a.userId, 'offline')}>Tirar do telefone</Button>
                          </div>
                        )}
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            )}
          </Card>
        </>
      )}
    </div>
  );
}
