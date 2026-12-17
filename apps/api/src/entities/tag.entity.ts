import { Column, CreateDateColumn, Entity, Index, PrimaryGeneratedColumn } from 'typeorm';

/** atendimento = marca a conversa; cliente = fica no cadastro do cliente (permanente, aparece em todo atendimento). */
export type TagScope = 'conversation' | 'customer';

@Entity('tags')
@Index(['tenantId', 'scope', 'name'], { unique: true })
export class Tag {
  @PrimaryGeneratedColumn('uuid') id: string;
  @Index() @Column('uuid') tenantId: string;
  @Column({ length: 40 }) name: string;
  /** Cor em hexadecimal (#2563eb). */
  @Column({ length: 7 }) color: string;
  @Column({ type: 'varchar', length: 12 }) scope: TagScope;
  @CreateDateColumn({ type: 'timestamptz' }) createdAt: Date;
}
