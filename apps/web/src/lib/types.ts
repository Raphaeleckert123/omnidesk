export type Role = 'admin' | 'supervisor' | 'agent';

export interface Me {
  id: string; tenantId: string; name: string; email: string; role: Role;
  totpEnabled: boolean; agentStatus: 'available' | 'paused'; tenantName?: string;
  /** Permissões efetivas (perfil + ajustes do administrador). */
  permissions?: string[];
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
  csat: { score: number | null; comment: string | null; askedAt: string | null; answeredAt: string | null } | null;
  /** Cliente cadastrado vinculado ao contato (documento mascarado para atendentes). */
  customer: { id: string; name: string; document: string | null; tagIds: string[] } | null;
  /** Etiquetas do atendimento. */
  tagIds: string[];
  /** 0 normal, 1 alta, 2 urgente. */
  priority: number;
  reopenCount: number;
  sla: { firstResponseDueAt: string | null; resolutionDueAt: string | null; breached: boolean } | null;
}

export const PRIORITY_LABEL = ['Normal', 'Alta', 'Urgente'];

export interface ConversationEventRow {
  id: string; type: 'accepted' | 'transferred' | 'closed' | 'reopened' | 'priority' | 'sla_breached' | 'stalled';
  userName: string | null; detail: Record<string, any> | null; createdAt: string;
}

export interface AiInsights {
  intent?: string; sentiment?: 'positivo' | 'neutro' | 'negativo'; urgency?: 'baixa' | 'media' | 'alta'; tags?: string[];
  summary?: string; classifiedAt?: string; summarizedAt?: string;
}

/** Transcrição automática de um áudio (mensagem de voz ou gravação de ligação). */
export interface MediaTranscript { status: 'pending' | 'done' | 'failed'; text: string | null; error: string | null }

/** Avaliação do atendente feita pela IA (0 a 100; critérios de 1 a 5). */
export interface ConversationReview {
  id: string; conversationId: string; agentUserId: string; score: number; scores: Record<string, number>; model: string; createdAt: string;
  timing: { firstResponse: number | null; avgResponse: number | null; longestWait: number | null } | null;
  details: { comments?: Record<string, string>; summary?: string; strengths?: string[]; improvements?: string[]; alerts?: string[] };
  criteria: { key: string; label: string; score: number; comment: string }[];
  agentName?: string; protocol?: string | null;
}

export interface Message {
  id: string;
  conversationId: string;
  senderType: 'contact' | 'agent' | 'bot' | 'system';
  type: 'text' | 'image' | 'audio' | 'video' | 'document' | 'template' | 'call';
  media: { id: string; fileName: string; mimeType: string; size: number; url: string; transcript?: MediaTranscript } | null;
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
  slaFirstResponseMin: number | null; slaResolutionMin: number | null; stalledMin: number | null;
  /** Habilidade de cada membro na fila de telefone (1 a 10). */
  voiceSkills?: Record<string, number>;
}

export const CHANNEL_LABEL: Record<string, string> = { whatsapp: 'WhatsApp', webchat: 'Webchat', voice: 'Telefone', telegram: 'Telegram', instagram: 'Instagram', messenger: 'Messenger', email: 'E-mail' };

// ---------------- PABX (telefone) ----------------
export type VoiceAgentStatus = 'offline' | 'available' | 'paused' | 'ringing' | 'oncall' | 'wrapup';
export const VOICE_STATUS_LABEL: Record<VoiceAgentStatus, string> = {
  offline: 'Fora do telefone', available: 'Disponível', paused: 'Em pausa', ringing: 'Tocando', oncall: 'Em ligação', wrapup: 'Pós-atendimento',
};

export interface VoiceCallView {
  id: string; conversationId: string; from: string; contactName: string;
  status: 'ivr' | 'queued' | 'ringing' | 'dialing' | 'answered' | 'completed' | 'abandoned' | 'unanswered' | 'closed_hours' | 'failed';
  /** in = recebida; out = ligação feita pelo atendente (from = número do cliente). */
  direction: 'in' | 'out';
  departmentId: string | null; departmentName: string; agentId: string | null; agentName?: string;
  startedAt: number; queuedAt: number | null; answeredAt: number | null; held: boolean; transfers: number;
  /** Ligação feita: número da empresa que o cliente vê (vazio = o da operadora). */
  shown?: string;
}

