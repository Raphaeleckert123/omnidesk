import { Controller, Get, Query } from '@nestjs/common';
import { InjectDataSource } from '@nestjs/typeorm';
import { DataSource } from 'typeorm';
import { CurrentUser, Roles } from '../common/decorators.js';
import type { AuthUser } from '../common/types.js';
import { UsersService } from '../users/users.service.js';

@Controller('dashboard')
@Roles('admin', 'supervisor')
export class DashboardController {
  constructor(@InjectDataSource() private readonly ds: DataSource, private readonly users: UsersService) {}

  @Get()
  async summary(@CurrentUser() user: AuthUser) {
    const tid = user.tenantId;
    const since = new Date();
    since.setHours(0, 0, 0, 0);

    const [totals] = await this.ds.query(
      `SELECT
         COUNT(*) FILTER (WHERE status = 'bot')    AS bot,
         COUNT(*) FILTER (WHERE status = 'queued') AS queued,
         COUNT(*) FILTER (WHERE status = 'open')   AS open,
         COUNT(*) FILTER (WHERE status = 'closed' AND "closedAt" >= $2) AS "closedToday",
         COUNT(*) FILTER (WHERE "createdAt" >= $2) AS "createdToday",
         AVG(EXTRACT(EPOCH FROM ("assignedAt" - "queuedAt"))) FILTER (WHERE "assignedAt" >= $2 AND "queuedAt" IS NOT NULL) AS "avgWaitSeconds",
         AVG(EXTRACT(EPOCH FROM ("firstResponseAt" - "assignedAt"))) FILTER (WHERE "firstResponseAt" >= $2 AND "assignedAt" IS NOT NULL) AS "avgFirstResponseSeconds",
         AVG(EXTRACT(EPOCH FROM ("closedAt" - "createdAt"))) FILTER (WHERE "closedAt" >= $2) AS "avgDurationSeconds"
       FROM conversations WHERE "tenantId" = $1`,
      [tid, since],
    );
    const byDepartment = await this.ds.query(
      `SELECT d.id, d.name,
              COUNT(c.id) FILTER (WHERE c.status = 'queued') AS queued,
              COUNT(c.id) FILTER (WHERE c.status = 'open')   AS open,
              MIN(c."queuedAt") FILTER (WHERE c.status = 'queued') AS "oldestQueuedAt"
         FROM departments d
         LEFT JOIN conversations c ON c."departmentId" = d.id
        WHERE d."tenantId" = $1
        GROUP BY d.id, d.name, d.position
        ORDER BY d.position, d.name`,
      [tid],
    );
    const num = (v: unknown) => (v == null ? null : Math.round(Number(v)));
    return {
      totals: {
        bot: num(totals.bot), queued: num(totals.queued), open: num(totals.open),
        closedToday: num(totals.closedToday), createdToday: num(totals.createdToday),
        avgWaitSeconds: num(totals.avgWaitSeconds), avgFirstResponseSeconds: num(totals.avgFirstResponseSeconds),
        avgDurationSeconds: num(totals.avgDurationSeconds),
      },
      byDepartment: byDepartment.map((d: any) => ({ ...d, queued: Number(d.queued), open: Number(d.open) })),
      agents: (await this.users.list(tid)).filter((u) => u.active),
    };
  }

  /** Pesquisa de satisfação: média, distribuição, por atendente e por canal (padrão: últimos 30 dias). */
  @Get('csat')
  async csat(@CurrentUser() user: AuthUser, @Query('days') daysRaw?: string) {
    const days = Math.min(Math.max(Number.parseInt(daysRaw ?? '30', 10) || 30, 1), 365);
    const since = new Date(Date.now() - days * 86_400_000);
    const params = [user.tenantId, since];
    const [t] = await this.ds.query(
      `SELECT COUNT(*) FILTER (WHERE "csatAskedAt" IS NOT NULL) AS asked, COUNT("csatScore") AS answered, AVG("csatScore") AS avg,
              COUNT(*) FILTER (WHERE "csatScore" >= 4) AS promoters, COUNT(*) FILTER (WHERE "csatScore" <= 2) AS detractors
         FROM conversations WHERE "tenantId" = $1 AND "closedAt" >= $2`, params);
    const dist = await this.ds.query(
      `SELECT "csatScore" AS score, COUNT(*) AS n FROM conversations
        WHERE "tenantId" = $1 AND "closedAt" >= $2 AND "csatScore" IS NOT NULL GROUP BY 1`, params);
    const byAgent = await this.ds.query(
      `SELECT u.id, u.name, COUNT(c."csatScore") AS answered, AVG(c."csatScore") AS avg
         FROM conversations c JOIN users u ON u.id = c."assignedUserId"
        WHERE c."tenantId" = $1 AND c."closedAt" >= $2 AND c."csatScore" IS NOT NULL
        GROUP BY u.id, u.name ORDER BY AVG(c."csatScore") DESC, u.name`, params);
    const byChannel = await this.ds.query(
      `SELECT ch.id, ch.name, ch.type, COUNT(c."csatScore") AS answered, AVG(c."csatScore") AS avg
         FROM conversations c JOIN channels ch ON ch.id = c."channelId"
        WHERE c."tenantId" = $1 AND c."closedAt" >= $2 AND c."csatScore" IS NOT NULL
        GROUP BY ch.id, ch.name, ch.type ORDER BY ch.name`, params);
    const avg = (v: unknown) => (v == null ? null : Math.round(Number(v) * 100) / 100);
    const answered = Number(t.answered);
    return {
      days, asked: Number(t.asked), answered, avg: avg(t.avg),
      /** % de notas 4 e 5. */
      satisfaction: answered ? Math.round((Number(t.promoters) / answered) * 100) : null,
      detractors: Number(t.detractors),
      distribution: [1, 2, 3, 4, 5].map((score) => ({ score, n: Number(dist.find((d: any) => Number(d.score) === score)?.n ?? 0) })),
      byAgent: byAgent.map((a: any) => ({ id: a.id, name: a.name, answered: Number(a.answered), avg: avg(a.avg) })),
      byChannel: byChannel.map((c: any) => ({ id: c.id, name: c.name, type: c.type, answered: Number(c.answered), avg: avg(c.avg) })),
    };
  }
}
