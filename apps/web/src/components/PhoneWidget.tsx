'use client';

import { keyTonesEnabled, playDtmf, setKeyTonesEnabled } from '@/lib/sounds';
import Link from 'next/link';
import { useCallback, useEffect, useRef, useState, type PointerEvent as ReactPointerEvent, type ReactNode } from 'react';
import { Button, cx, ErrorText, Field, Input, Modal, Select } from '@/components/ui';
import {
  IconGear, IconGrip, IconLock, IconKeypad, IconMic, IconMicOff, IconMinimize, IconPause, IconPhone, IconPhoneOff, IconSignal, IconTransfer, IconVolume,
} from '@/components/icons';
import { api } from '@/lib/api';
import { useAuth } from '@/lib/auth';
import { DeskPhoneSettings } from './desk-phone';
import { duration } from '@/lib/format';
import { micConstraints, requestOpenConversation, usePhone, type CallQuality } from '@/lib/phone';
import { openCodeCall, useCanReceiveCode } from '@/components/code-call';
import { VOICE_STATUS_LABEL, type UserRow, type VoiceQueueRow } from '@/lib/types';

const DOT: Record<string, string> = {
  offline: 'bg-slate-400', available: 'bg-emerald-500', paused: 'bg-amber-500', ringing: 'bg-sky-500 animate-pulse', oncall: 'bg-red-500', wrapup: 'bg-violet-500',
};
const PAUSES = ['Intervalo', 'Almoço', 'Reunião', 'Treinamento', 'Problema técnico'];
const QUALITY: Record<CallQuality['level'], { color: string; label: string }> = {
  boa: { color: 'text-emerald-600', label: 'Boa' }, regular: { color: 'text-amber-600', label: 'Regular' }, ruim: { color: 'text-red-600', label: 'Ruim' },
};
const KEYS = ['1', '2', '3', '4', '5', '6', '7', '8', '9', '*', '0', '#'];
const DOCK_KEY = 'omnidesk:telefone';
/** Pede para abrir o telefone flutuante (atalho da barra lateral). */
export const PHONE_OPEN_EVENT = 'omnidesk:abrir-telefone';

function useTicker(on: boolean) {
  const [, set] = useState(0);
  useEffect(() => {
    if (!on) return;
    const t = setInterval(() => set((n) => n + 1), 1000);
    return () => clearInterval(t);
  }, [on]);
}

/** Posição (distância da direita e de baixo) e se está aberto: lembrados neste navegador. */
function useDock() {
  const [dock, setDock] = useState({ open: true, right: 20, bottom: 20 });
  useEffect(() => {
    try { setDock((d) => ({ ...d, ...JSON.parse(localStorage.getItem(DOCK_KEY) ?? '{}') })); } catch { /* padrão */ }
  }, []);
  const save = useCallback((p: Partial<{ open: boolean; right: number; bottom: number }>) => {
    setDock((d) => {
      const n = { ...d, ...p };
      try { localStorage.setItem(DOCK_KEY, JSON.stringify(n)); } catch { /* sem armazenamento */ }
      return n;
    });
  }, []);
  return [dock, save] as const;
}

/**
 * Telefone flutuante: fica no canto da tela (fora da barra lateral), pode ser arrastado e minimizado.
 * Minimizado vira uma pílula com o status e o tempo da ligação; abre sozinho quando chega uma chamada.
 */
