'use client';

import { useCallback, useEffect, useRef, useState } from 'react';
import { IconBell, IconBellOff } from '@/components/icons';
import { cx } from '@/components/ui';
import { api } from '@/lib/api';
import { useAuth } from '@/lib/auth';
import { useSocketEvent } from '@/lib/socket';
import { loadSoundPrefs, playSound, saveSoundPrefs, unlockAudioOnGesture, type SoundPrefs } from '@/lib/sounds';
import type { ConversationView, Message } from '@/lib/types';

type ConvEvent = Partial<ConversationView> & { id: string; status: ConversationView['status']; removed?: boolean };

/**
 * Avisos sonoros em qualquer tela do painel:
 *  - fila: uma conversa entra na fila (de um setor seu; supervisores ouvem todas)
 *  - atendimentos comigo: o cliente manda mensagem numa conversa sua, ou uma conversa é atribuída a você
 * Também mostra os botões para ligar e desligar cada som (a escolha fica salva neste navegador).
 */
export function SoundAlerts({ compact = false }: { compact?: boolean }) {
  const { user } = useAuth();
  const [prefs, setPrefs] = useState<SoundPrefs>({ queue: true, message: true });
  const prefsRef = useRef(prefs);
  const queued = useRef<Set<string>>(new Set()); // conversas que já estão na fila
  const mine = useRef<Set<string>>(new Set()); // conversas em atendimento comigo
  const ready = useRef(false);

  useEffect(() => { const p = loadSoundPrefs(); setPrefs(p); prefsRef.current = p; }, []);
  useEffect(() => {
    const unlock = unlockAudioOnGesture();
    return () => { window.removeEventListener('pointerdown', unlock); window.removeEventListener('keydown', unlock); };
  }, []);

  // Estado inicial: o que já estava na fila e comigo não toca som ao abrir o painel.
  const sync = useCallback(async () => {
    const [q, m] = await Promise.all([
      api.get<ConversationView[]>('/conversations?view=queue').catch(() => null),
      api.get<ConversationView[]>('/conversations?view=mine').catch(() => null),
    ]);
    if (q) queued.current = new Set(q.filter((c) => c.status === 'queued').map((c) => c.id));
    if (m) mine.current = new Set(m.map((c) => c.id));
    ready.current = true;
  }, []);
  useEffect(() => { void sync(); }, [sync]);
  useSocketEvent('connect', sync); // após reconectar, evita tocar por eventos perdidos

  useSocketEvent<ConvEvent>('conversation', useCallback((c) => {
    if (!ready.current || !user) return;
    const p = prefsRef.current;

    if (c.status === 'queued' && !c.removed) {
      if (!queued.current.has(c.id)) {
        queued.current.add(c.id);
        if (p.queue) playSound('queue');
      }
    } else {
      queued.current.delete(c.id);
    }

    const isMine = !c.removed && c.status === 'open' && c.assignedUser?.id === user.id;
    if (isMine && !mine.current.has(c.id)) {
      mine.current.add(c.id);
      if (p.message) playSound('assigned');
    } else if (!isMine) {
      mine.current.delete(c.id);
    }
  }, [user]));

  useSocketEvent<{ conversationId: string; message: Message }>('message', useCallback(({ conversationId, message }) => {
    if (!ready.current || !prefsRef.current.message) return;
    if (message.senderType !== 'contact' || message.internal) return;
    if (mine.current.has(conversationId)) playSound('message');
  }, []));

  function toggle(kind: keyof SoundPrefs) {
    const next = { ...prefs, [kind]: !prefs[kind] };
    setPrefs(next);
    prefsRef.current = next;
    saveSoundPrefs(next);
    if (next[kind]) playSound(kind === 'queue' ? 'queue' : 'message'); // amostra do som ao ligar
  }

  return (
    <div className={cx('flex gap-1', compact && 'flex-col')}>
      <SoundToggle compact={compact} on={prefs.queue} onClick={() => toggle('queue')} label="Fila" title="Som quando entra conversa na fila" />
      <SoundToggle compact={compact} on={prefs.message} onClick={() => toggle('message')} label="Meus" title="Som para mensagens nos seus atendimentos e conversas atribuídas a você" />
    </div>
  );
}

function SoundToggle({ on, onClick, label, title, compact }: { on: boolean; onClick(): void; label: string; title: string; compact?: boolean }) {
  return (
    <button onClick={onClick} title={`${title}: ${on ? 'ligado' : 'desligado'}`} aria-pressed={on}
      className={cx('flex flex-1 items-center justify-center gap-1 rounded-lg px-2 py-1.5 text-xs font-medium transition',
        on ? 'bg-brand-50 text-brand-700' : 'bg-slate-100 text-slate-400', !on && !compact && 'line-through')}>
      {on ? <IconBell size={14} /> : <IconBellOff size={14} />}{compact ? <span className="sr-only">{label}</span> : label}
    </button>
  );
}
