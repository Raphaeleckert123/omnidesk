import { Column, CreateDateColumn, Entity, Index, PrimaryGeneratedColumn, UpdateDateColumn } from 'typeorm';
import { encryptedJson, encryptedText } from '../common/crypto.js';

/** Permissões de uma chave da API pública. */
export const API_SCOPES = ['conversations:read', 'conversations:write', 'customers:read', 'customers:write'] as const;
export type ApiScope = (typeof API_SCOPES)[number];

/** Eventos que podem ser enviados aos webhooks de saída. */
export const WEBHOOK_EVENTS = [
  'conversation.created', 'conversation.queued', 'conversation.assigned', 'conversation.closed', 'conversation.rated',
  'message.received', 'message.sent',
] as const;
export type WebhookEvent = (typeof WEBHOOK_EVENTS)[number] | 'ping';

/** Chave da API pública (integrações com CRM/ERP). Só o hash fica guardado; a chave aparece uma vez, ao criar. */
@Entity('api_keys')
export class ApiKey {
  @PrimaryGeneratedColumn('uuid') id: string;
  @Index() @Column('uuid') tenantId: string;
  @Column({ length: 80 }) name: string;
  /** Começo da chave, para reconhecer qual é (ex.: odk_a1b2c3d4). */
  @Column({ length: 16 }) prefix: string;
  @Index({ unique: true }) @Column({ length: 64 }) keyHash: string;
  @Column({ type: 'text', array: true, default: () => "'{}'" }) scopes: string[];
  /** IPs ou faixas que podem usar a chave (vazio = qualquer um dentro da rede permitida do painel). */
  @Column({ type: 'text', array: true, default: () => "'{}'" }) allowedIps: string[];
  @Column({ type: 'uuid' }) createdBy: string;
  @Column({ type: 'timestamptz', nullable: true }) lastUsedAt: Date | null;
  @Column({ type: 'timestamptz', nullable: true }) revokedAt: Date | null;
  /** Validade da chave (vazio = sem validade, só chaves antigas ou criadas com 0 dias). */
  @Column({ type: 'timestamptz', nullable: true }) expiresAt: Date | null;
  @CreateDateColumn({ type: 'timestamptz' }) createdAt: Date;
}

/** Webhook de saída: o OmniDesk avisa um sistema externo quando algo acontece. */
@Entity('webhooks')
export class Webhook {
  @PrimaryGeneratedColumn('uuid') id: string;
  @Index() @Column('uuid') tenantId: string;
  @Column({ length: 80 }) name: string;
  @Column({ length: 500 }) url: string;
  @Column({ type: 'text', array: true, default: () => "'{}'" }) events: string[];
  /** Segredo da assinatura HMAC (cifrado). */
  @Column({ type: 'text', transformer: encryptedText }) secret: string;
  @Column({ default: true }) active: boolean;
  /** Falhas seguidas; muitas desligam o webhook. */
  @Column({ type: 'int', default: 0 }) failures: number;
  @Column({ type: 'int', nullable: true }) lastStatus: number | null;
  @Column({ type: 'varchar', length: 200, nullable: true }) lastError: string | null;
  @Column({ type: 'timestamptz', nullable: true }) lastDeliveryAt: Date | null;
  @Column({ type: 'uuid' }) createdBy: string;
  @CreateDateColumn({ type: 'timestamptz' }) createdAt: Date;
  @UpdateDateColumn({ type: 'timestamptz' }) updatedAt: Date;
}

export type DeliveryStatus = 'pending' | 'sending' | 'done' | 'failed';

/** Fila de entregas dos webhooks (sobrevive a reinícios; com novas tentativas). */
@Entity('webhook_deliveries')
@Index(['status', 'nextAttemptAt'])
export class WebhookDelivery {
  @PrimaryGeneratedColumn('uuid') id: string;
  @Column('uuid') tenantId: string;
  @Index() @Column('uuid') webhookId: string;
  @Column({ length: 40 }) event: string;
  /** Corpo enviado (cifrado: pode ter dados pessoais). */
  @Column({ type: 'jsonb', transformer: encryptedJson }) payload: Record<string, unknown>;
  @Column({ type: 'varchar', length: 10 }) status: DeliveryStatus;
  @Column({ type: 'int', default: 0 }) attempts: number;
  @Column({ type: 'timestamptz' }) nextAttemptAt: Date;
  @Column({ type: 'int', nullable: true }) lastStatus: number | null;
  @Column({ type: 'varchar', length: 200, nullable: true }) lastError: string | null;
  @Column({ type: 'int', nullable: true }) durationMs: number | null;
  @Column({ type: 'timestamptz', nullable: true }) deliveredAt: Date | null;
  @CreateDateColumn({ type: 'timestamptz' }) createdAt: Date;
}
