import { Column, CreateDateColumn, Entity, Index, PrimaryGeneratedColumn, UpdateDateColumn } from 'typeorm';
import type { Role } from '../common/types.js';

export type AgentStatus = 'available' | 'paused';

@Entity('users')
export class User {
  @PrimaryGeneratedColumn('uuid') id: string;
  @Index() @Column('uuid') tenantId: string;
  @Column({ length: 120 }) name: string;
  @Index({ unique: true }) @Column({ length: 200 }) email: string;
  @Column({ select: false }) passwordHash: string;
  @Column({ type: 'varchar', length: 20, default: 'agent' }) role: Role;
  @Column({ default: true }) active: boolean;
  /** Ajustes de permissão em relação ao padrão do perfil (ver common/permissions.ts). */
  @Column({ type: 'text', array: true, default: () => "'{}'" }) permissionsExtra: string[];
  @Column({ type: 'text', array: true, default: () => "'{}'" }) permissionsRevoked: string[];

  /** Segredo TOTP criptografado (AES-256-GCM). */
  @Column({ type: 'text', nullable: true, select: false }) totpSecret: string | null;
  @Column({ default: false }) totpEnabled: boolean;
  /** Pode entrar pela VPN de acesso remoto (PANEL_REMOTE_NETWORKS). Exige 2FA ativo. Liberado pelo administrador. */
  @Column({ default: false }) remoteAccess: boolean;

  @Column({ type: 'varchar', length: 20, default: 'paused' }) agentStatus: AgentStatus;
  /** Máximo de atendimentos simultâneos. */
  @Column({ type: 'int', default: 5 }) maxConcurrent: number;
  @Column({ type: 'timestamptz', nullable: true }) lastAssignedAt: Date | null;

  @Column({ type: 'int', default: 0, select: false }) failedLogins: number;
  @Column({ type: 'timestamptz', nullable: true, select: false }) lockedUntil: Date | null;
  /** Incrementado para invalidar todas as sessões (troca de senha, desativação). */
  @Column({ type: 'int', default: 0 }) tokenVersion: number;

  /** Onde o ramal toca: no navegador ou no telefone de mesa/ATA. */
  @Column({ type: 'varchar', length: 8, default: 'web' }) voiceDevice: 'web' | 'desk';
  /** Sorteio que entra na senha SIP do telefone de mesa. Vazio = sem aparelho. */
  @Column({ type: 'varchar', length: 48, nullable: true, select: false }) deskKey: string | null;

  @CreateDateColumn({ type: 'timestamptz' }) createdAt: Date;
  @UpdateDateColumn({ type: 'timestamptz' }) updatedAt: Date;
}
