import { Column, Entity, Index, PrimaryGeneratedColumn } from 'typeorm';

export type CustomFieldType = 'text' | 'number' | 'date' | 'select';

/** Definição de um campo personalizado do cadastro de clientes (o valor fica em `customers.customFields`). */
@Entity('custom_field_defs')
@Index(['tenantId', 'key'], { unique: true })
export class CustomFieldDef {
  @PrimaryGeneratedColumn('uuid') id: string;
  @Column('uuid') tenantId: string;
  /** Identificador estável usado nas planilhas e na API (minúsculas, sem acento). */
  @Column({ type: 'varchar', length: 40 }) key: string;
  @Column({ type: 'varchar', length: 60 }) label: string;
  @Column({ type: 'varchar', length: 10 }) type: CustomFieldType;
  /** Opções, quando o tipo é "select". */
  @Column({ type: 'text', array: true, default: () => "'{}'" }) options: string[];
  @Column({ type: 'int', default: 0 }) position: number;
}
