import { Column, Entity, Index, PrimaryGeneratedColumn } from 'typeorm';

@Entity('quick_replies')
@Index(['tenantId', 'shortcut'], { unique: true })
export class QuickReply {
  @PrimaryGeneratedColumn('uuid') id: string;
  @Column('uuid') tenantId: string;
  @Column({ length: 40 }) shortcut: string;
  @Column({ type: 'text' }) body: string;
}
