import { Column, CreateDateColumn, Entity, Index, PrimaryGeneratedColumn } from 'typeorm';

/** ringing = tocando; answered = em conversa; completed = encerrada; missed = ninguém atendeu / cliente desistiu; rejected = recusada; failed = erro ao atender. */
export type WhatsAppCallStatus = 'ringing' | 'answered' | 'completed' | 'missed' | 'rejected' | 'failed';

/** Ligação recebida pelo WhatsApp (Calling API da Meta). A mídia vai direto entre o navegador do atendente e a Meta (WebRTC). */
@Entity('whatsapp_calls')
@Index(['tenantId', 'startedAt'])
@Index(['tenantId', 'status'])
export class WhatsAppCall {
  @PrimaryGeneratedColumn('uuid') id: string;
  @Column('uuid') tenantId: string;
  @Column('uuid') channelId: string;
  @Index() @Column('uuid') conversationId: string;
  @Column('uuid') contactId: string;
  /** ID da chamada na Meta (call_id). */
  @Index({ unique: true }) @Column({ type: 'varchar', length: 200 }) callId: string;
  @Column({ type: 'varchar', length: 40 }) fromNumber: string;
  @Column({ type: 'varchar', length: 10 }) status: WhatsAppCallStatus;
  @Column({ type: 'uuid', nullable: true }) agentUserId: string | null;
  /** Oferta SDP da Meta enquanto a chamada toca; apagada ao atender. */
  @Column({ type: 'text', nullable: true }) offerSdp: string | null;
  @Column({ type: 'timestamptz' }) startedAt: Date;
  @Column({ type: 'timestamptz', nullable: true }) answeredAt: Date | null;
  @Column({ type: 'timestamptz', nullable: true }) endedAt: Date | null;
  @Column({ type: 'int', nullable: true }) talkSeconds: number | null;
  @Column({ type: 'varchar', length: 60, nullable: true }) endReason: string | null;
  @CreateDateColumn({ type: 'timestamptz' }) createdAt: Date;
}
