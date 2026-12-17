import { Column, CreateDateColumn, Entity, Generated, Index, PrimaryGeneratedColumn, UpdateDateColumn } from 'typeorm';
import { encryptedJson, encryptedText } from '../common/crypto.js';

/** bot = no menu automático; queued = aguardando atendente; open = em atendimento; closed = finalizado. */
/** Estado do robô enquanto a conversa está no fluxo automático. */
export interface BotState {
  flowId: string;
  nodeId: string | null;
  /** O robô está aguardando a resposta do cliente no bloco atual. */
  waiting: boolean;
  vars: Record<string, any>;
  retries: number;
}

/** Análises da IA sobre a conversa (classificação e resumo). */
export interface AiInsights {
  intent?: string;
  sentiment?: 'positivo' | 'neutro' | 'negativo';
  urgency?: 'baixa' | 'media' | 'alta';
  tags?: string[];
  summary?: string;
  classifiedAt?: string;
  summarizedAt?: string;
}

export type ConversationStatus = 'bot' | 'queued' | 'open' | 'closed';

@Entity('conversations')
@Index(['tenantId', 'status'])
@Index(['tenantId', 'departmentId', 'status'])
@Index(['tenantId', 'assignedUserId', 'status'])
export class Conversation {
  @PrimaryGeneratedColumn('uuid') id: string;
  @Column('uuid') tenantId: string;
  /** Número sequencial usado no protocolo de atendimento. */
  @Column() @Generated('increment') number: number;
  @Index() @Column('uuid') contactId: string;
  @Column('uuid') channelId: string;
  @Column({ type: 'uuid', nullable: true }) departmentId: string | null;
  @Column({ type: 'uuid', nullable: true }) assignedUserId: string | null;
  @Column({ type: 'varchar', length: 10 }) status: ConversationStatus;
  @Column({ type: 'timestamptz', nullable: true }) queuedAt: Date | null;
  @Column({ type: 'timestamptz', nullable: true }) assignedAt: Date | null;
  @Column({ type: 'timestamptz', nullable: true }) firstResponseAt: Date | null;
  @Column({ type: 'timestamptz', nullable: true }) closedAt: Date | null;
  @Column({ type: 'timestamptz' }) lastMessageAt: Date;
  /** Última mensagem do cliente: define a janela de 24h do WhatsApp. */
  @Column({ type: 'timestamptz', nullable: true }) lastInboundAt: Date | null;
  @Column({ type: 'jsonb', nullable: true, transformer: encryptedJson }) botState: BotState | null;
  @Column({ type: 'jsonb', nullable: true, transformer: encryptedJson }) aiInsights: AiInsights | null;
  @Column({ type: 'text', nullable: true, transformer: encryptedText }) lastMessagePreview: string | null;
  /** Etiquetas do atendimento. */
  @Column({ type: 'uuid', array: true, default: () => "'{}'" }) tagIds: string[];
  /** Pesquisa de satisfação: nota 1 a 5, comentário (cifrado) e etapa em andamento ('score' | 'comment'). */
  @Column({ type: 'smallint', nullable: true }) csatScore: number | null;
  @Column({ type: 'text', nullable: true, transformer: encryptedText }) csatComment: string | null;
  @Column({ type: 'varchar', length: 10, nullable: true }) csatStep: 'score' | 'comment' | null;
  @Column({ type: 'timestamptz', nullable: true }) csatAskedAt: Date | null;
  @Column({ type: 'timestamptz', nullable: true }) csatAnsweredAt: Date | null;
  /** Conteúdo apagado (LGPD: anonimização ou prazo de guarda); a conversa fica só com os números para relatórios. */
  /** 0 normal, 1 alta, 2 urgente: urgentes furam a fila. */
  @Column({ type: 'smallint', default: 0 }) priority: number;
  @Column({ type: 'int', default: 0 }) reopenCount: number;
  /** Controle dos alertas (um por situação, para não repetir). */
  @Column({ type: 'timestamptz', nullable: true }) stalledAlertedAt: Date | null;
  @Column({ type: 'timestamptz', nullable: true }) slaAlertedAt: Date | null;
  @Column({ type: 'timestamptz', nullable: true }) purgedAt: Date | null;
  @CreateDateColumn({ type: 'timestamptz' }) createdAt: Date;
  @UpdateDateColumn({ type: 'timestamptz' }) updatedAt: Date;
}
