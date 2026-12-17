import { Column, CreateDateColumn, Entity, Index, PrimaryGeneratedColumn, UpdateDateColumn } from 'typeorm';
import { encryptedText } from '../common/crypto.js';

/** Fornecedor (pessoa ou empresa): dados de cadastro e da pessoa de contato. Não gera atendimentos. */
@Entity('suppliers')
@Index(['tenantId', 'documentHash'], { unique: true, where: '"documentHash" IS NOT NULL' })
export class Supplier {
  @PrimaryGeneratedColumn('uuid') id: string;
  @Index() @Column('uuid') tenantId: string;
  /** Razão social ou nome. */
  @Column({ length: 120 }) name: string;
  @Column({ type: 'varchar', length: 120, nullable: true }) tradeName: string | null;
  /** CPF ou CNPJ (só dígitos), cifrado, com índice cego para busca e para evitar duplicados. */
  @Column({ type: 'text', nullable: true, transformer: encryptedText }) document: string | null;
  @Column({ type: 'varchar', length: 64, nullable: true }) documentHash: string | null;
  @Column({ type: 'varchar', length: 20, nullable: true }) phone: string | null;
  @Column({ type: 'varchar', length: 160, nullable: true }) email: string | null;
  @Column({ type: 'varchar', length: 120, nullable: true }) contactName: string | null;
  /** Ramo ou categoria (ex.: Papelaria, Internet, Manutenção). */
  @Column({ type: 'varchar', length: 60, nullable: true }) category: string | null;
  @Column({ type: 'varchar', length: 300, nullable: true }) address: string | null;
  @Column({ type: 'text', nullable: true, transformer: encryptedText }) notes: string | null;
  @Column({ default: true }) active: boolean;
  @CreateDateColumn({ type: 'timestamptz' }) createdAt: Date;
  @UpdateDateColumn({ type: 'timestamptz' }) updatedAt: Date;
}
