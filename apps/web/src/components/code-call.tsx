'use client';

import { useCallback, useEffect, useState } from 'react';
import { Button, ErrorText, Field, Modal, Select } from '@/components/ui';
import { api, getAccessToken, refreshSession } from '@/lib/api';
import { useAuth } from '@/lib/auth';
import { dateTime, duration } from '@/lib/format';
import { usePhone } from '@/lib/phone';
import { useSocketEvent } from '@/lib/socket';

interface CodeStatus {
  lines: { channelId: string; name: string; armed: { until: number; byName: string; mine: boolean } | null }[];
  captures: { id: string; line: string; from: string; at: number; status: 'ringing' | 'talking' | 'recording' | 'saving' | 'ready' | 'failed'; durationSeconds: number; mine: boolean; expiresAt: number }[];
}

const OPEN_EVENT = 'omnidesk:codigo';
export const openCodeCall = () => window.dispatchEvent(new Event(OPEN_EVENT));

export const useCanReceiveCode = () => !!useAuth().user?.permissions?.includes('voice.code');

const STATUS_TEXT: Record<CodeStatus['captures'][number]['status'], string> = {
  ringing: 'Tocando no seu ramal...', talking: 'Em ligação: anote o código', recording: 'Gravando o código...', saving: 'Salvando o áudio...',
  ready: 'Pronto para ouvir', failed: 'Não deu para gravar (quem ligou desistiu)',
};

async function fetchAudio(path: string): Promise<string> {
  const get = () => fetch(`/api${path}`, { headers: { Authorization: `Bearer ${getAccessToken()}` }, credentials: 'same-origin' });
  let res = await get();
  if (res.status === 401 && (await refreshSession())) res = await get();
  if (!res.ok) throw new Error('Não consegui abrir o áudio.');
  return URL.createObjectURL(await res.blob());
}

/**
 * "Receber código por ligação": por alguns minutos a próxima ligação da linha não passa pela URA nem pela IA;
 * vem direto para o administrador (ou é gravada). Fica montado uma vez só no layout; abre com openCodeCall().
 */
