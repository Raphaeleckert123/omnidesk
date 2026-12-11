import { Controller, Get } from '@nestjs/common';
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
}
