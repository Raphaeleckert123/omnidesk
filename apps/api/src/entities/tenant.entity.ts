import { Column, CreateDateColumn, Entity, PrimaryGeneratedColumn } from 'typeorm';

/** Empresa (cliente do SaaS). Todos os dados são isolados por tenantId. */
@Entity('tenants')
export class Tenant {
  @PrimaryGeneratedColumn('uuid') id: string;
  @Column({ length: 120 }) name: string;
  @Column({ length: 60, unique: true }) slug: string;
  @CreateDateColumn({ type: 'timestamptz' }) createdAt: Date;
}
