import { Column, CreateDateColumn, Entity, Index, PrimaryGeneratedColumn } from 'typeorm';
import { encryptedText } from '../common/crypto.js';

/**
 * Pergunta de cliente que a IA não soube responder (nada na base de conhecimento). Perguntas iguais são agrupadas
 * e contadas; a equipe responde (vira artigo da base) ou ignora. O texto fica cifrado e com dados sensíveis mascarados.
 */
@Entity('unanswered_questions')
@Index('UQ_unanswered_tenant_key', ['tenantId', 'key'], { unique: true })
@Index('IDX_unanswered_tenant_status', ['tenantId', 'status', 'lastAskedAt'])
export class UnansweredQuestion {
  @PrimaryGeneratedColumn('uuid') id: string;
  @Column('uuid') tenantId: string;
  /** Impressão digital da pergunta (sem acento, minúscula): agrupa perguntas iguais. */
  @Column({ length: 40 }) key: string;
  @Column({ type: 'text', transformer: encryptedText }) question: string;
  @Column({ type: 'int', default: 1 }) count: number;
  /** open = a responder; answered = virou artigo; ignored = descartada. */
  @Column({ length: 10, default: 'open' }) status: 'open' | 'answered' | 'ignored';
  @Column({ type: 'uuid', nullable: true }) lastConversationId: string | null;
  @Column({ type: 'uuid', nullable: true }) articleId: string | null;
  @Column({ type: 'uuid', nullable: true }) resolvedBy: string | null;
  @Column({ type: 'timestamptz', nullable: true }) resolvedAt: Date | null;
  @CreateDateColumn({ type: 'timestamptz' }) firstAskedAt: Date;
  @Column({ type: 'timestamptz', default: () => 'now()' }) lastAskedAt: Date;
}
