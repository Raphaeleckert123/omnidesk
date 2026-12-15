'use client';

import { DEFAULT_PREFS, type Alert, type NotifyPrefs } from './notify-rules';
import { requestOpenConversation } from './phone';

/**
 * Notificações do navegador (Notification API + service worker).
 * Só pede permissão quando o atendente clica em "Ativar"; nunca sozinho ao abrir a página.
 * Os avisos aparecem só quando a aba do OmniDesk não está na frente (minimizada, outra aba ou outro app).
 */

const PREFS_KEY = 'omnidesk.notifications';

// Troca de tela sem recarregar a página (recarregar derrubaria o telefone). O painel registra a navegação do Next.
let navigate = (url: string) => window.location.assign(url);
export function setNavigator(fn: (url: string) => void) {
  navigate = fn;
}

export type NotifyState = 'unsupported' | 'insecure' | 'default' | 'granted' | 'denied';

export interface StoredPrefs extends NotifyPrefs {
  /** O atendente pode desligar os avisos aqui sem mexer na permissão do navegador. */
  enabled: boolean;
  /** Fechou o convite do menu lateral. */
  dismissed: boolean;
}

export function notifyState(): NotifyState {
  if (typeof window === 'undefined' || !('Notification' in window)) return 'unsupported';
  // Navegadores só liberam notificação em HTTPS (ou localhost).
  if (!window.isSecureContext) return 'insecure';
  return Notification.permission as NotifyState;
}

export function loadPrefs(): StoredPrefs {
  const base: StoredPrefs = { ...DEFAULT_PREFS, enabled: true, dismissed: false };
  try {
    const raw = localStorage.getItem(PREFS_KEY);
    return raw ? { ...base, ...JSON.parse(raw) } : base;
  } catch {
    return base;
  }
}

export function savePrefs(p: StoredPrefs) {
  try { localStorage.setItem(PREFS_KEY, JSON.stringify(p)); } catch { /* modo privado */ }
  window.dispatchEvent(new Event('omnidesk:notify-prefs'));
}

// Conversas que o atendente assumiu ou abriu agora há pouco (não avisar ele sobre a própria ação).
const selfAssigned = new Map<string, number>();
export function markSelfAssigned(id: string) {
  selfAssigned.set(id, Date.now());
}
export function selfAssignedIds(): ReadonlySet<string> {
  const limit = Date.now() - 60_000;
  for (const [id, at] of selfAssigned) if (at < limit) selfAssigned.delete(id);
  return new Set(selfAssigned.keys());
}

let registration: Promise<ServiceWorkerRegistration | null> | null = null;

/** Registra o service worker (só trata cliques nos avisos; não guarda páginas nem dados). */
export function registerServiceWorker(): Promise<ServiceWorkerRegistration | null> {
  if (registration) return registration;
  if (typeof navigator === 'undefined' || !('serviceWorker' in navigator) || !window.isSecureContext) {
    return (registration = Promise.resolve(null));
  }
  registration = navigator.serviceWorker.register('/sw.js', { scope: '/' }).catch(() => null);
  return registration;
}

export async function requestPermission(): Promise<NotifyState> {
  const state = notifyState();
  if (state !== 'default') return state;
  await registerServiceWorker();
  return (await Notification.requestPermission()) as NotifyState;
}

function pageInFront() {
  return document.visibilityState === 'visible' && document.hasFocus();
}

/** Mostra o aviso. Devolve false quando não mostrou (sem permissão, desligado ou a aba está na frente). */
export async function showAlert(alert: Alert, opts: { force?: boolean } = {}): Promise<boolean> {
  if (notifyState() !== 'granted') return false;
  if (!opts.force && (!loadPrefs().enabled || pageInFront())) return false;
  const options: NotificationOptions = {
    body: alert.body,
    tag: alert.tag,
    icon: '/icon.svg',
    badge: '/icon.svg',
    data: { conversationId: alert.conversationId, url: `/inbox?c=${encodeURIComponent(alert.conversationId)}` },
  };
  const reg = await registerServiceWorker();
  if (reg) {
    await reg.showNotification(alert.title, options);
    return true;
  }
  // Sem service worker (navegador antigo): notificação simples, o clique traz a aba para a frente.
  const n = new Notification(alert.title, options);
  n.onclick = () => {
    window.focus();
    openConversation(alert.conversationId);
    n.close();
  };
  return true;
}

/** Abre a conversa no painel: avisa o atendimento se já estiver aberto, ou navega até ele. */
export function openConversation(id: string) {
  if (!id) return;
  requestOpenConversation(id);
  if (!window.location.pathname.startsWith('/inbox')) navigate('/inbox');
}
