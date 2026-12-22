import { Column, CreateDateColumn, Entity, Index, PrimaryGeneratedColumn, UpdateDateColumn } from 'typeorm';
import type { ChannelType } from './channel.entity.js';

@Entity('contacts')
@Index(['tenantId', 'channelType', 'externalId'], { unique: true })
export class Contact {
  @PrimaryGeneratedColumn('uuid') id: string;
  @Index() @Column('uuid') tenantId: string;
  @Column({ type: 'varchar', length: 20 }) channelType: ChannelType;
  /** Identificador no canal (id do visitante, telefone do WhatsApp...). */
  @Column({ length: 120 }) externalId: string;
  @Column({ length: 120 }) name: string;
  @Column({ type: 'varchar', length: 200, nullable: true }) email: string | null;
  @Column({ type: 'varchar', length: 30, nullable: true }) phone: string | null;
  /** Telefone digitado por um atendente (não veio do canal): ligar para ele conta como discagem livre. */
  @Column({ default: false }) phoneTyped: boolean;
  /** Cliente cadastrado reconhecido (pelo telefone ou pelo documento informado). */
  @Index() @Column({ type: 'uuid', nullable: true }) customerId: string | null;
  @CreateDateColumn({ type: 'timestamptz' }) createdAt: Date;
  @UpdateDateColumn({ type: 'timestamptz' }) updatedAt: Date;
}
