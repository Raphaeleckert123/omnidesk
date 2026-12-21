import { Column, CreateDateColumn, Entity, Index, PrimaryGeneratedColumn } from 'typeorm';

/** pending = esperando atendente; calling = ligando; done = falou com o cliente; failed = desistimos; cancelled = cancelado no painel. */
export type CallbackStatus = 'pending' | 'calling' | 'done' | 'failed' | 'cancelled';

/**
 * Pedido de retorno: o cliente, esperando na fila, pede que liguem de volta. Ele mantém o lugar na fila e, quando
 * um atendente fica livre, a central toca no atendente e depois liga para o número que ligou (só para ele).
 */
@Entity('voice_callbacks')
@Index(['tenantId', 'status'])
export class VoiceCallback {
  @PrimaryGeneratedColumn('uuid') id: string;
  @Column('uuid') tenantId: string;
  @Column('uuid') channelId: string;
  @Column('uuid') queueId: string;
  @Column('uuid') contactId: string;
  /** Chamada em que o retorno foi pedido. */
  @Column('uuid') originCallId: string;
  @Column({ type: 'varchar', length: 40 }) number: string;
  @Column({ type: 'varchar', length: 10, default: 'pending' }) status: CallbackStatus;
  @Column({ type: 'smallint', default: 0 }) priority: number;
  @Column({ type: 'smallint', default: 0 }) attempts: number;
  /** Chegada original na fila: o retorno não perde o lugar. */
  @Column({ type: 'timestamptz' }) requestedAt: Date;
  /** Não tentar antes disto (nova tentativa depois de o cliente não atender). */
  @Column({ type: 'timestamptz', nullable: true }) notBefore: Date | null;
  @Column({ type: 'timestamptz', nullable: true }) doneAt: Date | null;
  @Column({ type: 'uuid', nullable: true }) agentUserId: string | null;
  /** Ligação do retorno (última tentativa). */
  @Column({ type: 'uuid', nullable: true }) callId: string | null;
  @Column({ type: 'varchar', length: 60, nullable: true }) result: string | null;
  @CreateDateColumn({ type: 'timestamptz' }) createdAt: Date;
}
