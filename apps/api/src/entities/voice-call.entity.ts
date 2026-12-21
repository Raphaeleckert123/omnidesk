import { Column, CreateDateColumn, Entity, Index, PrimaryColumn } from 'typeorm';

export type CallDirection = 'in' | 'out';
/**
 * ivr = na URA; queued = na fila; ringing = tocando no atendente; dialing = (saída) chamando o cliente;
 * answered = em conversa; survey = pesquisa de satisfação depois do atendente; o resto é final (failed = ligação de saída
 * não completada; callback = o cliente desligou pedindo retorno).
 */
export type CallStatus = 'ivr' | 'queued' | 'ringing' | 'dialing' | 'answered' | 'survey' | 'completed' | 'abandoned' | 'unanswered' | 'closed_hours' | 'failed' | 'callback';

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
  /** Fila em que a chamada foi atendida (ou a última em que esperou). */
  @Column({ type: 'uuid', nullable: true }) queueId: string | null;
  /** Vezes que transbordou de uma fila para outra. */
  @Column({ type: 'smallint', default: 0 }) overflows: number;
  /** Ligação de retorno pedida pelo cliente. */
  @Column({ type: 'uuid', nullable: true }) callbackId: string | null;
  @Column({ type: 'varchar', length: 60, nullable: true }) hangupCause: string | null;
  /** Código de desligamento da operadora (Q.850: 16 normal, 17 ocupado, 19 não atendeu...). */
  @Column({ type: 'smallint', nullable: true }) causeCode: number | null;
  /** Tempo em que o atendente deixou o cliente em espera (incluído no tempo de conversa). */
  @Column({ type: 'int', default: 0 }) holdSeconds: number;
  /** Nota da pesquisa ao fim da ligação (1 a 5). */
  @Column({ type: 'smallint', nullable: true }) rating: number | null;
  /** Qualidade do áudio com a operadora: atraso de ida e volta e variação (ms), perda (%) e nota MOS estimada. */
  @Column({ type: 'real', nullable: true }) rtt: number | null;
  @Column({ type: 'real', nullable: true }) jitter: number | null;
  @Column({ type: 'real', nullable: true }) loss: number | null;
  @Column({ type: 'real', nullable: true }) mos: number | null;
  @CreateDateColumn({ type: 'timestamptz' }) createdAt: Date;
}
