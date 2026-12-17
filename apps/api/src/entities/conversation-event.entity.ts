import { Column, CreateDateColumn, Entity, Index, PrimaryGeneratedColumn } from 'typeorm';

export type ConversationEventType = 'accepted' | 'transferred' | 'closed' | 'reopened' | 'priority' | 'sla_breached' | 'stalled';

/** Histórico de movimentações de um atendimento (quem fez o quê e quando). */
@Entity('conversation_events')
@Index(['conversationId', 'createdAt'])
export class ConversationEvent {
  @PrimaryGeneratedColumn('uuid') id: string;
  @Index() @Column('uuid') tenantId: string;
  @Column('uuid') conversationId: string;
  @Column({ type: 'varchar', length: 16 }) type: ConversationEventType;
  /** Quem fez (nulo = sistema). */
  @Column({ type: 'uuid', nullable: true }) userId: string | null;
  @Column({ type: 'varchar', length: 120, nullable: true }) userName: string | null;
  @Column({ type: 'jsonb', nullable: true }) detail: Record<string, unknown> | null;
  @CreateDateColumn({ type: 'timestamptz', default: () => 'clock_timestamp()' }) createdAt: Date;
}
