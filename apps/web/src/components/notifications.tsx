'use client';

import { useCallback, useEffect, useRef, useState } from 'react';
import Link from 'next/link';
import { useRouter } from 'next/navigation';
import { useAuth } from '@/lib/auth';
import { loadPrefs, notifyState, openConversation, registerServiceWorker, requestPermission, savePrefs, selfAssignedIds, setNavigator, showAlert, type NotifyState, type StoredPrefs } from '@/lib/notifications';
import { decide, snapshot, type ConversationEvent, type ConversationSnapshot } from '@/lib/notify-rules';
import { useSocketEvent } from '@/lib/socket';

/** Estado da permissão e preferências, atualizado quando mudam em outra parte do painel. */
export function useNotifySettings() {
  const [state, setState] = useState<NotifyState>('unsupported');
  const [prefs, setPrefs] = useState<StoredPrefs>(() => loadPrefs());
  useEffect(() => {
    const sync = () => { setState(notifyState()); setPrefs(loadPrefs()); };
    sync();
    window.addEventListener('omnidesk:notify-prefs', sync);
    window.addEventListener('focus', sync);
    return () => { window.removeEventListener('omnidesk:notify-prefs', sync); window.removeEventListener('focus', sync); };
  }, []);
  const update = useCallback((patch: Partial<StoredPrefs>) => savePrefs({ ...loadPrefs(), ...patch }), []);
  const enable = useCallback(async () => {
    const next = await requestPermission();
    savePrefs({ ...loadPrefs(), enabled: next === 'granted' ? true : loadPrefs().enabled });
    setState(next);
    return next;
  }, []);
  return { state, prefs, update, enable };
}

/** Escuta o tempo real e mostra os avisos. Fica montado em todas as páginas do painel. */
export function NotificationWatcher() {
  const { user } = useAuth();
  const known = useRef(new Map<string, ConversationSnapshot>());
  const since = useRef(Date.now());
  const router = useRouter();
  useEffect(() => { setNavigator((url) => router.push(url)); }, [router]);

  useEffect(() => {
    if (notifyState() === 'granted') void registerServiceWorker();
    // Clique num aviso com o painel já aberto: o service worker pede para abrir a conversa.
    const onMessage = (e: MessageEvent) => {
      if (e.data?.type === 'open-conversation' && typeof e.data.conversationId === 'string' && e.data.conversationId) openConversation(e.data.conversationId);
    };
    navigator.serviceWorker?.addEventListener('message', onMessage);
    return () => navigator.serviceWorker?.removeEventListener('message', onMessage);
  }, []);

  useSocketEvent<ConversationEvent>('conversation', useCallback((ev) => {
    if (!user || !ev?.id) return;
    const prev = known.current.get(ev.id);
    known.current.set(ev.id, snapshot(ev, prev));
    if (known.current.size > 2000) known.current.delete(known.current.keys().next().value!);
    if (notifyState() !== 'granted') return;
    const prefs = loadPrefs();
    if (!prefs.enabled) return;
    const alert = decide(prev, ev, user.id, since.current, prefs, selfAssignedIds());
    if (alert) void showAlert(alert);
  }, [user]));

  return null;
}

/** Convite discreto no menu lateral enquanto o atendente não decidiu sobre os avisos. */
export function NotificationInvite() {
  const { state, prefs, update, enable } = useNotifySettings();
  if (state !== 'default' || prefs.dismissed) return null;
  return (
    <div className="rounded-lg bg-brand-50 px-3 py-2 text-xs text-brand-700">
      <p>Receba um aviso quando chegar conversa nova, mesmo com o OmniDesk minimizado.</p>
      <div className="mt-2 flex gap-3">
        <button className="font-medium underline" onClick={() => void enable()}>Ativar avisos</button>
        <button className="opacity-70" onClick={() => update({ dismissed: true })}>Agora não</button>
        <Link href="/account" className="ml-auto opacity-70">Ajustes</Link>
      </div>
    </div>
  );
}
