import { Column, CreateDateColumn, Entity, PrimaryGeneratedColumn } from 'typeorm';

export interface TimeRange { start: string; end: string } // "08:00" - "18:00"

export interface BusinessHours {
  enabled: boolean;
  timezone: string; // ex.: America/Sao_Paulo
  /** Chave = dia da semana (0 = domingo ... 6 = sábado). */
  days: Record<string, TimeRange[]>;
  /** Datas sem expediente, formato AAAA-MM-DD. */
  holidays: string[];
  offHoursMessage: string;
}

export interface TenantSettings {
  businessHours?: BusinessHours;
}

/** Empresa (cliente do SaaS). Todos os dados são isolados por tenantId. */
@Entity('tenants')
export class Tenant {
  @PrimaryGeneratedColumn('uuid') id: string;
  @Column({ length: 120 }) name: string;
  @Column({ length: 60, unique: true }) slug: string;
  @Column({ type: 'jsonb', default: {} }) settings: TenantSettings;
  @CreateDateColumn({ type: 'timestamptz' }) createdAt: Date;
}