export function PhoneDock() {
  const phone = usePhone();
  const { user } = useAuth();
  const [dock, saveDock] = useDock();
  const [tab, setTab] = useState<'phone' | 'keys' | 'audio'>('phone');
  const [pauseOpen, setPauseOpen] = useState(false);
  const [transferOpen, setTransferOpen] = useState(false);
  const [number, setNumber] = useState('');
  const [dialing, setDialing] = useState(false);
  const [dtmf, setDtmf] = useState('');
  const box = useRef<HTMLDivElement>(null);
  const canCode = useCanReceiveCode();
  const me = phone?.me;
  const call = me?.call ?? null;
  const internal = phone?.internal ?? null;
  const inCall = !!call || !!internal;
  useTicker(inCall);

  // Chamada chegando ou começando: abre o telefone.
  const ringing = !!phone?.incoming;
  const callId = call?.id;
  useEffect(() => { if (ringing || callId) saveDock({ open: true }); }, [ringing, callId, saveDock]);
  useEffect(() => { if (!inCall) setDtmf(''); }, [inCall]);
  useEffect(() => {
    const open = () => saveDock({ open: true });
    window.addEventListener(PHONE_OPEN_EVENT, open);
    return () => window.removeEventListener(PHONE_OPEN_EVENT, open);
  }, [saveDock]);

  // Arrastar pela alça (mouse, caneta ou toque). Fica sempre dentro da janela.
  const drag = useCallback((e: ReactPointerEvent) => {
    const el = box.current;
    if (!el) return;
    e.preventDefault();
    const start = { x: e.clientX, y: e.clientY, right: dock.right, bottom: dock.bottom };
    const r = el.getBoundingClientRect();
    const move = (ev: PointerEvent) => {
      const right = Math.min(Math.max(start.right - (ev.clientX - start.x), 8), window.innerWidth - r.width - 8);
      const bottom = Math.min(Math.max(start.bottom - (ev.clientY - start.y), 8), window.innerHeight - r.height - 8);
      el.style.right = `${right}px`;
      el.style.bottom = `${bottom}px`;
    };
    const up = () => {
      window.removeEventListener('pointermove', move);
      window.removeEventListener('pointerup', up);
      saveDock({ right: parseFloat(el.style.right) || start.right, bottom: parseFloat(el.style.bottom) || start.bottom });
    };
    window.addEventListener('pointermove', move);
    window.addEventListener('pointerup', up);
  }, [dock.right, dock.bottom, saveDock]);

  // Janela diminuiu: traz o telefone de volta para dentro.
  useEffect(() => {
    const fit = () => {
      const el = box.current;
      if (!el) return;
      const r = el.getBoundingClientRect();
      if (r.right > window.innerWidth || r.bottom > window.innerHeight || r.left < 0 || r.top < 0) saveDock({ right: 20, bottom: 20 });
    };
    window.addEventListener('resize', fit);
    return () => window.removeEventListener('resize', fit);
  }, [saveDock]);

  if (!phone || !me?.enabled) return null;
  const { status } = me;
  const live = status !== 'offline';
  // Página recarregada ou aberta em outra aba: a central ainda o dá como disponível, mas aqui não há ramal no ar.
  const desk = me.device === 'desk';
  const detached = live && phone.reg === 'off' && !desk;
  const own = phone.extensions.find((x) => x.userId === user?.id)?.number;
  const colleagues = phone.extensions.filter((x) => x.userId !== user?.id);
  const since = call?.answeredAt ?? phone.liveSince;
  const timer = since ? duration(Math.round((Date.now() - since) / 1000)) : '';
  const peerName = call?.contactName || call?.from || internal?.name || '';
  const talking = !ringing && ((call && status === 'oncall' && (call.direction !== 'out' || call.status === 'answered')) || (internal && internal.state !== 'ringing'));

  async function dial(n: string) {
    if (!n.trim()) return;
    setDialing(true);
    const ok = await phone!.dial({ number: n });
    setDialing(false);
    if (ok) setNumber('');
  }
  function key(k: string) {
    playDtmf(k);
    if (inCall) { phone!.sendDtmf(k); setDtmf((d) => (d + k).slice(-24)); } else setNumber((n) => (n + k).slice(0, 20));
  }
  const hangupAny = () => (internal ? phone.hangupInternal() : void phone.hangup());

  // ---------------- Minimizado ----------------
  if (!dock.open) {
    return (
      <div ref={box} style={{ right: dock.right, bottom: dock.bottom }} data-phone-dock="min"
        className={cx('fixed z-40 flex animate-pop-in items-center gap-1 rounded-full border border-slate-200 bg-white py-1 pl-1 pr-1.5 shadow-lg shadow-slate-900/10', ringing && 'ring-2 ring-sky-400')}>
        <button type="button" onPointerDown={drag} className="cursor-grab touch-none rounded-full p-1 text-slate-400 hover:text-slate-600 active:cursor-grabbing" title="Arrastar" aria-label="Arrastar o telefone">
          <IconGrip size={14} />
        </button>
        <button type="button" onClick={() => saveDock({ open: true })} className="flex items-center gap-2 rounded-full px-2 py-1 text-sm hover:bg-slate-100" title="Abrir o telefone">
          <span className={cx('h-2.5 w-2.5 rounded-full', DOT[status])} />
          <IconPhone size={15} />
          <span className="max-w-40 truncate font-medium">{me.monitoring ? 'Monitorando' : ringing ? `Chamando: ${peerName || 'chamada'}` : inCall ? peerName : VOICE_STATUS_LABEL[status]}</span>
          {inCall && timer && <span className="tabular-nums text-slate-500">{timer}</span>}
        </button>
        {ringing && <Button className="rounded-full px-3 py-1 text-xs" onClick={phone.answer}>Atender</Button>}
        {inCall && !ringing && (
          <button type="button" onClick={hangupAny} className="rounded-full bg-red-600 p-1.5 text-on-brand hover:bg-red-500" title="Desligar" aria-label="Desligar"><IconPhoneOff size={14} /></button>
        )}
      </div>
    );
  }

  // ---------------- Aberto ----------------
  return (
    <div ref={box} style={{ right: dock.right, bottom: dock.bottom }} data-phone-dock="open"
      className="fixed z-40 w-80 animate-pop-in overflow-hidden rounded-2xl border border-slate-200 bg-white shadow-2xl shadow-slate-900/15">
      <div className="rgb-line h-0.5" />
      <div className="flex items-center gap-2 border-b border-slate-100 px-2 py-1.5">
        <button type="button" onPointerDown={drag} className="cursor-grab touch-none rounded p-1 text-slate-400 hover:text-slate-600 active:cursor-grabbing" title="Arrastar" aria-label="Arrastar o telefone">
          <IconGrip size={14} />
        </button>
        <span className={cx('h-2.5 w-2.5 shrink-0 rounded-full', DOT[status])} />
        <div className="min-w-0 flex-1 leading-tight">
          <div className="truncate text-sm font-semibold">{VOICE_STATUS_LABEL[status]}{status === 'paused' && me.reason ? ` · ${me.reason}` : ''}</div>
          <div className="text-[11px] text-slate-500">
            {own ? <>Ramal <b>{own}</b></> : 'Telefone'}
            {desk && <span> · no telefone de mesa</span>}
            {detached && <span className="text-red-700"> · não conectado nesta aba</span>}
            {live && phone.reg === 'connecting' && <span className="text-amber-700"> · conectando...</span>}
            {!me.connected && live && <span className="text-red-700"> · servidor de voz fora do ar</span>}
          </div>
        </div>
        {phone.quality && <QualityBadge q={phone.quality} />}
        <button type="button" onClick={() => saveDock({ open: false })} className="rounded p-1 text-slate-500 hover:bg-slate-100" title="Minimizar" aria-label="Minimizar o telefone">
          <IconMinimize size={16} />
        </button>
      </div>

      <div className="max-h-[70vh] space-y-3 overflow-y-auto p-3">
        {me.monitoring && (
          <div className="flex items-center justify-between gap-2 rounded-xl bg-sky-50 px-3 py-2 text-xs text-sky-900">
            <span className="min-w-0 truncate font-medium">Monitorando{me.monitoring.agentName ? `: ${me.monitoring.agentName}` : ''}</span>
            <Button variant="secondary" className="shrink-0 px-2 py-1 text-xs" onClick={() => void phone.stopMonitor()}>Sair</Button>
          </div>
        )}
        {ringing && (
          <div className="animate-fade-up space-y-2 rounded-xl bg-sky-50 p-3 text-center">
            <div className="mx-auto flex h-10 w-10 animate-pulse items-center justify-center rounded-full bg-sky-500 text-on-brand"><IconPhone size={18} /></div>
            <div className="text-sm font-semibold text-sky-900">{peerName || 'Chamada'}</div>
            {call && <div className="text-xs text-sky-800">{call.from}{call.departmentName ? ` · ${call.departmentName}` : ''}</div>}
            {internal && <div className="text-xs text-sky-800">Ramal {internal.number} (ligação interna)</div>}
            <div className="flex gap-2">
              <Button className="flex-1" onClick={phone.answer}><IconPhone size={15} /> Atender</Button>
              <Button variant="secondary" onClick={phone.reject}>Recusar</Button>
            </div>
          </div>
        )}

        {desk && call && status === 'ringing' && (
          <div className="rounded-xl bg-sky-50 p-3 text-center">
            <div className="text-sm font-semibold text-sky-900">{peerName || 'Chamada'}</div>
            <div className="text-xs text-sky-800">{call.from}{call.departmentName ? ` · ${call.departmentName}` : ''}</div>
            <div className="mt-1 text-xs font-medium text-sky-900">Tocando no seu telefone de mesa</div>
          </div>
        )}

        {call && status === 'oncall' && call.direction === 'out' && call.status !== 'answered' && (
          <div className="space-y-2 rounded-xl bg-sky-50 p-3">
            <div className="text-sm font-semibold text-sky-900">Ligando para {peerName}</div>
            <div className="text-xs text-sky-800">{call.from} · {call.status === 'dialing' ? 'chamando o cliente...' : 'conectando o seu telefone...'}</div>
            {call.shown && <div className="text-xs text-sky-800">O cliente vê o número {call.shown}</div>}
            <Button variant="danger" className="w-full py-1.5 text-xs" onClick={phone.hangup}>Cancelar</Button>
          </div>
        )}

        {talking && (
          <div className="space-y-3 rounded-xl bg-slate-50 p-3">
            <div className="flex items-start justify-between gap-2">
              <div className="min-w-0">
                <div className="truncate text-sm font-semibold">{call?.direction === 'out' ? '↗ ' : ''}{peerName}</div>
                <div className="text-xs text-slate-500">
                  {call ? <>{call.from}{call.departmentName ? ` · ${call.departmentName}` : ''}</> : <>Ramal {internal!.number} · {internal!.state === 'live' ? 'ligação interna' : 'chamando...'}</>}
                  {call?.held && <span className="font-medium text-amber-700"> · em espera</span>}
                </div>
              </div>
              {timer && <div className="text-lg font-semibold tabular-nums text-slate-700">{timer}</div>}
            </div>
            <div className="grid grid-cols-4 gap-1.5">
              {desk ? <span /> : <RoundAction label={phone.muted ? 'Ativar' : 'Mudo'} active={phone.muted} onClick={phone.toggleMute}>{phone.muted ? <IconMicOff /> : <IconMic />}</RoundAction>}
              {desk ? <span /> : <RoundAction label="Teclado" active={tab === 'keys'} onClick={() => setTab(tab === 'keys' ? 'phone' : 'keys')}><IconKeypad /></RoundAction>}
              {call ? <RoundAction label={call.held ? 'Retomar' : 'Espera'} active={call.held} onClick={() => phone.hold(!call.held)}><IconPause /></RoundAction> : <span />}
              {call ? <RoundAction label="Transferir" onClick={() => setTransferOpen(true)}><IconTransfer /></RoundAction> : <span />}
            </div>
            <Button variant="danger" className="w-full" onClick={hangupAny}><IconPhoneOff size={15} /> Desligar</Button>
            {call && (
              <Link href="/inbox" onClick={() => requestOpenConversation(call.conversationId)} className="block text-center text-xs text-brand-700 hover:underline">Abrir atendimento e notas</Link>
            )}
          </div>
        )}

        <div className="flex gap-1 rounded-lg bg-slate-100 p-0.5 text-xs font-medium" role="tablist">
          {([['phone', 'Ligar', IconPhone], ['keys', 'Teclado', IconKeypad], ['audio', 'Áudio', IconGear]] as const).map(([id, label, Icon]) => (
            <button key={id} type="button" role="tab" aria-selected={tab === id} onClick={() => setTab(id)}
              className={cx('flex flex-1 items-center justify-center gap-1 rounded-md py-1 transition', tab === id ? 'bg-white text-slate-900 shadow-sm' : 'text-slate-500 hover:text-slate-700')}>
              <Icon size={13} /> {label}
            </button>
          ))}
        </div>

        {tab === 'phone' && !inCall && !ringing && (
          <div className="space-y-2">
            <form className="flex gap-1.5" onSubmit={(e) => { e.preventDefault(); void dial(number); }}>
              <Input inputMode="tel" placeholder="Ramal ou número" value={number} onChange={(e) => setNumber(e.target.value)} onKeyDown={(e) => { if (e.key.length === 1 && !e.ctrlKey && !e.metaKey) playDtmf(e.key); }} className="py-1.5" />
              <Button type="submit" className="px-3" disabled={dialing || !number.trim()} title="Ligar"><IconPhone size={15} /></Button>
            </form>
            {colleagues.length > 0 && (
              <ul className="max-h-40 overflow-y-auto rounded-lg border border-slate-100 text-xs">
                {colleagues.map((x) => (
                  <li key={x.userId}>
                    <button type="button" disabled={dialing} onClick={() => dial(x.number)} className="flex w-full items-center gap-2 px-2 py-1.5 text-left hover:bg-slate-50">
                      <span className={cx('h-2 w-2 shrink-0 rounded-full', x.online ? 'bg-emerald-500' : 'bg-slate-300')} title={x.online ? 'Telefone ligado' : 'Telefone desligado'} />
                      <span className="tabular-nums text-slate-500">{x.number}</span><span className="truncate">{x.name}</span>
                    </button>
                  </li>
                ))}
              </ul>
            )}
          </div>
        )}

        {tab === 'keys' && (
          <div className="space-y-2">
            <div className="h-7 truncate rounded-lg bg-slate-50 px-2 text-center text-lg tabular-nums tracking-widest text-slate-700">{inCall ? dtmf : number}</div>
            <div className="grid grid-cols-3 gap-1.5">
              {KEYS.map((k) => (
                <button key={k} type="button" onClick={() => key(k)} className="rounded-lg border border-slate-200 py-2 text-lg font-medium tabular-nums transition hover:bg-slate-50 active:scale-95">{k}</button>
              ))}
            </div>
            {!inCall && <Button className="w-full" disabled={dialing || !number.trim()} onClick={() => dial(number)}><IconPhone size={15} /> Ligar</Button>}
            {inCall && <p className="text-center text-[11px] text-slate-500">{desk ? 'Na ligação, digite pelo teclado do aparelho.' : 'As teclas vão para a ligação (menus de atendimento automático).'}</p>}
          </div>
        )}

        {tab === 'audio' && (
          <div className="space-y-3">
            <DeskPhoneSettings />
            {!desk && <AudioSettings />}
          </div>
        )}

        <div className="flex gap-1.5">
          {(!live || detached) && <Button className="flex-1" disabled={phone.busy} onClick={phone.join}><IconPhone size={15} /> {detached ? 'Reconectar telefone' : 'Entrar no telefone'}</Button>}
          {status === 'available' && !detached && <Button variant="secondary" className="flex-1 py-1.5 text-xs" onClick={() => setPauseOpen(true)}>Pausar</Button>}
          {(status === 'paused' || status === 'wrapup') && !detached && me.reason !== 'Em ligação interna' && (
            <Button className="flex-1 py-1.5 text-xs" onClick={() => phone.setStatus('available')}>Ficar disponível</Button>
          )}
          {live && !inCall && <Button variant="ghost" className="py-1.5 text-xs" disabled={phone.busy} onClick={phone.leave}>Sair</Button>}
        </div>
        {canCode && (
          <button type="button" onClick={openCodeCall} className="flex w-full items-center justify-center gap-1.5 rounded-lg py-1 text-xs text-slate-600 hover:bg-slate-100">
            <IconLock size={13} /> Receber código por ligação
          </button>
        )}
        {phone.error && <div className="text-xs"><ErrorText>{phone.error}</ErrorText></div>}
      </div>

      {pauseOpen && (
        <Modal open title="Motivo da pausa" onClose={() => setPauseOpen(false)}>
          <div className="grid grid-cols-2 gap-2">
            {PAUSES.map((r) => (
              <Button key={r} variant="secondary" onClick={() => { setPauseOpen(false); void phone.setStatus('paused', r); }}>{r}</Button>
            ))}
          </div>
        </Modal>
      )}
      {transferOpen && <TransferCall onClose={() => setTransferOpen(false)} />}
    </div>
  );
}

