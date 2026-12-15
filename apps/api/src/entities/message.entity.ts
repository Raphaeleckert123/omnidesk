import { Column, CreateDateColumn, Entity, Index, PrimaryGeneratedColumn } from 'typeorm';
import { encryptedText } from '../common/crypto.js';

export type SenderType = 'contact' | 'agent' | 'bot' | 'system';
export type MessageType = 'text' | 'image' | 'audio' | 'video' | 'document' | 'template' | 'call';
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
  @Column({ type: 'varchar', length: 10, default: 'text' }) type: MessageType;
  /** Texto da mensagem (ou legenda do anexo). */
  @Column({ type: 'text', transformer: encryptedText }) body: string;
  @Column({ type: 'uuid', nullable: true }) mediaId: string | null;
  /** Dados extras (ex.: template do WhatsApp: nome, idioma e variáveis). */
  @Column({ type: 'jsonb', nullable: true }) meta: Record<string, any> | null;
  /** Nota interna: visível só para a equipe, nunca enviada ao cliente. */
  @Column({ default: false }) internal: boolean;
  /** ID da mensagem no canal externo (ex.: wamid do WhatsApp). */
  @Index() @Column({ type: 'varchar', length: 200, nullable: true }) externalId: string | null;
  @Column({ type: 'varchar', length: 12, default: 'sent' }) deliveryStatus: DeliveryStatus;
  // clock_timestamp(): mensagens gravadas na mesma transação (cliente + resposta do robô) ficam em ordem.
  @CreateDateColumn({ type: 'timestamptz', default: () => 'clock_timestamp()' }) createdAt: Date;
}
