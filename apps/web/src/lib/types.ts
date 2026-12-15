export type Role = 'admin' | 'supervisor' | 'agent';

export interface Me {
  id: string; tenantId: string; name: string; email: string; role: Role;
  totpEnabled: boolean; agentStatus: 'available' | 'paused'; tenantName?: string;
}

export interface ConversationView {
  id: string;
  protocol: string;
  status: 'bot' | 'queued' | 'open' | 'closed';
  contact: { id: string; name: string; email: string | null; phone: string | null };
  channel: { id: string; type: string; name: string };
  department: { id: string; name: string } | null;
  assignedUser: { id: string; name: string } | null;
  queuedAt: string | null;
  assignedAt: string | null;
  closedAt: string | null;
  lastMessageAt: string;
  lastMessagePreview: string | null;
  lastInboundAt: string | null;
  createdAt: string;
  aiInsights: AiInsights | null;
}

export interface AiInsights {
  intent?: string; sentiment?: 'positivo' | 'neutro' | 'negativo'; urgency?: 'baixa' | 'media' | 'alta'; tags?: string[];
  summary?: string; classifiedAt?: string; summarizedAt?: string;
}

export interface Message {
  id: string;
  conversationId: string;
  senderType: 'contact' | 'agent' | 'bot' | 'system';
  type: 'text' | 'image' | 'audio' | 'video' | 'document' | 'template';
  media: { id: string; fileName: string; mimeType: string; size: number; url: string } | null;
  meta: { name?: string; language?: string; variables?: string[]; ai?: boolean; action?: string; sources?: string[] } | null;
  senderUserId: string | null;
  senderName: string | null;
  body: string;
  internal: boolean;
  deliveryStatus: string;
  createdAt: string;
}

export interface Department {
  id: string; name: string; description: string | null; distribution: 'round_robin' | 'least_busy' | 'manual';
  position: number; memberIds: string[];
}

export interface UserRow {
  id: string; name: string; email?: string; role?: Role; active?: boolean; maxConcurrent?: number;
  agentStatus: 'available' | 'paused'; totpEnabled?: boolean; remoteAccess?: boolean; online: boolean; openConversations?: number; departmentIds: string[];
}

export interface QuickReply { id: string; shortcut: string; body: string }

export const isSupervisor = (r?: Role) => r === 'admin' || r === 'supervisor';
export const ROLE_LABEL: Record<Role, string> = { admin: 'Administrador', supervisor: 'Supervisor', agent: 'Atendente' };
export const STATUS_LABEL: Record<ConversationView['status'], string> = {
  bot: 'No menu automático', queued: 'Na fila', open: 'Em atendimento', closed: 'Finalizado',
};

export interface WaTemplate {
  name: string; language: string; status: string; category: string;
  components: { type: string; format?: string; text?: string }[];
}

export function templateBody(t: WaTemplate) {
  return t.components.find((c) => c.type === 'BODY')?.text ?? '';
}

export function templateVarCount(t: WaTemplate) {
  const nums = [...templateBody(t).matchAll(/\{\{(\d+)\}\}/g)].map((m) => Number(m[1]));
  return nums.length ? Math.max(...nums) : 0;
}

export const WHATSAPP_WINDOW_MS = 24 * 3600_000;
