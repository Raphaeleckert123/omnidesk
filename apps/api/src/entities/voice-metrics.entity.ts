import { Column, Entity, Index, PrimaryGeneratedColumn } from 'typeorm';

/** Como uma passagem pela fila terminou (null = ainda esperando). */
export type QueueOutcome = 'answered' | 'abandoned' | 'timeout' | 'full' | 'empty' | 'closed' | 'callback' | 'transfer';

/** Uma linha por passagem de uma chamada por uma fila (transbordo e transferência abrem outra). */
@Entity('voice_queue_entries')
@Index(['tenantId', 'enteredAt'])
export class VoiceQueueEntry {
  @PrimaryGeneratedColumn('uuid') id: string;
  @Column('uuid') tenantId: string;
  @Index() @Column('uuid') callId: string;
  @Column('uuid') queueId: string;
  @Column({ type: 'timestamptz' }) enteredAt: Date;
  @Column({ type: 'timestamptz', nullable: true }) leftAt: Date | null;
  @Column({ type: 'varchar', length: 10, nullable: true }) outcome: QueueOutcome | null;
  @Column({ type: 'int', nullable: true }) waitSeconds: number | null;
  @Column({ type: 'uuid', nullable: true }) agentUserId: string | null;
}

/** Cada mudança de estado do atendente no telefone: daí saem pausas por motivo, ocupação e utilização. */
@Entity('voice_agent_events')
@Index(['tenantId', 'at'])
export class VoiceAgentEvent {
  @PrimaryGeneratedColumn('uuid') id: string;
  @Column('uuid') tenantId: string;
  @Column('uuid') userId: string;
  @Column({ type: 'varchar', length: 10 }) status: string;
  @Column({ type: 'varchar', length: 60, default: '' }) reason: string;
  @Column({ type: 'timestamptz' }) at: Date;
}
