/**
 * Regras de quando avisar o atendente com uma notificação do navegador.
 * Função pura (sem DOM), para ser testada sozinha: recebe o estado anterior da conversa e o novo
 * evento em tempo real, e devolve o aviso a mostrar, ou null.
 */

/** Campos do evento 'conversation' usados aqui (subconjunto de ConversationView). */
export interface ConversationEvent {
  id: string;
  status: 'bot' | 'queued' | 'open' | 'closed';
  contact?: { name: string } | null;
  department?: { name: string } | null;
  assignedUser?: { id: string } | null;
  queuedAt?: string | null;
  lastInboundAt?: string | null;
  lastMessagePreview?: string | null;
  /** Aviso enviado a colegas do setor quando a conversa sai da fila: só tem id e status. */
  removed?: boolean;
}

/** O que guardamos de cada conversa entre um evento e outro. */
export interface ConversationSnapshot {
  status: ConversationEvent['status'];
  assignedUserId: string | null;
  queuedAt: string | null;
  lastInboundAt: string | null;
}

export interface NotifyPrefs {
  /** Avisar quando uma conversa nova entra na fila do meu setor. */
  queue: boolean;
  /** Avisar quando uma conversa é atribuída a mim e quando o cliente escreve nela. */
  messages: boolean;
  /** Mostrar o texto da mensagem no aviso (aparece na tela de bloqueio do computador ou celular). */
  preview: boolean;
}

export const DEFAULT_PREFS: NotifyPrefs = { queue: true, messages: true, preview: true };

export interface Alert {
  kind: 'queue' | 'assigned' | 'message';
  title: string;
  body: string;
  /** Um aviso por conversa: um novo substitui o anterior em vez de empilhar. */
  tag: string;
  conversationId: string;
}

export function snapshot(ev: ConversationEvent, prev?: ConversationSnapshot): ConversationSnapshot {
  if (ev.removed) return { ...(prev ?? { assignedUserId: null, queuedAt: null, lastInboundAt: null }), status: ev.status };
  return {
    status: ev.status,
    assignedUserId: ev.assignedUser?.id ?? null,
    queuedAt: ev.queuedAt ?? null,
    lastInboundAt: ev.lastInboundAt ?? null,
  };
}

/** Só conta o que aconteceu depois de o painel abrir: nada de avisar sobre conversas antigas. */
function isNew(at: string | null | undefined, before: string | null | undefined, since: number) {
  if (!at || at === before) return false;
  const t = Date.parse(at);
  return Number.isFinite(t) && t > since;
}

function clip(text: string, max = 140) {
  const t = text.replace(/\s+/g, ' ').trim();
  return t.length > max ? `${t.slice(0, max - 1)}…` : t;
}

export function decide(
  prev: ConversationSnapshot | undefined,
  ev: ConversationEvent,
  meId: string,
  since: number,
  prefs: NotifyPrefs = DEFAULT_PREFS,
  /** Conversas que o próprio atendente acabou de assumir ou abrir: não precisa avisar ele mesmo. */
  selfAssigned: ReadonlySet<string> = new Set(),
): Alert | null {
  if (ev.removed || !ev.contact) return null;
  const name = ev.contact.name || 'Cliente';
  const preview = prefs.preview && ev.lastMessagePreview ? clip(ev.lastMessagePreview) : '';
  const base = { tag: `conv-${ev.id}`, conversationId: ev.id };
  const mine = ev.assignedUser?.id === meId;

  if (prefs.messages && mine && ev.status === 'open' && prev?.assignedUserId !== meId && !selfAssigned.has(ev.id)) {
    // Ao abrir o painel ainda não conhecemos as conversas: só avisa se a atribuição veio de mensagem nova.
    if (prev || isNew(ev.lastInboundAt, null, since)) {
      return { ...base, kind: 'assigned', title: `Conversa atribuída a você: ${name}`, body: preview || 'Abra o OmniDesk para responder.' };
    }
  }
  if (prefs.messages && mine && ev.status !== 'closed' && isNew(ev.lastInboundAt, prev?.lastInboundAt, since)) {
    return { ...base, kind: 'message', title: `Nova mensagem de ${name}`, body: preview || 'Abra o OmniDesk para ver.' };
  }
  if (prefs.queue && ev.status === 'queued' && !ev.assignedUser && isNew(ev.queuedAt, prev?.queuedAt, since)) {
    const where = ev.department?.name ? ` · ${ev.department.name}` : '';
    return { ...base, kind: 'queue', title: 'Nova conversa na fila', body: `${name}${where}` };
  }
  return null;
}
