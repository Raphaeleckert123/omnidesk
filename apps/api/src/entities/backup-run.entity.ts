import { Column, CreateDateColumn, Entity, Index, PrimaryGeneratedColumn } from 'typeorm';

export type BackupStatus = 'requested' | 'running' | 'ok' | 'failed';
export type BackupTrigger = 'scheduled' | 'manual';

/** Uma parte do backup: banco, anexos, chaves, logs ou aplicação. */
export interface BackupComponent {
  name: 'database' | 'media' | 'keys' | 'logs' | 'app';
  file: string;
  bytes: number;
  sha256: string;
}

/**
 * Histórico dos backups do servidor. Quem faz o backup é o serviço `backup` (deploy/backup.sh): ele pega os
 * pedidos feitos pelo painel (status `requested`) e registra os agendados. Não pertence a uma empresa:
 * cobre o servidor inteiro.
 */
@Entity('backup_runs')
@Index(['createdAt'])
export class BackupRun {
  @PrimaryGeneratedColumn('uuid') id: string;
  @Column({ type: 'varchar', length: 20 }) status: BackupStatus;
  @Column({ type: 'varchar', length: 20 }) trigger: BackupTrigger;
  @Column({ type: 'uuid', nullable: true }) requestedBy: string | null;
  /** Data e hora usadas no nome dos arquivos (ex.: 2026-12-15_0300). */
  @Column({ type: 'varchar', length: 40, nullable: true }) label: string | null;
  @Column({ type: 'boolean', nullable: true }) encrypted: boolean | null;
  @Column({ type: 'boolean', nullable: true }) keysIncluded: boolean | null;
  @Column({ type: 'varchar', length: 80, nullable: true }) appVersion: string | null;
  @Column({ type: 'jsonb', nullable: true }) components: BackupComponent[] | null;
  @Column({ type: 'text', nullable: true }) error: string | null;
  @CreateDateColumn({ type: 'timestamptz' }) createdAt: Date;
  @Column({ type: 'timestamptz', nullable: true }) startedAt: Date | null;
  @Column({ type: 'timestamptz', nullable: true }) finishedAt: Date | null;
}
