import { Column, CreateDateColumn, Entity, Index, PrimaryGeneratedColumn, UpdateDateColumn } from 'typeorm';

/** Eventos de atendimento que podem disparar uma regra. */
export const AUTOMATION_TRIGGERS = ['sla_breached', 'stalled', 'closed', 'reopened'] as const;
export type AutomationTrigger = (typeof AUTOMATION_TRIGGERS)[number];

export type AutomationAction =
  | { type: 'set_priority'; priority: 0 | 1 | 2 }
  | { type: 'transfer'; departmentId: string }
  | { type: 'notify'; text: string }
  | { type: 'note'; text: string }
  | { type: 'send_message'; text: string };

export interface AutomationConditions { departmentId?: string; minPriority?: number }

/** Regra "quando acontecer X (e valer a condição), faça Y": escalonamento por SLA, avisos, mensagens automáticas. */
@Entity('automation_rules')
export class AutomationRule {
  @PrimaryGeneratedColumn('uuid') id: string;
  @Index() @Column('uuid') tenantId: string;
  @Column({ length: 80 }) name: string;
  @Column({ default: true }) enabled: boolean;
  @Column({ type: 'varchar', length: 20 }) trigger: AutomationTrigger;
  @Column({ type: 'jsonb', default: () => "'{}'" }) conditions: AutomationConditions;
  @Column({ type: 'jsonb', default: () => "'[]'" }) actions: AutomationAction[];
  @CreateDateColumn({ type: 'timestamptz' }) createdAt: Date;
  @UpdateDateColumn({ type: 'timestamptz' }) updatedAt: Date;
}

export type AutomationRunStatus = 'ok' | 'retrying' | 'failed';

/** Uma execução de regra sobre um atendimento. Se uma ação falhar, tenta de novo (até 3 vezes) retomando de onde parou. */
@Entity('automation_runs')
@Index(['tenantId', 'createdAt'])
@Index(['status', 'nextAttemptAt'])
export class AutomationRun {
  @PrimaryGeneratedColumn('uuid') id: string;
  @Column('uuid') tenantId: string;
  @Column('uuid') ruleId: string;
  @Column({ type: 'varchar', length: 80 }) ruleName: string;
  @Column('uuid') conversationId: string;
  @Column({ type: 'varchar', length: 20 }) trigger: AutomationTrigger;
  @Column({ type: 'varchar', length: 10 }) status: AutomationRunStatus;
  @Column({ type: 'int', default: 1 }) attempts: number;
  /** Quantas ações já foram feitas (a nova tentativa continua da próxima). */
  @Column({ type: 'int', default: 0 }) progress: number;
  @Column({ type: 'varchar', length: 300, nullable: true }) error: string | null;
  @Column({ type: 'timestamptz', nullable: true }) nextAttemptAt: Date | null;
  @CreateDateColumn({ type: 'timestamptz' }) createdAt: Date;
  @UpdateDateColumn({ type: 'timestamptz' }) updatedAt: Date;
}
