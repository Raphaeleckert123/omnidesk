import { BadRequestException, Controller, Get, Header, Query, Res } from '@nestjs/common';
import { InjectDataSource } from '@nestjs/typeorm';
import { IsDateString, IsOptional, IsUUID } from 'class-validator';
import type { Response } from 'express';
import { DataSource } from 'typeorm';
import { AuditService } from '../audit/audit.service.js';
import { Can, CurrentUser } from '../common/decorators.js';
import type { AuthUser } from '../common/types.js';
import { protocolOf } from '../conversations/conversation-view.js';

export class ReportQuery {
  @IsOptional() @IsDateString() from?: string;
  @IsOptional() @IsDateString() to?: string;
  @IsOptional() @IsUUID() departmentId?: string;
  @IsOptional() @IsUUID() channelId?: string;
  @IsOptional() @IsUUID() userId?: string;
}

const num = (v: unknown, d = 0) => (v == null ? null : Math.round(Number(v) * 10 ** d) / 10 ** d);
const MAX_DAYS = 366;
const MAX_EXPORT = 50_000;

/** Planilha segura: células que começam com = + - @ viram texto (evita fórmula ao abrir no Excel). */
export function csvCell(v: unknown): string {
  let s = v == null ? '' : v instanceof Date ? v.toISOString() : String(v);
  if (/^[=+\-@\t\r]/.test(s)) s = `'${s}`;
  return /[;"\n\r]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
}

/** Relatórios gerenciais: tempos de atendimento, resolução, volume, SLA e produtividade. */
@Controller('reports')
@Can('reports.view')
export class ReportsController {
  constructor(@InjectDataSource() private readonly ds: DataSource, private readonly audit: AuditService) {}

  /** Período (padrão: últimos 30 dias) e filtros viram a cláusula comum das consultas. */
  private scope(user: AuthUser, q: ReportQuery) {
    const to = q.to ? new Date(q.to) : new Date();
    const from = q.from ? new Date(q.from) : new Date(to.getTime() - 30 * 86_400_000);
    if (from > to) throw new BadRequestException('A data inicial é depois da final');
    if (to.getTime() - from.getTime() > MAX_DAYS * 86_400_000) throw new BadRequestException(`Período máximo: ${MAX_DAYS} dias`);
    const params: unknown[] = [user.tenantId, from, to];
    let where = 'c."tenantId" = $1 AND c."createdAt" >= $2 AND c."createdAt" <= $3';
    if (q.departmentId) { params.push(q.departmentId); where += ` AND c."departmentId" = $${params.length}`; }
    if (q.channelId) { params.push(q.channelId); where += ` AND c."channelId" = $${params.length}`; }
    if (q.userId) { params.push(q.userId); where += ` AND c."assignedUserId" = $${params.length}`; }
    return { from, to, params, where };
  }

  @Get('overview')
  async overview(@CurrentUser() user: AuthUser, @Query() q: ReportQuery) {
    const { from, to, params, where } = this.scope(user, q);
    const FIRST = `EXTRACT(EPOCH FROM (c."firstResponseAt" - COALESCE(c."queuedAt", c."createdAt")))`;
    const TMA = `EXTRACT(EPOCH FROM (c."closedAt" - COALESCE(c."assignedAt", c."createdAt")))`;
    const WAIT = `EXTRACT(EPOCH FROM (c."assignedAt" - c."queuedAt"))`;

    const [t] = await this.ds.query(`
      SELECT COUNT(*) AS created,
        COUNT(*) FILTER (WHERE c.status = 'closed') AS closed,
        COUNT(*) FILTER (WHERE c.status <> 'closed') AS "stillOpen",
        COUNT(*) FILTER (WHERE c."reopenCount" > 0) AS reopened,
        AVG(${FIRST}) FILTER (WHERE c."firstResponseAt" IS NOT NULL) AS "avgFirstResponse",
        percentile_cont(0.5) WITHIN GROUP (ORDER BY ${FIRST}) FILTER (WHERE c."firstResponseAt" IS NOT NULL) AS "medianFirstResponse",
        AVG(${WAIT}) FILTER (WHERE c."assignedAt" IS NOT NULL AND c."queuedAt" IS NOT NULL) AS "avgWait",
        AVG(${TMA}) FILTER (WHERE c."closedAt" IS NOT NULL) AS "avgHandle",
        percentile_cont(0.5) WITHIN GROUP (ORDER BY ${TMA}) FILTER (WHERE c."closedAt" IS NOT NULL) AS "medianHandle",
        AVG(c."csatScore") AS csat, COUNT(c."csatScore") AS "csatAnswers"
      FROM conversations c WHERE ${where}`, params);

    const [sla] = await this.ds.query(`
      SELECT
        COUNT(*) FILTER (WHERE d."slaFirstResponseMin" IS NOT NULL AND (c."firstResponseAt" IS NOT NULL OR c."createdAt" + d."slaFirstResponseMin" * interval '1 minute' < now())) AS "firstTotal",
        COUNT(*) FILTER (WHERE d."slaFirstResponseMin" IS NOT NULL AND c."firstResponseAt" IS NOT NULL AND c."firstResponseAt" <= c."createdAt" + d."slaFirstResponseMin" * interval '1 minute') AS "firstMet",
        COUNT(*) FILTER (WHERE d."slaResolutionMin" IS NOT NULL AND (c."closedAt" IS NOT NULL OR c."createdAt" + d."slaResolutionMin" * interval '1 minute' < now())) AS "resTotal",
        COUNT(*) FILTER (WHERE d."slaResolutionMin" IS NOT NULL AND c."closedAt" IS NOT NULL AND c."closedAt" <= c."createdAt" + d."slaResolutionMin" * interval '1 minute') AS "resMet"
      FROM conversations c JOIN departments d ON d.id = c."departmentId" WHERE ${where}`, params);

    const byChannel = await this.ds.query(`
      SELECT ch.id, ch.name, ch.type, COUNT(c.id) AS total, COUNT(c.id) FILTER (WHERE c.status = 'closed') AS closed
        FROM conversations c JOIN channels ch ON ch.id = c."channelId" WHERE ${where} GROUP BY ch.id, ch.name, ch.type ORDER BY total DESC`, params);
    const byDepartment = await this.ds.query(`
      SELECT d.id, d.name, COUNT(c.id) AS total, COUNT(c.id) FILTER (WHERE c.status = 'closed') AS closed,
             AVG(${FIRST}) FILTER (WHERE c."firstResponseAt" IS NOT NULL) AS "avgFirstResponse", AVG(${TMA}) FILTER (WHERE c."closedAt" IS NOT NULL) AS "avgHandle"
        FROM conversations c JOIN departments d ON d.id = c."departmentId" WHERE ${where} GROUP BY d.id, d.name ORDER BY total DESC`, params);
    const byAgent = await this.ds.query(`
      SELECT u.id, u.name, COUNT(c.id) AS total, COUNT(c.id) FILTER (WHERE c.status = 'closed') AS closed,
             AVG(${FIRST}) FILTER (WHERE c."firstResponseAt" IS NOT NULL) AS "avgFirstResponse", AVG(${TMA}) FILTER (WHERE c."closedAt" IS NOT NULL) AS "avgHandle",
             AVG(c."csatScore") AS csat
        FROM conversations c JOIN users u ON u.id = c."assignedUserId" WHERE ${where} GROUP BY u.id, u.name ORDER BY total DESC, u.name`, params);
    const created = await this.ds.query(`SELECT to_char(c."createdAt", 'YYYY-MM-DD') AS day, COUNT(*) AS n FROM conversations c WHERE ${where} GROUP BY 1 ORDER BY 1`, params);
    const closedByDay = await this.ds.query(`SELECT to_char(c."closedAt", 'YYYY-MM-DD') AS day, COUNT(*) AS n FROM conversations c WHERE ${where} AND c."closedAt" IS NOT NULL GROUP BY 1 ORDER BY 1`, params);
    const days = new Map<string, { day: string; created: number; closed: number }>();
    for (const r of created) days.set(r.day, { day: r.day, created: Number(r.n), closed: 0 });
    for (const r of closedByDay) days.set(r.day, { ...(days.get(r.day) ?? { day: r.day, created: 0 }), closed: Number(r.n) });

    const pct = (met: unknown, total: unknown) => (Number(total) ? Math.round((Number(met) / Number(total)) * 1000) / 10 : null);
    return {
      period: { from, to },
      totals: {
        created: num(t.created), closed: num(t.closed), stillOpen: num(t.stillOpen), reopened: num(t.reopened),
        resolutionRate: pct(t.closed, t.created),
        avgFirstResponseSeconds: num(t.avgFirstResponse), medianFirstResponseSeconds: num(t.medianFirstResponse),
        avgWaitSeconds: num(t.avgWait), avgHandleSeconds: num(t.avgHandle), medianHandleSeconds: num(t.medianHandle),
        csat: num(t.csat, 2), csatAnswers: num(t.csatAnswers),
      },
      sla: { firstResponseCompliance: pct(sla.firstMet, sla.firstTotal), resolutionCompliance: pct(sla.resMet, sla.resTotal), firstTotal: num(sla.firstTotal), resolutionTotal: num(sla.resTotal) },
      byChannel: byChannel.map((r: any) => ({ ...r, total: num(r.total), closed: num(r.closed) })),
      byDepartment: byDepartment.map((r: any) => ({ ...r, total: num(r.total), closed: num(r.closed), avgFirstResponse: num(r.avgFirstResponse), avgHandle: num(r.avgHandle) })),
      byAgent: byAgent.map((r: any) => ({ ...r, total: num(r.total), closed: num(r.closed), avgFirstResponse: num(r.avgFirstResponse), avgHandle: num(r.avgHandle), csat: num(r.csat, 2) })),
      byDay: [...days.values()].sort((a, b) => a.day.localeCompare(b.day)),
    };
  }

  /** Planilha com um atendimento por linha (até 50 mil). Pede a permissão de exportar e fica na auditoria. */
  @Can('reports.export')
  @Get('export')
  @Header('Cache-Control', 'no-store')
  async export(@CurrentUser() user: AuthUser, @Query() q: ReportQuery, @Res() res: Response) {
    const { from, to, params, where } = this.scope(user, q);
    const rows = await this.ds.query(`
      SELECT c.number, c."createdAt", c.status, c.priority, c."reopenCount", c."firstResponseAt", c."queuedAt", c."assignedAt", c."closedAt", c."csatScore",
             ch.name AS channel, ch.type AS "channelType", d.name AS department, u.name AS agent, ct.name AS contact
        FROM conversations c
        JOIN channels ch ON ch.id = c."channelId" JOIN contacts ct ON ct.id = c."contactId"
        LEFT JOIN departments d ON d.id = c."departmentId" LEFT JOIN users u ON u.id = c."assignedUserId"
       WHERE ${where} ORDER BY c."createdAt" DESC LIMIT ${MAX_EXPORT}`, params);
    const sec = (a: Date | null, b: Date | null) => (a && b ? Math.round((new Date(a).getTime() - new Date(b).getTime()) / 1000) : '');
    const head = ['Protocolo', 'Abertura', 'Situação', 'Prioridade', 'Reaberturas', 'Canal', 'Setor', 'Atendente', 'Contato', 'Primeira resposta (s)', 'Espera na fila (s)', 'Duração do atendimento (s)', 'Encerramento', 'Nota CSAT'];
    const lines = [head.join(';')];
    for (const r of rows) {
      lines.push([
        protocolOf({ number: r.number, createdAt: new Date(r.createdAt) }), r.createdAt, r.status, ['normal', 'alta', 'urgente'][r.priority] ?? '', r.reopenCount, r.channel, r.department ?? '', r.agent ?? '', r.contact,
        sec(r.firstResponseAt, r.queuedAt ?? r.createdAt), sec(r.assignedAt, r.queuedAt), sec(r.closedAt, r.assignedAt ?? r.createdAt), r.closedAt ?? '', r.csatScore ?? '',
      ].map(csvCell).join(';'));
    }
    await this.audit.log({ tenantId: user.tenantId, userId: user.id, action: 'report.export', entity: 'report', meta: { rows: rows.length, from, to } });
    res.setHeader('Content-Type', 'text/csv; charset=utf-8');
    res.setHeader('Content-Disposition', 'attachment; filename="atendimentos.csv"');
    res.send('\uFEFF' + lines.join('\r\n'));
  }
}
