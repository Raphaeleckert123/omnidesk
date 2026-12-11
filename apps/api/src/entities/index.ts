import { AuditLog } from './audit-log.entity.js';
import { Channel } from './channel.entity.js';
import { Contact } from './contact.entity.js';
import { Conversation } from './conversation.entity.js';
import { Department, DepartmentMember } from './department.entity.js';
import { Flow } from './flow.entity.js';
import { Media } from './media.entity.js';
import { Message } from './message.entity.js';
import { QuickReply } from './quick-reply.entity.js';
import { RefreshToken } from './refresh-token.entity.js';
import { Tenant } from './tenant.entity.js';
import { User } from './user.entity.js';

export { Flow, Media, AuditLog, Channel, Contact, Conversation, Department, DepartmentMember, Message, QuickReply, RefreshToken, Tenant, User };

export const ENTITIES = [
  Flow, Media, AuditLog, Channel, Contact, Conversation, Department, DepartmentMember, Message, QuickReply, RefreshToken, Tenant, User,
];