/** Status do telefone na barra lateral (compacto): clique abre o telefone flutuante. */
export function PhoneStatusButton({ collapsed }: { collapsed?: boolean }) {
  const phone = usePhone();
  if (!phone?.me?.enabled) return null;
  const { status } = phone.me;
  return (
    <button type="button" onClick={() => window.dispatchEvent(new Event(PHONE_OPEN_EVENT))} title={`Telefone: ${VOICE_STATUS_LABEL[status]}`}
      className={cx('flex w-full items-center gap-2 rounded-md px-2 py-1.5 text-[13px] text-slate-700 transition hover:bg-slate-100', collapsed && 'justify-center')}>
      <span className="relative">
        <IconPhone size={18} />
        <span className={cx('absolute -right-0.5 -top-0.5 h-2 w-2 rounded-full ring-2 ring-white', DOT[status])} />
      </span>
      {!collapsed && <span className="truncate">{VOICE_STATUS_LABEL[status]}</span>}
    </button>
  );
}

function RoundAction({ label, active, onClick, children }: { label: string; active?: boolean; onClick(): void; children: ReactNode }) {
  return (
    <button type="button" onClick={onClick} title={label} aria-pressed={!!active}
      className={cx('flex flex-col items-center gap-0.5 rounded-lg py-1.5 text-[10px] font-medium transition active:scale-95',
        active ? 'bg-brand-600 text-on-brand' : 'bg-white text-slate-600 hover:bg-slate-100')}>
      {children}
      <span>{label}</span>
    </button>
  );
}

