'use client';

import { useCallback, useEffect, useRef, useState } from 'react';
import { Button, cx, ErrorText } from '@/components/ui';
import { IconMic, IconMicOff, IconPhone, IconPhoneOff } from '@/components/icons';
import { api } from '@/lib/api';
import { useAuth } from '@/lib/auth';
import { duration } from '@/lib/format';
import { requestOpenConversation } from '@/lib/phone';
import { useReconnected, useSocketEvent } from '@/lib/socket';
import { playSound } from '@/lib/sounds';

interface WaCall {
  id: string; conversationId: string; protocol: string; status: 'ringing' | 'answered' | 'completed' | 'missed' | 'rejected' | 'failed';
  contactName: string; phone: string; offerSdp: string | null; startedAt: string; ringSeconds: number; agentUserId: string | null; talkSeconds: number | null;
}

/** Espera o navegador terminar de coletar os candidatos ICE (a Meta não usa trickle ICE): sem isso a chamada fica muda. */
function iceComplete(pc: RTCPeerConnection, ms = 4000) {
  return new Promise<void>((resolve) => {
    if (pc.iceGatheringState === 'complete') return resolve();
    const done = () => { pc.removeEventListener('icegatheringstatechange', check); clearTimeout(t); resolve(); };
    const check = () => { if (pc.iceGatheringState === 'complete') done(); };
    const t = setTimeout(done, ms);
    pc.addEventListener('icegatheringstatechange', check);
  });
}

