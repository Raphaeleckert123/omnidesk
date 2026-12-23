import { Column, CreateDateColumn, Entity, Index, PrimaryColumn, PrimaryGeneratedColumn, UpdateDateColumn } from 'typeorm';
import { encryptedText } from '../common/crypto.js';

export type BackupStatus = 'requested' | 'running' | 'ok' | 'failed';
export type BackupTrigger = 'scheduled' | 'manual';
/** Envio para a nuvem: pending (na fila), uploading, done, failed; expired = apagado lá pela retenção. */
export type UploadStatus = 'pending' | 'uploading' | 'done' | 'failed' | 'expired';

/** Uma parte do backup: banco, anexos, chaves, logs ou aplicação. */
export interface BackupComponent {
  name: 'database' | 'media' | 'keys' | 'logs' | 'app';
  file: string;
  bytes: number;
  sha256: string;
}

/**
 * Parte de anexos usada pelo backup. Cada backup cria partes só com os anexos novos (`new`) e continua usando as dos
 * dias anteriores; uma parte serve a vários backups.
 */
export interface BackupMediaPart {
  file: string;
  bytes: number;
  new: boolean;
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
  /** Partes de anexos que este backup usa (null = sem anexos, ou backup antigo com todos num arquivo só). */
  @Column({ type: 'jsonb', nullable: true }) mediaParts: BackupMediaPart[] | null;
  @Column({ type: 'text', nullable: true }) error: string | null;
  @CreateDateColumn({ type: 'timestamptz' }) createdAt: Date;
  @Column({ type: 'timestamptz', nullable: true }) startedAt: Date | null;
  @Column({ type: 'timestamptz', nullable: true }) finishedAt: Date | null;
  /** Envio para o destino na nuvem (null = sem destino configurado quando o backup terminou). */
  @Column({ type: 'varchar', length: 12, nullable: true }) uploadStatus: UploadStatus | null;
  @Column({ type: 'smallint', default: 0 }) uploadAttempts: number;
  @Column({ type: 'timestamptz', nullable: true }) uploadNextAt: Date | null;
  @Column({ type: 'text', nullable: true }) uploadError: string | null;
  @Column({ type: 'timestamptz', nullable: true }) uploadedAt: Date | null;
  /** Onde ficou na nuvem (provedor, bucket e pasta), para mostrar no painel e apagar pela retenção. */
  @Column({ type: 'varchar', length: 400, nullable: true }) remote: string | null;
}

/** Destino na nuvem: qualquer armazenamento compatível com S3 (AWS, Backblaze B2, Cloudflare R2, Wasabi...). */
export interface BackupDestination {
  type: 'none' | 's3';
  provider?: string;
  endpoint?: string;
  region?: string;
  bucket?: string;
  /** Pasta dentro do bucket (ex.: omnidesk/). */
  prefix?: string;
  accessKey?: string;
  pathStyle?: boolean;
  /** Dias que cada backup fica na nuvem (0 = para sempre). */
  keepDays?: number;
}

/**
 * Configuração dos backups do servidor (uma linha só, id = 1), editada no painel. O serviço de backup
 * (deploy/backup.sh) lê daqui o que incluir, a chave pública e o horário; a API faz o envio para a nuvem.
 */
@Entity('backup_settings')
export class BackupSettings {
  @PrimaryColumn({ type: 'smallint', default: 1 }) id: number;
  /** Chave PÚBLICA do age (age1...). A privada nunca fica no servidor. */
  @Column({ type: 'varchar', length: 100, nullable: true }) ageRecipient: string | null;
  @Column({ default: true }) includeMedia: boolean;
  @Column({ default: false }) includeLogs: boolean;
  @Column({ type: 'smallint', default: 3 }) hour: number;
  /** Dias que os arquivos ficam no próprio servidor. */
  @Column({ type: 'smallint', default: 14 }) keepDays: number;
  @Column({ type: 'jsonb', default: () => `'{"type":"none"}'` }) destination: BackupDestination;
  @Column({ type: 'text', nullable: true, transformer: encryptedText }) destinationSecret: string | null;
  @UpdateDateColumn({ type: 'timestamptz' }) updatedAt: Date;
}
