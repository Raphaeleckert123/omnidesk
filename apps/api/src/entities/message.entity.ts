import { Column, CreateDateColumn, Entity, Index, PrimaryGeneratedColumn } from 'typeorm';

export type SenderType = 'contact' | 'agent' | 'bot' | 'system';
export type DeliveryStatus = 'pending' | 'sent' | 'delivered' | 'read' | 'failed';

@Entity('messages')
@Index(['conversationId', 'createdAt'])
export class Message {
  @PrimaryGeneratedColumn('uuid') id: string;
  @Index() @Column('uuid') tenantId: string;
  @Column('uuid') conversationId: string;
  @Column({ type: 'varchar', length: 10 }) senderType: SenderType;
  @Column({ type: 'uuid', nullable: true }) senderUserId: string | null;
  @Column({ type: 'varchar', length: 120, nullable: true }) senderName: string | null;
  @Column({ type: 'text' }) body: string;
  /** Nota interna: visível só para a equipe, nunca enviada ao cliente. */
  @Column({ default: false }) internal: boolean;
  /** ID da mensagem no canal externo (ex.: wamid do WhatsApp). */
  @Index() @Column({ type: 'varchar', length: 200, nullable: true }) externalId: string | null;
  @Column({ type: 'varchar', length: 12, default: 'sent' }) deliveryStatus: DeliveryStatus;
  @CreateDateColumn({ type: 'timestamptz' }) createdAt: Date;
}