export function CodeCallCenter() {
  const allowed = useCanReceiveCode();
  const phone = usePhone();
  const [open, setOpen] = useState(false);
  const [state, setState] = useState<CodeStatus | null>(null);
  const [line, setLine] = useState('');
  const [minutes, setMinutes] = useState('5');
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);
  const [player, setPlayer] = useState<{ id: string; url: string } | null>(null);
  const [, tick] = useState(0);

  const load = useCallback(() => { if (allowed) api.get<CodeStatus>('/voice/code-call').then(setState).catch(() => undefined); }, [allowed]);
  useEffect(load, [load]);
  useEffect(() => {
    const show = () => { setOpen(true); setError(''); load(); };
    window.addEventListener(OPEN_EVENT, show);
    return () => window.removeEventListener(OPEN_EVENT, show);
  }, [load]);
  // Chegou a ligação: a janela abre sozinha para quem pediu.
  useSocketEvent('voice_code', useCallback(() => { setOpen(true); load(); }, [load]));
  useSocketEvent('connect', load);

  const armed = state?.lines.filter((l) => l.armed) ?? [];
  const running = state?.captures.some((c) => c.status === 'ringing' || c.status === 'talking' || c.status === 'recording' || c.status === 'saving') ?? false;
  const waiting = armed.length > 0 || running;
  useEffect(() => {
    if (!waiting) return;
    const t = setInterval(() => tick((n) => n + 1), 1000);
    const h = setInterval(load, 3000);
    return () => { clearInterval(t); clearInterval(h); };
  }, [waiting, load]);
  useEffect(() => () => { if (player) URL.revokeObjectURL(player.url); }, [player]);

  async function run(action: () => Promise<CodeStatus>) {
    setBusy(true); setError('');
    try { setState(await action()); } catch (e) { setError((e as Error).message); }
    setBusy(false);
  }
  const arm = () => run(() => api.post<CodeStatus>('/voice/code-call', { channelId: line || state!.lines[0]!.channelId, minutes: Number(minutes) }));
  const cancel = (channelId: string) => run(() => api.del<CodeStatus>(`/voice/code-call/${channelId}`));
  async function listen(id: string) {
    setError('');
    try { setPlayer({ id, url: await fetchAudio(`/voice/code-call/${id}/audio`) }); } catch (e) { setError((e as Error).message); }
  }
  const remove = (id: string) => { if (player?.id === id) setPlayer(null); void run(() => api.del<CodeStatus>(`/voice/code-call/${id}/audio`)); };

  if (!allowed) return null;
  const left = (until: number) => duration(Math.max(0, Math.round((until - Date.now()) / 1000)));
  const chosen = state?.lines.find((l) => l.channelId === (line || state.lines[0]?.channelId));

  return (
    <>
      {waiting && !open && (
        <button type="button" onClick={() => setOpen(true)}
          className="fixed left-1/2 top-2 z-40 -translate-x-1/2 animate-pop-in rounded-full bg-sky-600 px-4 py-1.5 text-sm font-medium text-on-brand shadow-lg">
          {armed.length ? `Esperando o código (${left(armed[0]!.armed!.until)})` : 'Ligação com código em andamento'}
        </button>
      )}
      <Modal open={open} title="Receber código por ligação" onClose={() => { setOpen(false); setPlayer(null); }}>
        <p className="text-sm text-slate-600">
          Use para verificação do WhatsApp, banco e semelhantes. A <b>próxima ligação</b> da linha não passa pela URA, pela IA
          nem pela fila: toca no seu ramal e, se você não atender, é gravada. Depois o atendimento volta ao normal sozinho.
        </p>
        <ErrorText>{error}</ErrorText>
        {!state && <p className="text-sm text-slate-500">Carregando...</p>}
        {state && state.lines.length === 0 && <p className="text-sm text-slate-500">Nenhuma linha de telefone com operadora cadastrada.</p>}
        {state && state.lines.length > 0 && !chosen?.armed && (
          <div className="flex flex-wrap items-end gap-3">
            {state.lines.length > 1 && (
              <Field label="Linha que vai receber">
                <Select value={line || state.lines[0]!.channelId} onChange={(e) => setLine(e.target.value)}>
                  {state.lines.map((l) => <option key={l.channelId} value={l.channelId}>{l.name}</option>)}
                </Select>
              </Field>
            )}
            <Field label="Esperar por">
              <Select value={minutes} onChange={(e) => setMinutes(e.target.value)}>
                {['2', '5', '10', '15'].map((m) => <option key={m} value={m}>{m} minutos</option>)}
              </Select>
            </Field>
            <Button onClick={arm} disabled={busy}>Ativar agora</Button>
          </div>
        )}
        {armed.map((l) => (
          <div key={l.channelId} className="flex flex-wrap items-center justify-between gap-2 rounded-lg bg-sky-50 px-3 py-2 text-sm text-sky-900" role="status">
            <span>
              <b>{l.name}</b>: esperando a ligação por mais {left(l.armed!.until)}{l.armed!.mine ? '' : ` (pedido por ${l.armed!.byName})`}.
              Peça o código agora, escolhendo <b>receber por ligação</b>.
            </span>
            <Button variant="secondary" className="px-3 py-1 text-xs" disabled={busy} onClick={() => cancel(l.channelId)}>Cancelar</Button>
          </div>
        ))}
        {state && state.captures.length > 0 && (
          <ul className="divide-y divide-slate-100 rounded-lg border border-slate-200">
            {state.captures.map((c) => (
              <li key={c.id} className="space-y-2 px-3 py-2 text-sm">
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <div>
                    <div className="font-medium">{c.from} <span className="font-normal text-slate-500">· {c.line}</span></div>
                    <div className="text-xs text-slate-500">{dateTime(new Date(c.at).toISOString())} · {STATUS_TEXT[c.status]}{c.status === 'ready' && c.durationSeconds ? ` · ${duration(c.durationSeconds)}` : ''}</div>
                  </div>
                  <div className="flex gap-1">
                    {c.status === 'talking' && c.mine && phone && <Button variant="danger" className="px-3 py-1 text-xs" onClick={phone.hangupInternal}>Desligar</Button>}
                    {c.status === 'ready' && <Button className="px-3 py-1 text-xs" onClick={() => listen(c.id)}>Ouvir</Button>}
                    {(c.status === 'ready' || c.status === 'failed') && <Button variant="ghost" className="px-3 py-1 text-xs" disabled={busy} onClick={() => remove(c.id)}>Apagar</Button>}
                  </div>
                </div>
                {player?.id === c.id && <audio controls autoPlay src={player.url} className="w-full" />}
              </li>
            ))}
          </ul>
        )}
        <p className="text-xs text-slate-500">O áudio fica disponível por 1 hora e depois é apagado. Cada uso fica registrado na auditoria.</p>
      </Modal>
    </>
  );
}