export interface VoiceMe {
  enabled: boolean; connected: boolean; status: VoiceAgentStatus; since: number | null; reason: string; call: VoiceCallView | null;
  /** Onde o ramal toca: neste navegador ou no telefone de mesa/ATA. */
  device: 'web' | 'desk';
  /** Ligação que este usuário está monitorando agora. */
  monitoring: { callId: string; mode: MonitorMode; contactName: string; agentName: string; connected: boolean } | null;
}

export type MonitorMode = 'listen' | 'whisper' | 'barge';
export const MONITOR_LABEL: Record<MonitorMode, string> = { listen: 'Ouvir', whisper: 'Sussurrar', barge: 'Entrar' };

export interface Extension { userId: string; name: string; number: string; online: boolean }

export interface VoiceBoard {
  enabled: boolean; connected: boolean;
  agents: { userId: string; name: string; status: VoiceAgentStatus; since: number | null; reason: string; callId: string | null; departmentIds: string[]; queueIds: string[]; answeredToday: number }[];
  queues: {
    queueId: string; departmentId: string; name: string; waiting: number; callbacks: number; longestWaitSeconds: number; agentsAvailable: number;
    agentsBusy: number; agentsPaused: number; agentsOnline: number; oldestQueuedAt: number | null;
    slaSeconds: number; slaTarget: number; alertWaitSeconds: number | null;
    today: { answered: number; abandoned: number; serviceLevel: number | null };
  }[];
  calls: (VoiceCallView & { agentName: string; queueId: string | null; callback: boolean; monitors: { userId: string; name: string; mode: MonitorMode }[] })[];
  today: {
    received: number; answered: number; abandoned: number; averageWaitSeconds: number; averageTalkSeconds: number; serviceLevel: number | null;
    slaSeconds: number; outbound: number; outboundConnected: number; averageOutboundTalkSeconds: number;
  };
}

export interface VoiceQueueRow {
  id: string; departmentId: string; departmentName: string; name: string; main: boolean;
  strategy: 'skill' | 'longest_idle' | 'round_robin' | 'fewest_calls' | 'ring_all'; membership: 'department' | 'custom';
  ringSeconds: number | null; wrapUpSeconds: number | null; maxWaitSeconds: number | null; maxWaiting: number | null;
  tierDelaySeconds: number; agingSeconds: number; stickySeconds: number; announceSeconds: number; callback: boolean;
  survey: boolean; slaSeconds: number | null; slaTarget: number; alertWaitSeconds: number | null;
  hours: { enabled: boolean; timezone: string; days: Record<string, { start: string; end: string }[]>; holidays: string[]; offHoursMessage: string } | null;
  overflow: Partial<Record<'timeout' | 'full' | 'empty' | 'closed', { type: 'queue'; queueId: string } | { type: 'announce' }>>;
  prompts: Record<string, string>;
  members: { userId: string; level: number; skill: number; hours: VoiceQueueRow['hours'] }[];
}

export interface VoiceCallbackRow {
  id: string; queueId: string; number: string; contactName: string; status: 'pending' | 'calling' | 'done' | 'failed' | 'cancelled';
  attempts: number; requestedAt: string; doneAt: string | null; result: string | null;
}

export interface VoiceCallRow {
  id: string; conversationId: string; direction: 'in' | 'out'; fromNumber: string; toNumber: string; departmentId: string | null; agentUserId: string | null;
  status: string; startedAt: string; answeredAt: string | null; endedAt: string | null;
  waitSeconds: number | null; talkSeconds: number | null; transfers: number; recordingMediaId: string | null; hangupCause: string | null;
  rating: number | null; mos: number | null; holdSeconds: number;
}

export interface UserRow {
  id: string; name: string; email?: string; role?: Role; active?: boolean; maxConcurrent?: number;
  agentStatus: 'available' | 'paused'; totpEnabled?: boolean; remoteAccess?: boolean; online: boolean; openConversations?: number; departmentIds: string[];
  permissions?: string[];
}

