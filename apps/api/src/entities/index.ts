import { AiUsage } from './ai-usage.entity.js';
import { CustomFieldDef } from './custom-field.entity.js';
import { WhatsAppCall } from './whatsapp-call.entity.js';
import { Supplier } from './supplier.entity.js';
import { ConversationEvent } from './conversation-event.entity.js';
import { ConversationReview } from './conversation-review.entity.js';
import { AuditLog } from './audit-log.entity.js';
import { BackupRun, BackupSettings } from './backup-run.entity.js';
import { Channel } from './channel.entity.js';
import { Contact } from './contact.entity.js';
import { Conversation } from './conversation.entity.js';
import { Department, DepartmentMember } from './department.entity.js';
import { Flow } from './flow.entity.js';
import { KnowledgeArticle } from './knowledge-article.entity.js';
import { UnansweredQuestion } from './unanswered-question.entity.js';
import { Incident, IncidentSubscriber } from './incident.entity.js';
import { Media } from './media.entity.js';
import { Message } from './message.entity.js';
import { QuickReply } from './quick-reply.entity.js';
import { RefreshToken } from './refresh-token.entity.js';
import { Tenant } from './tenant.entity.js';
import { User } from './user.entity.js';
import { VoiceCall } from './voice-call.entity.js';
import { VoiceQueue, VoiceQueueMember } from './voice-queue.entity.js';
import { VoiceAgentEvent, VoiceQueueEntry } from './voice-metrics.entity.js';
import { VoiceCallback } from './voice-callback.entity.js';
import { InternalCall } from './internal-call.entity.js';
import { Tag } from './tag.entity.js';
import { Customer } from './customer.entity.js';
import { AutomationRule, AutomationRun } from './automation.entity.js';
import { Campaign, CampaignListRow, CampaignSend } from './campaign.entity.js';
import { ApiKey, Webhook, WebhookDelivery } from './integration.entity.js';

export { AiUsage, BackupRun, BackupSettings, KnowledgeArticle, UnansweredQuestion, Incident, IncidentSubscriber, Flow, Media, AuditLog, Channel, Contact, Conversation, Department, DepartmentMember, Message, QuickReply, RefreshToken, Tenant, User, VoiceCall, InternalCall, Tag, Customer, Campaign, CampaignListRow, CampaignSend, ConversationReview, ConversationEvent, Supplier, CustomFieldDef, WhatsAppCall, ApiKey, Webhook, WebhookDelivery, VoiceQueue, VoiceQueueMember, VoiceCallback, VoiceQueueEntry, VoiceAgentEvent };

export const ENTITIES = [
  AiUsage, BackupRun, BackupSettings, KnowledgeArticle, UnansweredQuestion, Incident, IncidentSubscriber, Flow, Media, AuditLog, Channel, Contact, Conversation, Department, DepartmentMember, Message, QuickReply, RefreshToken, Tenant, User, VoiceCall, InternalCall, Tag, Customer, AutomationRule, AutomationRun, Campaign, CampaignListRow, CampaignSend, ConversationReview, ConversationEvent, Supplier, CustomFieldDef, WhatsAppCall, ApiKey, Webhook, WebhookDelivery, VoiceQueue, VoiceQueueMember, VoiceCallback, VoiceQueueEntry, VoiceAgentEvent,
];
