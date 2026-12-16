'use client';

// Telefone do atendente (softphone WebRTC). O navegador registra um ramal SIP no Asterisk; a central do OmniDesk
// liga para esse ramal quando há uma chamada na fila para ele. Atender, espera, transferir e desligar passam pela
// API (que comanda o Asterisk), então funcionam igual com um ou vários servidores de voz.
import { createContext, useCallback, useContext, useEffect, useRef, useState, type ReactNode } from 'react';
import type { RTCSession } from 'jssip/lib/RTCSession';
import type { UA } from 'jssip/lib/UA';
import { api, ApiError } from './api';
import { fixSdpAddress, sipSocketUrl } from './origin';
import { useSocketEvent } from './socket';
import type { Extension, VoiceMe } from './types';

interface Softphone { wsUrl: string; uri: string; username: string; authorizationUser?: string; password: string; displayName: string; iceServers: RTCIceServer[] }
type Reg = 'off' | 'connecting' | 'registered';
/** Ligação direta entre ramais (não passa pela fila nem vira atendimento). */
export interface InternalCall { name: string; number: string; state: 'calling' | 'ringing' | 'live' }
const EXTENSION = /^\d{4}$/;

interface PhoneCtx {
  me: VoiceMe | null;
  reg: Reg;
  error: string;
  incoming: boolean;
  internal: InternalCall | null;
  extensions: Extension[];
  loadExtensions(): void;
  hangupInternal(): void;
  busy: boolean;
  join(): Promise<void>;
  leave(): Promise<void>;
  setStatus(status: 'available' | 'paused', reason?: string): Promise<void>;
  answer(): void;
  reject(): void;
  hangup(): Promise<void>;
  hold(on: boolean): Promise<void>;
  transfer(dest: { departmentId?: string; userId?: string }): Promise<void>;
  /** Liga para o contato de uma conversa ou para um número digitado. Devolve true se a ligação começou. */
  dial(target: { conversationId?: string; number?: string }): Promise<boolean>;
  clearError(): void;
}

const Ctx = createContext<PhoneCtx | null>(null);

export const OPEN_KEY = 'omnidesk:open-conversation';
export const OPEN_EVENT = 'omnidesk:open-conversation';
/** Pede à tela de atendimentos para abrir uma conversa (sem recarregar a página, que derrubaria o telefone). */
export function requestOpenConversation(id: string) {
  sessionStorage.setItem(OPEN_KEY, id);
  window.dispatchEvent(new CustomEvent(OPEN_EVENT, { detail: id }));
}
export const usePhone = () => useContext(Ctx);

/** Toque de chamada gerado no navegador (sem arquivo de áudio). */
function ringer() {
  let ctx: AudioContext | null = null;
  let timer: ReturnType<typeof setInterval> | null = null;
  const beep = () => {
    if (!ctx) return;
    for (const [freq, at] of [[440, 0], [480, 0]] as const) {
      const o = ctx.createOscillator();
      const g = ctx.createGain();
      g.gain.value = 0.08;
      o.frequency.value = freq;
      o.connect(g).connect(ctx.destination);
      o.start(ctx.currentTime + at);
      o.stop(ctx.currentTime + at + 1);
    }
  };
  return {
    start() {
      if (timer) return;
      try { ctx = new AudioContext(); beep(); timer = setInterval(beep, 3000); } catch { /* sem áudio */ }
    },
    stop() {
      if (timer) clearInterval(timer);
      timer = null;
      void ctx?.close().catch(() => undefined);
      ctx = null;
    },
  };
}