export interface PermissionInfo { key: string; label: string; roles: Role[] }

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

/** Ligação entre ramais (histórico; gravação por link assinado e temporário). */
export const INTERNAL_CALL_LABEL: Record<InternalCallRow['status'], string> = {
  ringing: 'Tocando', answered: 'Em ligação', completed: 'Atendida', unanswered: 'Não atendida', busy: 'Ocupado', failed: 'Não completada',
};
export interface InternalCallRow {
  id: string;
  status: 'ringing' | 'answered' | 'completed' | 'unanswered' | 'busy' | 'failed';
  fromExt: string; toExt: string; fromUserId: string; toUserId: string; fromName: string; toName: string;
  startedAt: string; answeredAt: string | null; endedAt: string | null; talkSeconds: number | null; hangupCause: string | null;
  recording: { id: string; fileName: string; mimeType: string; size: number; url: string } | null;
}

export type TagScope = 'conversation' | 'customer';
export interface Tag { id: string; name: string; color: string; scope: TagScope }

export interface Customer {
  id: string; name: string; phone: string | null; document: string | null; hasDocument: boolean; tagIds: string[]; optOut: boolean;
  customFields?: Record<string, string | number>;
  conversations?: number; lastConversationAt?: string | null; createdAt: string; updatedAt: string;
  contacts?: { id: string; channelType: string; name: string; phone: string | null; email: string | null }[];
}

export interface CustomFieldDef { id: string; key: string; label: string; type: 'text' | 'number' | 'date' | 'select'; options: string[] }
export type TimelineEvent =
  | { type: 'conversation'; at: string; conversationId: string; number: number; status: string; channelType: string; closedAt: string | null }
  | { type: 'record'; at: string; action: string };

export type CampaignStatus = 'draft' | 'scheduled' | 'running' | 'paused' | 'done' | 'canceled';
export type CampaignRepeat = 'none' | 'daily' | 'weekly' | 'monthly';
export interface Campaign {
  id: string; name: string; channelId: string;
  template: { name: string; language: string; variables: string[] };
  audience: { source: 'base' | 'csv'; tagIds?: string[]; tagMode?: 'any' | 'all' };
  status: CampaignStatus; repeat: CampaignRepeat; nextRunAt: string | null; lastRunAt: string | null; run: number;
  ratePerMinute: number; replyTagId: string | null; createdAt: string; updatedAt: string;
  stats: Partial<Record<'total' | 'replied' | 'pending' | 'sending' | 'sent' | 'delivered' | 'read' | 'failed' | 'skipped', number>>;
  listSize?: number | null;
}
export const CAMPAIGN_STATUS_LABEL: Record<CampaignStatus, string> = {
  draft: 'Rascunho', scheduled: 'Agendada', running: 'Enviando', paused: 'Pausada', done: 'Concluída', canceled: 'Cancelada',
};
export const REPEAT_LABEL: Record<CampaignRepeat, string> = { none: 'Uma vez', daily: 'Todo dia', weekly: 'Toda semana', monthly: 'Todo mês' };

export interface Supplier {
  id: string; name: string; tradeName: string | null; document: string | null; hasDocument: boolean; phone: string | null; email: string | null;
  contactName: string | null; category: string | null; address: string | null; notes: string | null; active: boolean; createdAt: string; updatedAt: string;
}

export type AutomationTrigger = 'sla_breached' | 'stalled' | 'closed' | 'reopened';
export type AutomationAction =
  | { type: 'set_priority'; priority: 0 | 1 | 2 }
  | { type: 'transfer'; departmentId: string }
  | { type: 'notify' | 'note' | 'send_message'; text: string };
export interface AutomationRule {
  id: string; name: string; enabled: boolean; trigger: AutomationTrigger;
  conditions: { departmentId?: string; minPriority?: number }; actions: AutomationAction[];
}
export interface AutomationRun {
  id: string; ruleId: string; ruleName: string; conversationId: string; trigger: AutomationTrigger;
  status: 'ok' | 'retrying' | 'failed'; attempts: number; progress: number; error: string | null; createdAt: string;
}
