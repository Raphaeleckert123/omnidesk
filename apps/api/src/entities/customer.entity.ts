import { Column, CreateDateColumn, Entity, Index, PrimaryGeneratedColumn, UpdateDateColumn } from 'typeorm';
import { encryptedText } from '../common/crypto.js';

/**
 * Cliente cadastrado (pessoa ou empresa): nome, documento (CPF/CNPJ) e telefone. Os contatos dos canais
 * (WhatsApp, chat, telefone) apontam para ele quando são reconhecidos, então o histórico fica junto.
 */
@Entity('customers')
@Index(['tenantId', 'documentHash'], { unique: true, where: '"documentHash" IS NOT NULL' })
@Index(['tenantId', 'phoneKey'])
export class Customer {
  @PrimaryGeneratedColumn('uuid') id: string;
  @Index() @Column('uuid') tenantId: string;
  @Column({ length: 120 }) name: string;
  /** CPF ou CNPJ (só dígitos), cifrado. */
  @Column({ type: 'text', nullable: true, transformer: encryptedText }) document: string | null;
  /** Índice cego do documento (busca por igualdade sem guardar o número em claro). */
  @Column({ type: 'varchar', length: 64, nullable: true }) documentHash: string | null;
  /** Telefone com DDI, só dígitos. */
  @Column({ type: 'varchar', length: 20, nullable: true }) phone: string | null;
  @Column({ type: 'varchar', length: 20, nullable: true }) phoneKey: string | null;
  /** Etiquetas permanentes do cliente. */
  @Column({ type: 'uuid', array: true, default: () => "'{}'" }) tagIds: string[];
  /** Valores dos campos personalizados (chave do campo → valor). */
  @Column({ type: 'jsonb', default: () => "'{}'" }) customFields: Record<string, string | number>;
  /** Pediu para não receber campanhas (LGPD). */
  @Column({ default: false }) optOut: boolean;
  @CreateDateColumn({ type: 'timestamptz' }) createdAt: Date;
  @UpdateDateColumn({ type: 'timestamptz' }) updatedAt: Date;
}
