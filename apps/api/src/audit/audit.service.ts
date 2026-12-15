import { Injectable, Logger } from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { Repository } from 'typeorm';
import { AuditLog } from '../entities/index.js';

export interface AuditEntry {
  tenantId?: string | null;
  userId?: string | null;
  action: string;
  entity?: string;
  entityId?: string;
  meta?: Record<string, unknown>;
  ip?: string;
}

@Injectable()
export class AuditService {
  private readonly logger = new Logger(AuditService.name);
  constructor(@InjectRepository(AuditLog) private readonly repo: Repository<AuditLog>) {}

  /** Registra um evento de auditoria. Nunca derruba a operação principal. */
  async log(entry: AuditEntry): Promise<void> {
    try {
      await this.repo.insert({
        tenantId: entry.tenantId ?? null,
        userId: entry.userId ?? null,
        action: entry.action,
        entity: entry.entity ?? null,
        entityId: entry.entityId ?? null,
        meta: (entry.meta ?? null) as never,
        ip: entry.ip ?? null,
      });
    } catch (err) {
      this.logger.error(`Falha ao gravar auditoria ${entry.action}: ${(err as Error).message}`);
    }
  }

  list(tenantId: string, limit = 100, before?: string, action?: string) {
    const qb = this.repo
      .createQueryBuilder('a')
      .leftJoin('users', 'u', 'u.id = a.userId')
      .addSelect('u.name', 'userName')
      .where('a.tenantId = :tenantId', { tenantId })
      .orderBy('a.createdAt', 'DESC')
      .limit(Math.min(limit, 500));
    if (before) {
      const d = new Date(before);
      if (!Number.isNaN(d.getTime())) qb.andWhere('a.createdAt < :before', { before: d });
    }
    if (action) qb.andWhere('a.action = :action', { action });
    return qb.getRawMany().then((rows) =>
      rows.map((r) => ({
        id: r.a_id, action: r.a_action, entity: r.a_entity, entityId: r.a_entityId,
        meta: r.a_meta, ip: r.a_ip, createdAt: r.a_createdAt, userName: r.userName,
      })),
    );
  }
}
