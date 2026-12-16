import { Column, CreateDateColumn, Entity, Index, PrimaryColumn } from 'typeorm';

/** ringing = tocando no ramal chamado; answered = em conversa; o resto é final. */
export type InternalCallStatus = 'ringing' | 'answered' | 'completed' | 'unanswered' | 'busy' | 'failed';

/** Ligação entre ramais da mesma empresa (1001 → 1002). Passa pela central: é gravada e fica no histórico. */
@Entity('voice_internal_calls')
@Index(['tenantId', 'startedAt'])
export class InternalCall {
  @PrimaryColumn('uuid') id: string;
  @Column('uuid') tenantId: string;
  @Index() @Column('uuid') fromUserId: string;
  @Index() @Column('uuid') toUserId: string;
  @Column({ type: 'varchar', length: 10 }) fromExt: string;
  @Column({ type: 'varchar', length: 10 }) toExt: string;
  @Column({ type: 'varchar', length: 12 }) status: InternalCallStatus;
  @Column({ type: 'timestamptz' }) startedAt: Date;
  @Column({ type: 'timestamptz', nullable: true }) answeredAt: Date | null;
  @Column({ type: 'timestamptz', nullable: true }) endedAt: Date | null;
  @Column({ type: 'int', nullable: true }) talkSeconds: number | null;
  @Column({ type: 'uuid', nullable: true }) recordingMediaId: string | null;
  @Column({ type: 'varchar', length: 60, nullable: true }) hangupCause: string | null;
  @CreateDateColumn({ type: 'timestamptz' }) createdAt: Date;
}