/** Ligações do WhatsApp: toca para o atendente, atende pelo navegador (WebRTC direto com a Meta) e mostra a chamada em curso. */
export function WaCallDock() {
  const { user } = useAuth();
  const [ringing, setRinging] = useState<WaCall[]>([]);
  const [active, setActive] = useState<WaCall | null>(null);
  const [error, setError] = useState('');
  const [busy, setBusy] = useState('');
  const [muted, setMuted] = useState(false);
  const [, tick] = useState(0);
  const pc = useRef<RTCPeerConnection | null>(null);
  const mic = useRef<MediaStream | null>(null);
  const audio = useRef<HTMLAudioElement | null>(null);
  const answeredAt = useRef(0);
  const activeId = useRef<string | null>(null);
  activeId.current = active?.id ?? null;

  const cleanup = useCallback(() => {
    pc.current?.close(); pc.current = null;
    mic.current?.getTracks().forEach((t) => t.stop()); mic.current = null;
    if (audio.current) audio.current.srcObject = null;
    setMuted(false);
  }, []);
  useEffect(() => cleanup, [cleanup]);

  const loadRinging = useCallback(() => { api.get<WaCall[]>('/whatsapp-calls/active').then(setRinging).catch(() => {}); }, []);
  useEffect(loadRinging, [loadRinging]);
  useReconnected(loadRinging);

  useSocketEvent<WaCall>('wa_call', useCallback((c) => {
    if (c.status === 'ringing') {
      setRinging((list) => (list.some((x) => x.id === c.id) ? list : [...list, c]));
      return;
    }
    // Atendida por outro, perdida, recusada ou encerrada: some o toque.
    setRinging((list) => list.filter((x) => x.id !== c.id));
    if (activeId.current === c.id && c.status !== 'answered') { cleanup(); setActive(null); }
  }, [cleanup]));

  // Toque: bipe repetido enquanto houver ligação tocando; contagem do tempo da chamada.
  useEffect(() => {
    if (!ringing.length && !active) return;
    if (ringing.length) playSound('queue');
    const t = setInterval(() => { tick((n) => n + 1); if (ringing.length) playSound('queue'); }, ringing.length ? 2500 : 1000);
    return () => clearInterval(t);
  }, [ringing.length, active]);
  useEffect(() => { // some sozinho depois do tempo de toque (o servidor já recusou)
    if (!ringing.length) return;
    const t = setInterval(() => setRinging((l) => l.filter((c) => Date.now() - +new Date(c.startedAt) < (c.ringSeconds + 5) * 1000)), 1000);
    return () => clearInterval(t);
  }, [ringing.length]);

  async function answer(call: WaCall) {
    if (!call.offerSdp || active) return;
    setError(''); setBusy(call.id);
    try {
      mic.current = await navigator.mediaDevices.getUserMedia({ audio: { echoCancellation: true, noiseSuppression: true, autoGainControl: true, channelCount: 1 } });
      const iceServers = await api.get<RTCIceServer[]>('/whatsapp-calls/ice-servers').catch(() => []);
      const conn = new RTCPeerConnection({ iceServers });
      pc.current = conn;
      conn.ontrack = (e) => { if (audio.current) { audio.current.srcObject = e.streams[0] ?? new MediaStream([e.track]); void audio.current.play().catch(() => {}); } };
      conn.onconnectionstatechange = () => { if (conn.connectionState === 'failed') setError('A conexão de áudio falhou. Verifique a rede ou o servidor TURN.'); };
      await conn.setRemoteDescription({ type: 'offer', sdp: call.offerSdp });
      for (const track of mic.current.getAudioTracks()) conn.addTrack(track, mic.current);
      await conn.setLocalDescription(await conn.createAnswer());
      await iceComplete(conn);
      await api.post(`/whatsapp-calls/${call.id}/accept`, { sdp: conn.localDescription?.sdp });
      answeredAt.current = Date.now();
      setRinging((l) => l.filter((x) => x.id !== call.id));
      setActive({ ...call, status: 'answered', offerSdp: null, agentUserId: user?.id ?? null });
      requestOpenConversation(call.conversationId);
    } catch (e) {
      cleanup();
      const err = e as Error & { name?: string };
      setError(err.name === 'NotAllowedError' ? 'Permita o uso do microfone para atender.' : err.message || 'Não foi possível atender.');
      setRinging((l) => l.filter((x) => x.id !== call.id));
    } finally { setBusy(''); }
  }

  async function reject(call: WaCall) {
    setBusy(call.id);
    try { await api.post(`/whatsapp-calls/${call.id}/reject`, {}); } catch { /* já encerrada */ }
    setRinging((l) => l.filter((x) => x.id !== call.id)); setBusy('');
  }

  async function hangup() {
    if (!active) return;
    const id = active.id;
    cleanup(); setActive(null);
    try { await api.post(`/whatsapp-calls/${id}/terminate`, {}); } catch { /* o cliente já desligou */ }
  }

  function toggleMute() {
    const next = !muted;
    mic.current?.getAudioTracks().forEach((t) => { t.enabled = !next; });
    setMuted(next);
  }

  if (!user || (!ringing.length && !active && !error)) return <audio ref={audio} autoPlay className="hidden" />;
  return (
    <div className="fixed left-1/2 top-3 z-50 flex w-[22rem] max-w-[calc(100vw-1.5rem)] -translate-x-1/2 flex-col gap-2" data-testid="wa-call-dock">
      <audio ref={audio} autoPlay className="hidden" />
      {ringing.map((c) => {
        const left = Math.max(0, c.ringSeconds - Math.floor((Date.now() - +new Date(c.startedAt)) / 1000));
        return (
          <div key={c.id} className="rounded-xl border border-emerald-300 bg-white p-3 shadow-lg" role="alertdialog" aria-label="Ligação do WhatsApp">
            <div className="flex items-center gap-3">
              <span className="grid h-10 w-10 shrink-0 animate-pulse place-items-center rounded-full bg-emerald-500 text-white"><IconPhone className="h-5 w-5" /></span>
              <div className="min-w-0 flex-1">
                <div className="truncate text-sm font-semibold">{c.contactName}</div>
                <div className="text-xs text-slate-500">Ligação do WhatsApp · {c.phone} · {left}s</div>
              </div>
            </div>
            <div className="mt-2 flex gap-2">
              <Button className="flex-1" onClick={() => void answer(c)} disabled={!!busy || !!active}>{busy === c.id ? 'Conectando...' : 'Atender'}</Button>
              <Button variant="secondary" onClick={() => void reject(c)} disabled={!!busy}>Recusar</Button>
            </div>
          </div>
        );
      })}
      {active && (
        <div className="rounded-xl border border-emerald-400 bg-emerald-600 p-3 text-white shadow-lg">
          <div className="flex items-center justify-between gap-2">
            <div className="min-w-0">
              <div className="truncate text-sm font-semibold">{active.contactName}</div>
              <div className="text-xs opacity-90">WhatsApp · {duration(Math.floor((Date.now() - answeredAt.current) / 1000))}</div>
            </div>
            <div className="flex gap-2">
              <button onClick={toggleMute} aria-label={muted ? 'Ativar microfone' : 'Silenciar microfone'} className={cx('grid h-9 w-9 place-items-center rounded-full', muted ? 'bg-white text-red-600' : 'bg-white/20')}>
                {muted ? <IconMicOff className="h-4 w-4" /> : <IconMic className="h-4 w-4" />}
              </button>
              <button onClick={() => void hangup()} aria-label="Encerrar ligação" className="grid h-9 w-9 place-items-center rounded-full bg-red-600"><IconPhoneOff className="h-4 w-4" /></button>
            </div>
          </div>
        </div>
      )}
      {error && <div className="rounded-lg bg-white p-2 shadow"><ErrorText>{error}</ErrorText><button className="text-xs text-slate-500 underline" onClick={() => setError('')}>fechar</button></div>}
    </div>
  );
}
