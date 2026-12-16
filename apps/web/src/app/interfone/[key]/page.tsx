'use client';

// Interfone no navegador: um botão que chama a fila de atendimento pelo PABX. Não precisa de login (a credencial
// só permite chamar a fila deste canal). O microfone exige HTTPS ou localhost.
import { useParams } from 'next/navigation';
import { useCallback, useEffect, useRef, useState } from 'react';
import type { RTCSession } from 'jssip/lib/RTCSession';
import type { UA } from 'jssip/lib/UA';
import { fixSdpAddress, sipSocketUrl } from '@/lib/origin';

interface Intercom { name: string; wsUrl: string; domain: string; username: string; password: string; iceServers: RTCIceServer[] }
type State = 'idle' | 'calling' | 'live';

const api = async (key: string): Promise<Intercom> => {
  const r = await fetch(`/api/public/interfone/${encodeURIComponent(key)}`);
  if (!r.ok) throw new Error(r.status === 404 ? 'Interfone não encontrado.' : 'Não foi possível falar com o servidor. Tente de novo.');
  return r.json();
};

export default function IntercomPage() {
  const { key } = useParams<{ key: string }>();
  const [name, setName] = useState('');
  const [state, setState] = useState<State>('idle');
  const [message, setMessage] = useState('');
  const audio = useRef<HTMLAudioElement>(null);
  const ua = useRef<UA | null>(null);
  const session = useRef<RTCSession | null>(null);

  const finish = useCallback((text: string) => {
    session.current = null;
    ua.current?.stop();
    ua.current = null;
    setState('idle');
    setMessage(text);
  }, []);

  useEffect(() => {
    api(key).then((c) => setName(c.name)).catch((e: Error) => setMessage(e.message));
    return () => { ua.current?.stop(); ua.current = null; };
  }, [key]);

  async function call() {
    setState('calling');
    setMessage('');
    try {
      const mic = await navigator.mediaDevices?.getUserMedia({ audio: true }).catch(() => null);
      if (!mic) throw new Error('Libere o microfone no navegador para usar o interfone.');
      const c = await api(key);
      const { UA: JsUA, WebSocketInterface } = await import('jssip');
      const agent = new JsUA({
        sockets: [new WebSocketInterface(sipSocketUrl(c.wsUrl))], uri: `sip:${c.username}@${c.domain}`, password: c.password,
        authorization_user: c.username, register: false, session_timers: false, user_agent: 'OmniDesk Interfone',
      });
      ua.current = agent;
      const release = () => mic.getTracks().forEach((t) => t.stop());
      let started = false;
      agent.on('disconnected', () => {
        if (started || ua.current !== agent) return;
        release();
        finish('O servidor de voz não respondeu. Tente de novo.');
      });
      agent.on('connected', () => {
        if (started) return;
        started = true;
        const s = agent.call(`sip:100@${c.domain}`, { mediaStream: mic, pcConfig: { iceServers: c.iceServers } });
        session.current = s;
        s.on('sdp', (e) => { if (e.originator === 'local') e.sdp = fixSdpAddress(e.sdp); });
        s.connection?.addEventListener('track', (ev) => {
          if (audio.current && ev.streams[0]) { audio.current.srcObject = ev.streams[0]; void audio.current.play().catch(() => undefined); }
        });
        // A central atende na hora e toca a espera; a conversa começa quando um atendente pega a chamada.
        s.on('confirmed', () => setState('live'));
        s.on('ended', () => { release(); finish('Chamada encerrada.'); });
        s.on('failed', (e) => { release(); finish(e.cause === 'Canceled' ? 'Chamada cancelada.' : 'Ninguém pôde atender agora. Tente de novo.'); });
      });
      agent.start();
    } catch (e) {
      finish(e instanceof Error ? e.message : 'Não foi possível chamar.');
    }
  }

  function hangup() {
    if (session.current && !session.current.isEnded()) session.current.terminate();
    else finish('Chamada cancelada.');
  }

  const active = state !== 'idle';
  return (
    <main className="flex min-h-screen flex-col items-center justify-center gap-8 bg-slate-900 p-6 text-center text-white">
      <div>
        <div className="text-sm text-slate-400">Interfone</div>
        <h1 className="mt-1 text-3xl font-semibold">{name || '...'}</h1>
      </div>
      <button onClick={active ? hangup : call} disabled={!name}
        className={`h-48 w-48 rounded-full text-xl font-semibold shadow-xl transition-colors disabled:opacity-40 ${active ? 'bg-red-600 hover:bg-red-700' : 'bg-emerald-600 hover:bg-emerald-700'}`}>
        {active ? 'Desligar' : 'Chamar'}
      </button>
      <p role="status" className="min-h-6 text-slate-300">
        {state === 'calling' ? 'Chamando...' : state === 'live' ? 'Conectado. Aguarde alguém atender e fale normalmente.' : message || 'Toque no botão para chamar.'}
      </p>
      <audio ref={audio} autoPlay />
    </main>
  );
}
