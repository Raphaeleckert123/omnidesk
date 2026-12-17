import { Column, CreateDateColumn, Entity, Index, PrimaryColumn, PrimaryGeneratedColumn } from 'typeorm';

export type Distribution = 'round_robin' | 'least_busy' | 'manual';

@Entity('departments')
export class Department {
  @PrimaryGeneratedColumn('uuid') id: string;
  @Index() @Column('uuid') tenantId: string;
  @Column({ length: 80 }) name: string;
  @Column({ type: 'varchar', length: 300, nullable: true }) description: string | null;
  @Column({ type: 'varchar', length: 20, default: 'least_busy' }) distribution: Distribution;
  @Column({ type: 'int', default: 0 }) position: number;
  /** Metas em minutos (nulo = sem meta): primeira resposta, resolução e atendimento parado. */
  @Column({ type: 'int', nullable: true }) slaFirstResponseMin: number | null;
  @Column({ type: 'int', nullable: true }) slaResolutionMin: number | null;
  @Column({ type: 'int', nullable: true }) stalledMin: number | null;
  @CreateDateColumn({ type: 'timestamptz' }) createdAt: Date;
}

@Entity('department_members')
export class DepartmentMember {
  @PrimaryColumn('uuid') departmentId: string;
  @Index() @PrimaryColumn('uuid') userId: string;
  @Index() @Column('uuid') tenantId: string;
  /** Habilidade do atendente nesta fila de voz (1 a 10): chamadas vão primeiro para quem tem a maior. */
  @Column({ type: 'smallint', default: 5 }) voiceSkill: number;
}
