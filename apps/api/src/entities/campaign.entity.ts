import { Column, CreateDateColumn, Entity, Index, PrimaryGeneratedColumn, UpdateDateColumn } from 'typeorm';
import { encryptedJson, encryptedText } from '../common/crypto.js';

export type CampaignStatus = 'draft' | 'scheduled' | 'running' | 'paused' | 'done' | 'canceled';
export type CampaignRepeat = 'none' | 'daily' | 'weekly' | 'monthly';

export interface CampaignTemplate {
  name: string;
  language: string;
  /** Valor de cada {{1}}, {{2}}... do template. Aceita campos do destinatário: {{nome}}, {{telefone}}, colunas do CSV. */
  variables: string[];
}

export interface CampaignAudience {
  source: 'base' | 'csv';
  /** Base: clientes com estas etiquetas (vazio = todos com telefone). */
  tagIds?: string[];
  tagMode?: 'any' | 'all';
}

/** Disparo em massa de template do WhatsApp, único ou recorrente (rotina automática). */
@Entity('campaigns')
@Index(['status', 'nextRunAt'])
export class Campaign {
  @PrimaryGeneratedColumn('uuid') id: string;
  @Index() @Column('uuid') tenantId: string;
  @Column({ length: 80 }) name: string;
  @Column('uuid') channelId: string;
  @Column({ type: 'jsonb' }) template: CampaignTemplate;
  @Column({ type: 'jsonb' }) audience: CampaignAudience;
  @Column({ type: 'varchar', length: 10 }) status: CampaignStatus;
  @Column({ type: 'varchar', length: 8, default: 'none' }) repeat: CampaignRepeat;
  /** Próxima execução (agendada). */
  @Column({ type: 'timestamptz', nullable: true }) nextRunAt: Date | null;
  @Column({ type: 'timestamptz', nullable: true }) lastRunAt: Date | null;
  /** Número da execução atual (cada repetição é uma execução). */
  @Column({ type: 'int', default: 0 }) run: number;
  /** Envios por minuto (a Meta limita por qualidade e nível do número). */
  @Column({ type: 'int', default: 60 }) ratePerMinute: number;
  /** Etiqueta aplicada ao atendimento quando o cliente responde. */
  @Column({ type: 'uuid', nullable: true }) replyTagId: string | null;
  @Column({ type: 'uuid', nullable: true }) createdBy: string | null;
  @CreateDateColumn({ type: 'timestamptz' }) createdAt: Date;
  @UpdateDateColumn({ type: 'timestamptz' }) updatedAt: Date;
}

/** Linha da lista importada (CSV) de uma campanha. */
@Entity('campaign_list')
export class CampaignListRow {
  @PrimaryGeneratedColumn('uuid') id: string;
  @Index() @Column('uuid') campaignId: string;
  @Column({ type: 'varchar', length: 20 }) phone: string;
  /** Nome, documento e demais colunas (cifrado). */
  @Column({ type: 'jsonb', transformer: encryptedJson }) fields: Record<string, string>;
}

export type SendStatus = 'pending' | 'sending' | 'sent' | 'delivered' | 'read' | 'failed' | 'skipped';

/** Um envio de uma execução da campanha. */
@Entity('campaign_sends')
@Index(['campaignId', 'run', 'status'])
@Index(['tenantId', 'phoneKey', 'sentAt'])
export class CampaignSend {
  @PrimaryGeneratedColumn('uuid') id: string;
  @Column('uuid') tenantId: string;
  @Column('uuid') campaignId: string;
  @Column({ type: 'int' }) run: number;
  @Column({ type: 'varchar', length: 20 }) phone: string;
  @Column({ type: 'varchar', length: 20 }) phoneKey: string;
  @Column({ type: 'uuid', nullable: true }) customerId: string | null;
  /** Campos usados nas variáveis do template (cifrado). */
  @Column({ type: 'jsonb', transformer: encryptedJson }) fields: Record<string, string>;
  @Column({ type: 'varchar', length: 10 }) status: SendStatus;
  /** Texto do template como foi enviado (cifrado): mostrado ao atendente se o cliente responder. */
  @Column({ type: 'text', nullable: true, transformer: encryptedText }) body: string | null;
  @Column({ type: 'varchar', length: 200, nullable: true }) error: string | null;
  @Index() @Column({ type: 'varchar', length: 120, nullable: true }) wamid: string | null;
  @Column({ type: 'timestamptz', nullable: true }) sentAt: Date | null;
  /** Quando o cliente respondeu (primeira mensagem depois do envio). */
  @Column({ type: 'timestamptz', nullable: true }) repliedAt: Date | null;
  @CreateDateColumn({ type: 'timestamptz' }) createdAt: Date;
}
