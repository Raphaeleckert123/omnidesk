import type { ConversationView } from '../conversations/conversation-view.js';
import type { MessageView } from '../conversations/messaging.service.js';

/** Formato público (API v1 e webhooks) de um atendimento. Estável: só acrescentar campos. */
export function publicConversation(v: ConversationView) {
  return {
    id: v.id,
    protocol: v.protocol,
    status: v.status,
    channel: v.channel,
    contact: v.contact,
    customer: v.customer ? { id: v.customer.id, name: v.customer.name } : null,
    department: v.department,
    agent: v.assignedUser,
    tagIds: v.tagIds,
    createdAt: v.createdAt,
    queuedAt: v.queuedAt,
    assignedAt: v.assignedAt,
    closedAt: v.closedAt,
    lastMessageAt: v.lastMessageAt,
    csat: v.csat?.score != null ? { score: v.csat.score, comment: v.csat.comment, answeredAt: v.csat.answeredAt } : null,
    summary: v.aiInsights?.summary ?? null,
  };
}

/** Formato público de uma mensagem (notas internas nunca saem). */
export function publicMessage(m: MessageView) {
  return {
    id: m.id,
    conversationId: m.conversationId,
    direction: m.senderType === 'contact' ? 'in' : 'out',
    sender: m.senderType === 'contact' ? 'contact' : m.senderType === 'agent' ? 'agent' : m.senderType === 'bot' ? 'bot' : 'system',
    senderName: m.senderType === 'contact' ? null : m.senderName,
    type: m.type,
    text: m.body || null,
    attachment: m.media ? {
      fileName: m.media.fileName, mimeType: m.media.mimeType, size: m.media.size, url: m.media.url,
      transcript: m.media.transcript?.status === 'done' ? m.media.transcript.text : null,
    } : null,
    deliveryStatus: m.deliveryStatus,
    createdAt: m.createdAt,
  };
}
