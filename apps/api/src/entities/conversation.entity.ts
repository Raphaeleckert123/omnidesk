import { Column, CreateDateColumn, Entity, Generated, Index, PrimaryGeneratedColumn, UpdateDateColumn } from 'typeorm';

/** bot = no menu automático; queued = aguardando atendente; open = em atendimento; closed = finalizado. */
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
  @Column({ type: 'varchar', length: 300, nullable: true }) lastMessagePreview: string | null;
  @CreateDateColumn({ type: 'timestamptz' }) createdAt: Date;
  @UpdateDateColumn({ type: 'timestamptz' }) updatedAt: Date;
}
