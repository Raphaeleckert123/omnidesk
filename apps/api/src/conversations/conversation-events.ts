import { EventEmitter } from 'node:events';
import type { ConversationEventType } from '../entities/conversation-event.entity.js';

/**
 * Barramento interno dos eventos de atendimento (encerrado, SLA estourado, parado...). Quem registra o evento avisa aqui;
 * quem quer reagir (as automações) escuta. Assim as duas pontas não dependem uma da outra.
 */
export interface ConversationEventNotice { type: ConversationEventType; tenantId: string; conversationId: string; detail: Record<string, unknown> | null }

const bus = new EventEmitter();
bus.setMaxListeners(20);

export const announceConversationEvent = (n: ConversationEventNotice) => { bus.emit('event', n); };
export const onConversationEvent = (fn: (n: ConversationEventNotice) => void) => { bus.on('event', fn); return () => bus.off('event', fn); };
