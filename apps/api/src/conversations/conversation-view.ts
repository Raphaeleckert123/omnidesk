import type { SelectQueryBuilder } from 'typeorm';
import { openJson, openText } from '../common/crypto.js';
import { maskDocument } from '../common/documents.js';
import type { Conversation } from '../entities/index.js';
import type { AiInsights } from '../entities/conversation.entity.js';

/** Formato de conversa enviado ao painel. */
export interface ConversationView {
  id: string;
  protocol: string;
  status: string;
  contact: { id: string; name: string; email: string | null; phone: string | null };
  /** Cliente cadastrado reconhecido (documento mascarado; o completo fica no cadastro). */
  customer: { id: string; name: string; document: string | null; tagIds: string[] } | null;
  /** Etiquetas do atendimento. */
  tagIds: string[];
  channel: { id: string; type: string; name: string };
  department: { id: string; name: string } | null;
  assignedUser: { id: string; name: string } | null;
  queuedAt: Date | null;
  assignedAt: Date | null;
  closedAt: Date | null;
  lastMessageAt: Date;
  lastMessagePreview: string | null;
  lastInboundAt: Date | null;
  aiInsights: AiInsights | null;
  csat: { score: number | null; comment: string | null; askedAt: string | null; answeredAt: string | null } | null;
  createdAt: Date;
}

export function protocolOf(c: { number: number; createdAt: Date }): string {
  const d = new Date(c.createdAt);
  const ymd = `${d.getFullYear()}${String(d.getMonth() + 1).padStart(2, '0')}${String(d.getDate()).padStart(2, '0')}`;
  return `${ymd}${String(c.number).padStart(6, '0')}`;
}

/** Adiciona os joins de contato, canal, setor e atendente. */
export function withViewJoins(qb: SelectQueryBuilder<Conversation>) {
  return qb
    .innerJoin('contacts', 'ct', 'ct.id = c.contactId')
    .innerJoin('channels', 'ch', 'ch.id = c.channelId')
    .leftJoin('departments', 'd', 'd.id = c.departmentId')
    .leftJoin('users', 'u', 'u.id = c.assignedUserId')
    .leftJoin('customers', 'cu', 'cu.id = ct.customerId')
    .addSelect(['ct.name', 'ct.email', 'ct.phone', 'ct.customerId', 'ch.type', 'ch.name', 'd.name', 'u.name', 'cu.name', 'cu.document', 'cu.tagIds']);
}

export function toView(raw: Record<string, any>): ConversationView {
  return {
    id: raw.c_id,
    protocol: protocolOf({ number: raw.c_number, createdAt: raw.c_createdAt }),
    status: raw.c_status,
    contact: { id: raw.c_contactId, name: raw.ct_name, email: raw.ct_email, phone: raw.ct_phone },
    customer: raw.ct_customerId && raw.cu_name != null ? {
      id: raw.ct_customerId, name: raw.cu_name, tagIds: pgArray(raw.cu_tagIds),
      document: raw.cu_document ? maskDocument(openText(raw.cu_document)) : null,
    } : null,
    tagIds: pgArray(raw.c_tagIds),
    channel: { id: raw.c_channelId, type: raw.ch_type, name: raw.ch_name },
    department: raw.c_departmentId ? { id: raw.c_departmentId, name: raw.d_name } : null,
    assignedUser: raw.c_assignedUserId ? { id: raw.c_assignedUserId, name: raw.u_name } : null,
    queuedAt: raw.c_queuedAt,
    assignedAt: raw.c_assignedAt,
    closedAt: raw.c_closedAt,
    lastMessageAt: raw.c_lastMessageAt,
    lastMessagePreview: raw.c_lastMessagePreview == null ? null : openText(raw.c_lastMessagePreview),
    lastInboundAt: raw.c_lastInboundAt,
    aiInsights: openJson<AiInsights>(raw.c_aiInsights),
    csat: raw.c_csatScore != null || raw.c_csatAskedAt
      ? { score: raw.c_csatScore == null ? null : Number(raw.c_csatScore), comment: raw.c_csatComment == null ? null : openText(raw.c_csatComment), askedAt: raw.c_csatAskedAt, answeredAt: raw.c_csatAnsweredAt }
      : null,
    createdAt: raw.c_createdAt,
  };
}

/** Arrays do Postgres podem vir como texto ("{a,b}") em consultas cruas. */
function pgArray(v: unknown): string[] {
  if (Array.isArray(v)) return v as string[];
  if (typeof v === 'string' && v.startsWith('{')) return v.slice(1, -1).split(',').filter(Boolean);
  return [];
}
