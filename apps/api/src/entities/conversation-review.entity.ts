import { Column, Entity, Index, PrimaryGeneratedColumn, UpdateDateColumn } from 'typeorm';
import { encryptedJson } from '../common/crypto.js';

/** Critérios da avaliação do atendente (notas de 1 a 5). */
export const REVIEW_CRITERIA = ['cordialidade', 'clareza', 'empatia', 'resolucao', 'agilidade', 'procedimentos'] as const;
export type ReviewCriterion = (typeof REVIEW_CRITERIA)[number];

export interface ReviewDetails {
  /** Comentário curto por critério. */
  comments: Partial<Record<ReviewCriterion, string>>;
  summary: string;
  strengths: string[];
  improvements: string[];
  /** Alertas graves (ex.: promessa indevida, linguagem inadequada, dado sensível pedido sem necessidade). */
  alerts: string[];
}

/** Avaliação de um atendimento sob o ponto de vista do atendente, feita pela IA. Uma por conversa (refeita substitui). */
@Entity('conversation_reviews')
@Index(['tenantId', 'agentUserId', 'createdAt'])
export class ConversationReview {
  @PrimaryGeneratedColumn('uuid') id: string;
  @Column('uuid') tenantId: string;
  @Index({ unique: true }) @Column('uuid') conversationId: string;
  @Column('uuid') agentUserId: string;
  /** 0 a 100. */
  @Column({ type: 'smallint' }) score: number;
  /** Só números (para médias no painel). Os textos ficam em `details`, cifrados. */
  @Column({ type: 'jsonb' }) scores: Record<ReviewCriterion, number>;
  @Column({ type: 'text', transformer: encryptedJson }) details: ReviewDetails;
  /** Tempos medidos (segundos): 1ª resposta, resposta média, maior espera do cliente. */
  @Column({ type: 'jsonb', nullable: true }) timing: { firstResponse: number | null; avgResponse: number | null; longestWait: number | null } | null;
  @Column({ type: 'varchar', length: 120 }) model: string;
  @Column({ type: 'timestamptz' }) createdAt: Date;
  @UpdateDateColumn({ type: 'timestamptz' }) updatedAt: Date;
}
