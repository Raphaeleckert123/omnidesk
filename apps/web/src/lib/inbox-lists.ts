import type { ConversationView } from './types';

/**
 * Listas da tela de atendimentos (Meus, Fila, Todos) atualizadas pelo próprio aviso em tempo real, sem pedir tudo de
 * novo ao servidor a cada mensagem. Regras puras, testadas em tests/notificacoes.test.mjs.
 */
export type ListName = 'mine' | 'queue' | 'all';
export type Lists = Record<ListName, ConversationView[]>;
export type ConversationEvent = Partial<ConversationView> & { id: string; status: ConversationView['status']; removed?: boolean };

const SERVER_MAX = 200; // o servidor devolve no máximo 200 por lista

const recent = (a: ConversationView, b: ConversationView) => Date.parse(b.lastMessageAt) - Date.parse(a.lastMessageAt);
const waiting = (a: ConversationView, b: ConversationView) => b.priority - a.priority || Date.parse(a.queuedAt ?? '') - Date.parse(b.queuedAt ?? '');

/** Aplica o aviso. `null` = não dá para saber só pelo aviso: peça as listas ao servidor. */
export function applyConversation(lists: Lists, ev: ConversationEvent, me: string, supervisor: boolean): Lists | null {
  const had = (l: ListName) => lists[l].some((c) => c.id === ev.id);
  // Lista cheia perdeu um item: existe mais gente no servidor para entrar no lugar.
  const full = (l: ListName, stays: boolean) => had(l) && !stays && lists[l].length >= SERVER_MAX;
  const c = ev.removed ? null : (ev as ConversationView);
  // Era minha e voltou para uma fila: só o servidor sabe se atendo esse setor.
  if (c?.status === 'queued' && !supervisor && had('mine')) return null;
  const goes: Record<ListName, boolean> = {
    mine: c?.status === 'open' && c.assignedUser?.id === me,
    queue: c?.status === 'queued',
    all: supervisor && !!c && c.status !== 'closed',
  };
  const names: ListName[] = ['mine', 'queue', 'all'];
  if (names.some((l) => full(l, goes[l]))) return null;
  if (names.every((l) => !goes[l] && !had(l))) return lists;
  const put = (l: ListName, order: typeof recent) => {
    if (!goes[l]) return had(l) ? lists[l].filter((x) => x.id !== ev.id) : lists[l];
    return [...lists[l].filter((x) => x.id !== ev.id), c!].sort(order).slice(0, SERVER_MAX);
  };
  return { mine: put('mine', recent), queue: put('queue', waiting), all: put('all', recent) };
}
