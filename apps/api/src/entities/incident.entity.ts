import { Column, CreateDateColumn, Entity, Index, PrimaryGeneratedColumn } from 'typeorm';

/**
 * Incidente em massa (ex.: rompimento de fibra, queda de sistema). Enquanto está ativo, quem escreve recebe o aviso com a previsão
 * de normalização, sem abrir atendimento nem entrar na fila; pode pedir para ser avisado quando normalizar.
 */
@Entity('incidents')
@Index('IDX_incidents_tenant_status', ['tenantId', 'status'])
export class Incident {
  @PrimaryGeneratedColumn('uuid') id: string;
  @Column('uuid') tenantId: string;
  @Column({ length: 120 }) title: string;
  /** Texto do aviso enviado aos clientes. */
  @Column({ type: 'text' }) message: string;
  @Column({ type: 'timestamptz', nullable: true }) expectedAt: Date | null;
  @Column({ length: 10, default: 'active' }) status: 'active' | 'resolved';
  /** manual = botão do supervisor; queue = fila grande detectada sozinha. */
  @Column({ length: 10, default: 'manual' }) source: 'manual' | 'queue';
  @Column({ type: 'text', nullable: true }) resolutionMessage: string | null;
  @Column({ type: 'uuid', nullable: true }) startedBy: string | null;
  @Column({ type: 'uuid', nullable: true }) resolvedBy: string | null;
  /** Desde quando a fila está abaixo do limite (só incidentes automáticos): passado o período de calma, normaliza sozinho. */
  @Column({ type: 'timestamptz', nullable: true }) calmSince: Date | null;
  @Column({ type: 'int', default: 0 }) notified: number;
  @Column({ type: 'int', default: 0 }) notifyFailed: number;
  @CreateDateColumn({ type: 'timestamptz' }) startedAt: Date;
  @Column({ type: 'timestamptz', nullable: true }) resolvedAt: Date | null;
}

/** Cliente que pediu para ser avisado quando o incidente acabar. */
@Entity('incident_subscribers')
@Index('UQ_incident_subscriber', ['incidentId', 'contactId'], { unique: true })
export class IncidentSubscriber {
  @PrimaryGeneratedColumn('uuid') id: string;
  @Column('uuid') incidentId: string;
  @Column('uuid') contactId: string;
  @Column('uuid') channelId: string;
  @CreateDateColumn({ type: 'timestamptz' }) createdAt: Date;
}