function QualityBadge({ q }: { q: CallQuality }) {
  const s = QUALITY[q.level];
  const tip = `Qualidade ${s.label.toLowerCase()} · perda ${q.loss}% · variação ${q.jitter} ms${q.rtt !== null ? ` · atraso ${q.rtt} ms` : ''}${q.codec ? ` · ${q.codec}` : ''}`;
  return <span className={cx('flex items-center gap-0.5 text-[11px] font-medium', s.color)} title={tip}><IconSignal size={14} />{s.label}</span>;
}

/** Microfone, alto-falante, volume e tratamentos de áudio, com medidor de nível e teste de som. */
function AudioSettings() {
  const phone = usePhone()!;
  const p = phone.audioPrefs;
  const [devices, setDevices] = useState<MediaDeviceInfo[]>([]);
  const [level, setLevel] = useState(0);
  const [testing, setTesting] = useState(false);
  const [tones, setTones] = useState(true);
  useEffect(() => { setTones(keyTonesEnabled()); }, []);

  const list = useCallback(() => { void navigator.mediaDevices?.enumerateDevices().then(setDevices).catch(() => undefined); }, []);
  useEffect(() => {
    list();
    navigator.mediaDevices?.addEventListener?.('devicechange', list);
    return () => navigator.mediaDevices?.removeEventListener?.('devicechange', list);
  }, [list]);

  // Medidor do microfone (só enquanto esta aba está aberta).
  const { micId, echo, noise, agc } = p;
  useEffect(() => {
    let stream: MediaStream | null = null;
    let ctx: AudioContext | null = null;
    let raf = 0;
    let stop = false;
    void navigator.mediaDevices?.getUserMedia({ audio: micConstraints({ ...p, micId, echo, noise, agc }) }).then((s) => {
      if (stop) { s.getTracks().forEach((t) => t.stop()); return; }
      stream = s;
      list(); // com permissão, os nomes dos aparelhos aparecem
      ctx = new AudioContext();
      const an = ctx.createAnalyser();
      an.fftSize = 512;
      ctx.createMediaStreamSource(s).connect(an);
      const buf = new Uint8Array(an.fftSize);
      const loop = () => {
        an.getByteTimeDomainData(buf);
        let sum = 0;
        for (const v of buf) sum += ((v - 128) / 128) ** 2;
        setLevel(Math.min(1, Math.sqrt(sum / buf.length) * 4));
        raf = requestAnimationFrame(loop);
      };
      loop();
    }).catch(() => undefined);
    return () => { stop = true; cancelAnimationFrame(raf); stream?.getTracks().forEach((t) => t.stop()); void ctx?.close().catch(() => undefined); };
  }, [micId, echo, noise, agc]); // eslint-disable-line react-hooks/exhaustive-deps

  async function test() {
    setTesting(true);
    try {
      const ctx = new AudioContext() as AudioContext & { setSinkId?: (id: string) => Promise<void> };
      if (p.speakerId && ctx.setSinkId) await ctx.setSinkId(p.speakerId).catch(() => undefined);
      const g = ctx.createGain();
      g.gain.value = 0.15 * p.volume;
      g.connect(ctx.destination);
      [523, 659, 784].forEach((f, i) => {
        const o = ctx.createOscillator();
        o.frequency.value = f;
        o.connect(g);
        o.start(ctx.currentTime + i * 0.18);
        o.stop(ctx.currentTime + i * 0.18 + 0.16);
      });
      setTimeout(() => { void ctx.close(); setTesting(false); }, 700);
    } catch { setTesting(false); }
  }

  const mics = devices.filter((d) => d.kind === 'audioinput' && d.deviceId && d.deviceId !== 'default');
  const speakers = devices.filter((d) => d.kind === 'audiooutput' && d.deviceId && d.deviceId !== 'default');
  const canPickSpeaker = typeof HTMLMediaElement !== 'undefined' && 'setSinkId' in HTMLMediaElement.prototype;

  return (
    <div className="space-y-3 text-xs">
      <label className="block space-y-1">
        <span className="flex items-center gap-1 font-medium text-slate-600"><IconMic size={13} /> Microfone</span>
        <Select value={p.micId} onChange={(e) => phone.setAudioPrefs({ micId: e.target.value })} className="py-1.5 text-xs">
          <option value="">Padrão do sistema</option>
          {mics.map((d, i) => <option key={d.deviceId} value={d.deviceId}>{d.label || `Microfone ${i + 1}`}</option>)}
        </Select>
        <div className="h-1.5 overflow-hidden rounded-full bg-slate-100" title="Fale para testar o microfone">
          <div className="h-full rounded-full bg-emerald-500 transition-[width] duration-75" style={{ width: `${Math.round(level * 100)}%` }} />
        </div>
      </label>
      {canPickSpeaker && (
        <label className="block space-y-1">
          <span className="flex items-center gap-1 font-medium text-slate-600"><IconVolume size={13} /> Alto-falante / fone</span>
          <Select value={p.speakerId} onChange={(e) => phone.setAudioPrefs({ speakerId: e.target.value })} className="py-1.5 text-xs">
            <option value="">Padrão do sistema</option>
            {speakers.map((d, i) => <option key={d.deviceId} value={d.deviceId}>{d.label || `Saída ${i + 1}`}</option>)}
          </Select>
        </label>
      )}
      <label className="block space-y-1">
        <span className="flex items-center justify-between font-medium text-slate-600"><span>Volume da ligação</span><span className="tabular-nums">{Math.round(p.volume * 100)}%</span></span>
        <input type="range" min={0} max={1} step={0.05} value={p.volume} onChange={(e) => phone.setAudioPrefs({ volume: Number(e.target.value) })} className="w-full accent-brand-600" />
      </label>
      <div className="space-y-1.5">
        {([['echo', 'Cancelamento de eco'], ['noise', 'Redução de ruído'], ['agc', 'Ajuste automático do volume do microfone']] as const).map(([k, label]) => (
          <label key={k} className="flex cursor-pointer items-center gap-2">
            <input type="checkbox" checked={p[k]} onChange={(e) => phone.setAudioPrefs({ [k]: e.target.checked })} className="accent-brand-600" />
            {label}
          </label>
        ))}
      </div>
      <label className="flex cursor-pointer items-center gap-2">
        <input type="checkbox" checked={tones} onChange={(e) => { setTones(e.target.checked); setKeyTonesEnabled(e.target.checked); if (e.target.checked) playDtmf('5'); }} className="accent-brand-600" />
        Som das teclas do telefone
      </label>
      <Button variant="secondary" className="w-full py-1.5 text-xs" disabled={testing} onClick={test}><IconVolume size={14} /> {testing ? 'Tocando...' : 'Testar som'}</Button>
      <p className="text-[11px] leading-snug text-slate-500">Dica: fone de ouvido com microfone evita eco e deixa a voz mais clara para o cliente.</p>
    </div>
  );
}

