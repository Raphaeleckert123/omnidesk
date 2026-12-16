import { Column, CreateDateColumn, Entity, Index, PrimaryColumn } from 'typeorm';

export type CallDirection = 'in' | 'out';
/**
 * ivr = na URA; queued = na fila; ringing = tocando no atendente; dialing = (saída) chamando o cliente;
 * answered = em conversa; o resto é final (failed = ligação de saída não completada).
 */
export type CallStatus = 'ivr' | 'queued' | 'ringing' | 'dialing' | 'answered' | 'completed' | 'abandoned' | 'unanswered' | 'closed_hours' | 'failed';

/** Registro de cada chamada (relatórios: TMA, TME, abandono, nível de serviço). */
@Entity('voice_calls')
@Index(['tenantId', 'startedAt'])
@Index(['tenantId', 'status'])
export class VoiceCall {
  @PrimaryColumn('uuid') id: string;
  @Column('uuid') tenantId: string;
  @Column('uuid') channelId: string;
  @Index() @Column('uuid') conversationId: string;
  @Column('uuid') contactId: string;
  @Column({ type: 'varchar', length: 3 }) direction: CallDirection;
  @Column({ type: 'varchar', length: 40 }) fromNumber: string;
  @Column({ type: 'varchar', length: 40 }) toNumber: string;
  @Column({ type: 'uuid', nullable: true }) departmentId: string | null;
  @Index() @Column({ type: 'uuid', nullable: true }) agentUserId: string | null;
  @Column({ type: 'varchar', length: 14 }) status: CallStatus;
  @Column({ type: 'smallint', default: 0 }) priority: number;
  @Column({ type: 'timestamptz' }) startedAt: Date;
  @Column({ type: 'timestamptz', nullable: true }) queuedAt: Date | null;
  @Column({ type: 'timestamptz', nullable: true }) answeredAt: Date | null;
  @Column({ type: 'timestamptz', nullable: true }) endedAt: Date | null;
  /** Segundos na fila até ser atendida (ou até desistir). */
  @Column({ type: 'int', nullable: true }) waitSeconds: number | null;
  @Column({ type: 'int', nullable: true }) talkSeconds: number | null;
  @Column({ type: 'smallint', default: 0 }) transfers: number;
  @Column({ type: 'smallint', default: 0 }) missedOffers: number;
  @Column({ type: 'uuid', nullable: true }) recordingMediaId: string | null;
  @Column({ type: 'varchar', length: 60, nullable: true }) hangupCause: string | null;
  @CreateDateColumn({ type: 'timestamptz' }) createdAt: Date;
}