export function PhoneProvider({ children }: { children: ReactNode }) {
  const [me, setMe] = useState<VoiceMe | null>(null);
  const [reg, setReg] = useState<Reg>('off');
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);
  const [session, setSession] = useState<RTCSession | null>(null);
  const [extensions, setExtensions] = useState<Extension[]>([]);
  const [, bump] = useState(0);
  const ua = useRef<UA | null>(null);
  const creds = useRef<Softphone | null>(null);
  const refreshTimer = useRef<number | undefined>(undefined);
  const wantAvailable = useRef(false);
  const audio = useRef<HTMLAudioElement>(null);
  /** Momento em que o atendente pediu para ligar: a central toca o ramal dele e o telefone atende sozinho. */
  const expectOut = useRef(0);
  const pendingDial = useRef<{ target: { conversationId?: string; number?: string }; done(ok: boolean): void } | null>(null);
  const autoAnswer = useRef<(s: RTCSession) => void>(() => undefined);
  const ring = useRef(ringer());

  useEffect(() => {
    api.get<VoiceMe>('/voice/me').then(setMe).catch(() => setMe(null));
  }, []);
  useSocketEvent<VoiceMe>('voice_state', useCallback((s) => setMe(s), []));

  const loadExtensions = useCallback(() => { api.get<Extension[]>('/voice/extensions').then(setExtensions).catch(() => {}); }, []);
  useEffect(loadExtensions, [loadExtensions, reg]);

  // Ligação feita pelo atendente não é "chamada tocando": o ramal atende sozinho.
  const outbound = me?.call?.direction === 'out';
  const incoming = !!session && !session.isEstablished() && !session.isEnded() && !outbound && session.direction === 'incoming';
  const peer = session?.remote_identity?.uri?.user ?? '';
  const internal: InternalCall | null = session && !session.isEnded() && !me?.call && EXTENSION.test(peer)
    ? {
      number: peer, name: extensions.find((x) => x.number === peer)?.name || session.remote_identity?.display_name || `Ramal ${peer}`,
      state: session.isEstablished() ? 'live' : session.direction === 'incoming' ? 'ringing' : 'calling',
    }
    : null;
  useEffect(() => {
    if (incoming) ring.current.start();
    else ring.current.stop();
  }, [incoming]);

  const stopUa = useCallback(() => {
    wantAvailable.current = false;
    window.clearTimeout(refreshTimer.current);
    try { ua.current?.stop(); } catch { /* já parado */ }
    ua.current = null;
    setReg('off');
  }, []);

  // Fechou a aba ou saiu do sistema: tira o ramal do ar (a central para de oferecer chamadas para ele).
  useEffect(() => {
    const bye = () => stopUa();
    window.addEventListener('pagehide', bye);
    return () => { window.removeEventListener('pagehide', bye); bye(); ring.current.stop(); };
  }, [stopUa]);

  const putState = useCallback(async (status: 'available' | 'paused' | 'offline', reason?: string) => {
    const s = await api.put<VoiceMe>('/voice/me/state', { status, ...(reason ? { reason } : {}) });
    setMe(s);
  }, []);

  const wire = useCallback((s: RTCSession) => {
    const attach = (pc: RTCPeerConnection) => {
      pc.addEventListener('track', (ev) => {
        if (audio.current && ev.streams[0]) { audio.current.srcObject = ev.streams[0]; void audio.current.play().catch(() => undefined); }
      });
    };
    s.on('sdp', (e) => { if (e.originator === 'local') e.sdp = fixSdpAddress(e.sdp); });
    if (s.connection) attach(s.connection);
    s.on('peerconnection', (e) => attach(e.peerconnection));
    const done = () => setSession((cur) => (cur === s ? null : cur));
    s.on('ended', done);
    s.on('failed', done);
    // Atualiza a tela quando a chamada é estabelecida (o objeto da sessão é o mesmo).
    s.on('accepted', () => bump((n) => n + 1));
    s.on('confirmed', () => bump((n) => n + 1));
  }, []);

  const join = useCallback(async () => {
    setError('');
    setBusy(true);
    try {
      // Pede o microfone antes de entrar: sem ele não adianta receber chamadas.
      const mic = await navigator.mediaDevices.getUserMedia({ audio: true }).catch(() => null);
      if (!mic) throw new Error('Libere o microfone no navegador para usar o telefone.');
      mic.getTracks().forEach((t) => t.stop());
      const c = await api.get<Softphone>('/voice/softphone');
      creds.current = c;
      const { UA: JsUA, WebSocketInterface } = await import('jssip');
      const wsUrl = sipSocketUrl(c.wsUrl);
      const agent = new JsUA({
        sockets: [new WebSocketInterface(wsUrl)], uri: c.uri, password: c.password, display_name: c.displayName,
        authorization_user: c.authorizationUser || c.username,
        register: true, register_expires: 120, session_timers: false, user_agent: 'OmniDesk',
      });
      // Com proxy SIP (Kamailio) a senha do ramal é temporária ("validade:ramal"): troca antes de vencer e,
      // se o servidor recusar, busca outra uma vez e registra de novo.
      let lastRefresh = Date.now();
      const refresh = async () => {
        lastRefresh = Date.now();
        const n = await api.get<Softphone>('/voice/softphone');
        creds.current = n;
        agent.set('authorization_user', n.authorizationUser || n.username);
        agent.set('password', n.password);
        agent.register();
        schedule(n);
      };
      const schedule = (s: Softphone) => {
        const exp = Number(/^(\d+):/.exec(s.authorizationUser ?? '')?.[1]);
        if (!exp) return;
        const ms = Math.min(Math.max(exp * 1000 - Date.now() - 10 * 60_000, 60_000), 2 ** 31 - 1);
        window.clearTimeout(refreshTimer.current);
        refreshTimer.current = window.setTimeout(() => { if (ua.current === agent) void refresh().catch(() => undefined); }, ms);
      };
      schedule(c);
      wantAvailable.current = true;
      agent.on('connecting', () => setReg('connecting'));
      agent.on('disconnected', () => setReg((r) => (r === 'off' ? r : 'connecting')));
      agent.on('registered', () => {
        setReg('registered');
        if (wantAvailable.current) {
          wantAvailable.current = false;
          putState('available')
            .then(() => { const p = pendingDial.current; pendingDial.current = null; if (p) void startDialLater(p.target).then(p.done); })
            .catch((e) => { setError((e as Error).message); pendingDial.current?.done(false); pendingDial.current = null; });
        }
      });
      agent.on('registrationFailed', (e) => {
        if (creds.current?.authorizationUser?.includes(':') && Date.now() - lastRefresh > 60_000) {
          void refresh().catch(() => setError(`O ramal não conectou ao servidor de voz (${e.cause ?? 'erro'}).`));
          return;
        }
        setError(`O ramal não conectou ao servidor de voz (${e.cause ?? 'erro'}).`);
      });
      agent.on('newRTCSession', (e) => {
        if (e.originator !== 'remote') return;
        // Uma ligação por vez: a central só oferece outra quando esta acaba.
        setSession((cur) => {
          if (cur && !cur.isEnded()) { e.session.terminate({ status_code: 486 }); return cur; }
          wire(e.session);
          // Perna do próprio atendente numa ligação de saída: a central marca o convite com X-OmniDesk-Call.
          const marked = !!e.request?.getHeader?.('X-OmniDesk-Call');
          const named = /^Ligando:/.test(e.session.remote_identity?.display_name ?? '');
          if ((marked || named) && Date.now() - expectOut.current < 20_000) {
            expectOut.current = 0;
            setTimeout(() => autoAnswer.current(e.session), 0);
          }
          return e.session;
        });
      });
      ua.current = agent;
      setReg('connecting');
      agent.start();
    } catch (e) {
      stopUa();
      setError(e instanceof ApiError || e instanceof Error ? e.message : 'Não foi possível ligar o telefone.');
    } finally {
      setBusy(false);
    }
  }, [putState, stopUa, wire]);

  const leave = useCallback(async () => {
    setBusy(true);
    try { await putState('offline'); } catch (e) { setError((e as Error).message); }
    stopUa();
    setBusy(false);
  }, [putState, stopUa]);

  const setStatus = useCallback(async (status: 'available' | 'paused', reason?: string) => {
    setError('');
    try {
      if (status === 'available' && !ua.current) return void (await join());
      await putState(status, reason);
    } catch (e) { setError((e as Error).message); }
  }, [join, putState]);

  const answerSession = useCallback((s: RTCSession) => {
    try {
      s.answer({ mediaConstraints: { audio: true, video: false }, pcConfig: { iceServers: creds.current?.iceServers ?? [] } });
    } catch { /* já encerrada */ }
  }, []);
  autoAnswer.current = answerSession;

  const answer = useCallback(() => {
    if (session) answerSession(session);
  }, [session, answerSession]);

  const startDial = useCallback(async (target: { conversationId?: string; number?: string }) => {
    setError('');
    // Quatro dígitos = ramal de um colega: liga direto pelo PABX, sem operadora.
    const ext = target.number?.trim() ?? '';
    if (!target.conversationId && EXTENSION.test(ext)) {
      const agent = ua.current;
      const c = creds.current;
      if (!agent || !c) return false;
      if (extensions.some((x) => x.number === ext && c.username === `a_${x.userId.replace(/-/g, '')}`)) { setError('Esse é o seu próprio ramal.'); return false; }
      const s = agent.call(`sip:${ext}@${c.uri.split('@')[1]}`, { mediaConstraints: { audio: true, video: false }, pcConfig: { iceServers: c.iceServers } });
      wire(s);
      s.on('failed', (e) => {
        if (e.cause === 'Canceled') return;
        setError(e.cause === 'Busy' ? `O ramal ${ext} está ocupado.` : e.cause === 'Not Found' ? `O ramal ${ext} não existe.` : `O ramal ${ext} não atendeu ou está com o telefone desligado.`);
      });
      setSession(s);
      return true;
    }
    expectOut.current = Date.now();
    try {
      await api.post('/voice/calls/outbound', target);
      return true;
    } catch (e) {
      expectOut.current = 0;
      setError((e as Error).message);
      return false;
    }
  }, [extensions, wire]);
  // A função usada dentro do registro do ramal (criado antes) precisa ver a versão atual.
  const startDialRef = useRef(startDial);
  startDialRef.current = startDial;
  function startDialLater(t: { conversationId?: string; number?: string }) { return startDialRef.current(t); }

  const dial = useCallback(async (target: { conversationId?: string; number?: string }) => {
    if (ua.current && reg === 'registered' && me && me.status !== 'offline') return startDial(target);
    // Telefone desligado: entra no telefone e liga assim que o ramal conectar.
    return new Promise<boolean>((resolve) => {
      pendingDial.current = { target, done: resolve };
      void join().then(() => { if (!ua.current) { pendingDial.current = null; resolve(false); } });
    });
  }, [join, me, reg, startDial]);

  const reject = useCallback(() => {
    try { session?.terminate({ status_code: 486, reason_phrase: 'Busy Here' }); } catch { /* já encerrada */ }
  }, [session]);

  const callAction = useCallback(async (fn: (id: string) => Promise<unknown>) => {
    if (!me?.call) return;
    setError('');
    try { await fn(me.call.id); } catch (e) { setError((e as Error).message); }
  }, [me]);

  const hangupInternal = useCallback(() => {
    try { session?.terminate(); } catch { /* já encerrada */ }
  }, [session]);

  const value: PhoneCtx = {
    internal, extensions, loadExtensions, hangupInternal,
    me, reg, error, incoming, busy, join, leave, setStatus, answer, reject,
    hangup: () => callAction((id) => api.post(`/voice/calls/${id}/hangup`)),
    hold: (on) => callAction((id) => api.post(`/voice/calls/${id}/hold`, { on })),
    transfer: (dest) => callAction((id) => api.post(`/voice/calls/${id}/transfer`, dest)),
    dial,
    clearError: () => setError(''),
  };
  return (
    <Ctx.Provider value={value}>
      {children}
      <audio ref={audio} autoPlay hidden />
    </Ctx.Provider>
  );
}
