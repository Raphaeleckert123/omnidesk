import { ForbiddenException, Injectable } from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { In, Repository } from 'typeorm';
import { AuditService } from '../audit/audit.service.js';
import { config } from '../config.js';
import { BackupRun, Tenant, User } from '../entities/index.js';
import { sel, type AuthUser } from '../common/types.js';
import { ContinuousCopyService } from './continuous-copy.service.js';

/** Pedido parado na fila há mais que isso: o serviço de backup provavelmente não está rodando. */
const STALLED_MS = 3 * 60_000;

/**
 * Backups do servidor inteiro (todas as empresas). Por isso só o administrador da plataforma vê e pede:
 * somente os e-mails em BACKUP_ADMIN_EMAILS (lista vazia = ninguém pelo painel).
 */
@Injectable()
export class BackupsService {
  constructor(
    @InjectRepository(BackupRun) private readonly runs: Repository<BackupRun>,
    @InjectRepository(User) private readonly users: Repository<User>,
    @InjectRepository(Tenant) private readonly tenants: Repository<Tenant>,
    private readonly audit: AuditService,
    private readonly continuous: ContinuousCopyService,
  ) {}

  async canManage(user: AuthUser): Promise<boolean> {
    if (user.role !== 'admin') return false;
    // Os backups levam o servidor inteiro (inclusive as chaves de cifragem): só quem o operador nomeou no .env.
    // Lista vazia = ninguém gerencia pelo painel (o backup diário e o restore pelo terminal seguem funcionando).
    if (!config.backupAdminEmails.length) return false;
    const u = await this.users.findOne({ where: { id: user.id }, select: sel<User>('id', 'email') });
    return !!u && config.backupAdminEmails.includes(u.email.toLowerCase());
  }

  async assertCanManage(user: AuthUser) {
    if (!(await this.canManage(user))) {
      throw new ForbiddenException('Os backups do servidor são gerenciados só pelos e-mails listados em BACKUP_ADMIN_EMAILS no .env do servidor');
    }
  }

  async list(user: AuthUser) {
    await this.assertCanManage(user);
    const rows = await this.runs.find({ order: { createdAt: 'DESC' }, take: 30 });
    const now = Date.now();
    const runs = rows.map((r) => ({
      id: r.id,
      status: r.status,
      trigger: r.trigger,
      label: r.label,
      encrypted: r.encrypted,
      keysIncluded: r.keysIncluded,
      appVersion: r.appVersion,
      components: (r.components ?? []).map(({ name, bytes }) => ({ name, bytes })),
      // O que este backup gravou: as partes de anexos dos dias anteriores não contam de novo.
      totalBytes: [...(r.components ?? []), ...(r.mediaParts ?? []).filter((p) => p.new)].reduce((s, c) => s + (Number(c.bytes) || 0), 0),
      media: r.mediaParts ? {
        newBytes: r.mediaParts.filter((p) => p.new).reduce((s, p) => s + Number(p.bytes), 0),
        allBytes: r.mediaParts.reduce((s, p) => s + Number(p.bytes), 0),
      } : null,
      error: r.error,
      createdAt: r.createdAt,
      startedAt: r.startedAt,
      finishedAt: r.finishedAt,
      // Arquivos ainda no servidor? (só quando a API enxerga a pasta de backups)
      available: r.status === 'ok' && r.label && config.backupDir ? existsSync(join(config.backupDir, `manifest_${r.label}.json`)) : null,
      stalled: r.status === 'requested' && now - r.createdAt.getTime() > STALLED_MS,
      upload: r.uploadStatus ? { status: r.uploadStatus, attempts: r.uploadAttempts, error: r.uploadError, at: r.uploadedAt, nextAt: r.uploadNextAt, remote: r.remote } : null,
    }));
    const lastOk = runs.find((r) => r.status === 'ok') ?? null;
    const lastUploaded = runs.find((r) => r.upload?.status === 'done') ?? null;
    return { runs, lastOk, lastUploaded, continuous: await this.continuous.view() };
  }

  /** Pede um backup agora. Se já houver um na fila ou em andamento, devolve esse em vez de criar outro. */
  async request(user: AuthUser, ip?: string) {
    await this.assertCanManage(user);
    const pending = await this.runs.findOne({ where: { status: In(['requested', 'running']) }, order: { createdAt: 'DESC' } });
    if (pending) return { id: pending.id, status: pending.status, alreadyPending: true };
    const run = await this.runs.save(this.runs.create({ status: 'requested', trigger: 'manual', requestedBy: user.id }));
    await this.audit.log({ tenantId: user.tenantId, userId: user.id, action: 'backup.requested', entity: 'backup', entityId: run.id, ip });
    return { id: run.id, status: run.status, alreadyPending: false };
  }
}