function TransferCall({ onClose }: { onClose(): void }) {
  const phone = usePhone()!;
  const { user } = useAuth();
  const [queues, setQueues] = useState<VoiceQueueRow[]>([]);
  const [users, setUsers] = useState<UserRow[]>([]);
  const [dest, setDest] = useState('');
  const [error, setError] = useState('');

  useEffect(() => {
    api.get<VoiceQueueRow[]>('/voice/queues').then(setQueues).catch(() => {});
    api.get<UserRow[]>('/users').then(setUsers).catch(() => {});
  }, []);

  async function go() {
    const [kind, id] = dest.split(':');
    if (!id) return setError('Escolha o destino');
    await phone.transfer(kind === 'q' ? { queueId: id } : { userId: id });
    onClose();
  }

  return (
    <Modal open title="Transferir chamada" onClose={onClose}
      footer={<><Button variant="secondary" onClick={onClose}>Cancelar</Button><Button onClick={go}>Transferir</Button></>}>
      <Field label="Para" hint="O cliente ouve a música de espera até alguém atender.">
        <Select value={dest} onChange={(e) => setDest(e.target.value)}>
          <option value="">Escolha...</option>
          <optgroup label="Fila">
            {queues.map((q) => <option key={q.id} value={`q:${q.id}`}>{q.name}</option>)}
          </optgroup>
          <optgroup label="Atendente">
            {users.filter((u) => u.id !== user?.id && u.active !== false).map((u) => <option key={u.id} value={`u:${u.id}`}>{u.name}</option>)}
          </optgroup>
        </Select>
      </Field>
      <ErrorText>{error}</ErrorText>
    </Modal>
  );
}
