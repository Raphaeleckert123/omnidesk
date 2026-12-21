import { BadRequestException, Injectable } from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { Repository } from 'typeorm';
import type { AuthUser } from '../common/types.js';
import { Channel, Department, Tenant, User, VoiceCall } from '../entities/index.js';
import { VoiceAnalyticsService } from './voice-analytics.service.js';

/**
 * Relatórios de telefonia (período, por dia/hora/setor/atendente, CSV) e a meta de nível de serviço do canal.
 * Só lê o banco: não toca em chamadas ao vivo (isso é o `VoiceService`).
 */
@Injectable()
export class VoiceReportsService {
  constructor(
    @InjectRepository(Channel) private readonly channels: Repository<Channel>,
    @InjectRepository(Department) private readonly departments: Repository<Department>,
    @InjectRepository(Tenant) private readonly tenants: Repository<Tenant>,
    @InjectRepository(User) private readonly users: Repository<User>,
    @InjectRepository(VoiceCall) private readonly calls: Repository<VoiceCall>,
    private readonly analytics: VoiceAnalyticsService,
  ) {}

  /** Fuso usado nos relatórios e nos números "de hoje". */
  async timezone(tenantId: string) {
    const t = await this.tenants.findOneBy({ id: tenantId });
    return t?.settings?.businessHours?.timezone || 'America/Sao_Paulo';
  }

  async slaSeconds(tenantId: string) {
    const ch = await this.channels.findOne({ where: { tenantId, type: 'voice' }, order: { createdAt: 'ASC' } });
    return ch?.settings?.voice?.slaSeconds ?? 20;
  }

  /**
   * Relatório de telefonia do período (datas no fuso da empresa): totais, por dia, por hora, por setor e por
   * atendente. Recebidas: atendidas, abandonadas, nível de serviço, TME e TMA. Saída: tentativas, completadas, TMA.
   */
  async build(user: AuthUser, fromDay: string, toDay: string) {
    const day = /^\d{4}-\d{2}-\d{2}$/;
    if (!day.test(fromDay) || !day.test(toDay)) throw new BadRequestException('Use datas no formato AAAA-MM-DD');
    const span = (Date.parse(toDay) - Date.parse(fromDay)) / 86_400_000;
    if (!(span >= 0) || span > 366) throw new BadRequestException('Período inválido (máximo de 1 ano)');
    const tenantId = user.tenantId;
    const tz = await this.timezone(tenantId);
    const sla = await this.slaSeconds(tenantId);
    // Agregado no banco: um relatório de um ano de call center não cabe na memória linha a linha.
    const metrics = `
      count(*) FILTER (WHERE direction = 'in')::int AS received,
      count(*) FILTER (WHERE direction = 'in' AND "answeredAt" IS NOT NULL)::int AS answered,
      count(*) FILTER (WHERE direction = 'in' AND status IN ('abandoned', 'unanswered'))::int AS abandoned,
      count(*) FILTER (WHERE direction = 'in' AND status = 'closed_hours')::int AS "closedHours",
      count(*) FILTER (WHERE direction = 'in' AND "answeredAt" IS NOT NULL AND coalesce("waitSeconds", 0) <= $4)::int AS "inSla",
      count(*) FILTER (WHERE direction = 'in' AND status IN ('abandoned', 'unanswered') AND coalesce("waitSeconds", 0) > 5)::int AS "lateAbandoned",
      coalesce(round(avg("waitSeconds") FILTER (WHERE direction = 'in' AND "answeredAt" IS NOT NULL)), 0)::int AS "averageWaitSeconds",
      coalesce(round(avg("talkSeconds") FILTER (WHERE direction = 'in' AND "talkSeconds" IS NOT NULL)), 0)::int AS "averageTalkSeconds",
      coalesce(max("waitSeconds") FILTER (WHERE direction = 'in'), 0)::int AS "longestWaitSeconds",
      count(*) FILTER (WHERE direction = 'out')::int AS outbound,
      count(*) FILTER (WHERE direction = 'out' AND "answeredAt" IS NOT NULL)::int AS "outboundConnected",
      coalesce(round(avg("talkSeconds") FILTER (WHERE direction = 'out' AND "talkSeconds" IS NOT NULL)), 0)::int AS "averageOutboundTalkSeconds",
      coalesce(sum("talkSeconds"), 0)::int AS "totalTalkSeconds"`;
    const where = `"tenantId" = $1 AND "startedAt" >= ($2::date::timestamp AT TIME ZONE $5) AND "startedAt" < (($3::date + 1)::timestamp AT TIME ZONE $5)`;
    const args = [tenantId, fromDay, toDay, sla, tz];
    const q = (group: string, key: string) => this.calls.query(
      `SELECT ${key} AS key, ${metrics} FROM voice_calls WHERE ${where} ${group ? `GROUP BY 1 ORDER BY 1` : ''}`, args,
    ) as Promise<Record<string, string | number | null>[]>;
    const [[total], byDay, byHour, byDept, byAgent, depts, users] = await Promise.all([
      q('', 'NULL'),
      q('g', `to_char("startedAt" AT TIME ZONE $5, 'YYYY-MM-DD')`),
      q('g', `extract(hour FROM "startedAt" AT TIME ZONE $5)::int`),
      q('g', `"departmentId"`),
      q('g', `"agentUserId"`),
      this.departments.find({ where: { tenantId }, select: { id: true, name: true } }),
      this.users.find({ where: { tenantId }, select: { id: true, name: true } }),
    ]);
    const finish = (r: Record<string, string | number | null>): Record<string, string | number | null> => {
      const n = (k: string) => Number(r[k] ?? 0);
      const base = n('answered') + n('lateAbandoned');
      const { key: _key, ...rest } = r;
      return { ...rest, serviceLevel: base ? Math.round((n('inSla') / base) * 100) : null, abandonRate: n('received') ? Math.round((n('abandoned') / n('received')) * 100) : null };
    };
    const dn = new Map(depts.map((d) => [d.id, d.name]));
    const un = new Map(users.map((u) => [u.id, u.name]));
    const more = await this.analytics.build({ tenantId, from: fromDay, to: toDay, tz, slaSeconds: sla });
    // TMO: conversa média + pós-atendimento médio (o tempo que cada ligação ocupa o atendente).
    const wrap = (list: typeof more.agentTime) => {
      const count = list.reduce((n, a) => n + a.wrapups, 0);
      return count ? Math.round(list.reduce((n, a) => n + a.wrapupSeconds, 0) / count) : 0;
    };
    return {
      ...more,
      agentTime: more.agentTime.map((a) => {
        const talk = Number(byAgent.find((r) => r.key === a.userId)?.averageTalkSeconds ?? 0);
        return { ...a, averageTalkSeconds: talk, averageHandleSeconds: talk ? talk + wrap([a]) : 0 };
      }),
      averageHandleSeconds: Number(total!.averageTalkSeconds) ? Number(total!.averageTalkSeconds) + wrap(more.agentTime) : 0,
      from: fromDay, to: toDay, timezone: tz, slaSeconds: sla,
      total: finish(total!),
      byDay: byDay.map((r) => finish({ ...r, day: r.key })),
      byHour: byHour.map((r) => finish({ ...r, hour: r.key })),
      byDepartment: byDept.map((r) => finish({ ...r, departmentId: r.key, name: r.key ? dn.get(String(r.key)) ?? 'Setor removido' : 'Sem setor' })),
      byAgent: byAgent.filter((r) => r.key).map((r) => finish({ ...r, userId: r.key, name: un.get(String(r.key)) ?? 'Usuário removido' })),
    };
  }

  /** O mesmo relatório em CSV (planilha), uma linha por dia, setor e atendente. */
  async csv(user: AuthUser, fromDay: string, toDay: string) {
    const r = await this.build(user, fromDay, toDay);
    const cols = ['received', 'answered', 'abandoned', 'abandonRate', 'serviceLevel', 'averageWaitSeconds', 'averageTalkSeconds', 'longestWaitSeconds', 'closedHours', 'outbound', 'outboundConnected', 'averageOutboundTalkSeconds', 'totalTalkSeconds'] as const;
    const head = ['tipo', 'item', 'recebidas', 'atendidas', 'abandonadas', 'abandono_%', 'nivel_servico_%', 'tme_s', 'tma_s', 'maior_espera_s', 'fora_horario', 'saida_tentativas', 'saida_completadas', 'saida_tma_s', 'tempo_total_falado_s'];
    // Texto vindo de cadastro (nome de setor/atendente) não pode virar fórmula na planilha.
    const cell = (v: unknown) => {
      let t = v == null ? '' : String(v);
      if (/^[=+\-@\t\r]/.test(t)) t = `'${t}`;
      return /[";\n,]/.test(t) ? `"${t.replace(/"/g, '""')}"` : t;
    };
    const line = (kind: string, item: unknown, row: Record<string, unknown>) => [kind, item, ...cols.map((c) => row[c])].map(cell).join(',');
    const table = (title: string[], rows: unknown[][]) => (rows.length ? ['', title.join(','), ...rows.map((x) => x.map(cell).join(','))] : []);
    return [
      head.join(','),
      line('total', `${r.from} a ${r.to}`, r.total),
      ...r.byDay.map((x) => line('dia', x.day, x)),
      ...r.byDepartment.map((x) => line('setor', x.name, x)),
      ...r.byAgent.map((x) => line('atendente', x.name, x)),
      ...table(['fila', 'entradas', 'atendidas', 'abandonadas', 'estouro_de_tempo', 'fila_cheia', 'sem_atendente', 'fora_horario', 'retorno', 'transferidas', 'nivel_servico_%', 'meta_%', 'meta_s', 'tme_s', 'maior_espera_s'],
        r.byQueue.map((x) => { const q = x as Record<string, unknown>; return ['name', 'entries', 'answered', 'abandoned', 'timeout', 'full', 'empty', 'closed', 'callback', 'transfer', 'serviceLevel', 'slaTarget', 'slaSeconds', 'averageWaitSeconds', 'longestWaitSeconds'].map((k) => q[k]); })),
      ...table(['tempo_do_atendente', 'conectado_s', 'livre_s', 'tocando_s', 'em_ligacao_s', 'pos_atendimento_s', 'pausa_s', 'pausas', 'nao_atendidas', 'ocupacao_%', 'utilizacao_%', 'tma_s', 'tmo_s'],
        r.agentTime.map((a) => [a.name, a.loggedSeconds, a.availableSeconds, a.ringingSeconds, a.oncallSeconds, a.wrapupSeconds, a.pausedSeconds, a.pauses, a.missed, a.occupancy, a.utilization, a.averageTalkSeconds, a.averageHandleSeconds])),
      ...table(['motivo_de_pausa', 'tempo_s', 'vezes'], r.pauses.map((x) => [x.reason, x.seconds, x.times])),
      ...table(['espera_de_s', 'espera_ate_s', 'atendidas', 'abandonadas'], r.waitBands.map((b) => [b.from, b.to, b.answered, b.abandoned])),
      ...table(['linha', 'recebidas', 'feitas', 'completadas', 'asr_%', 'ner_%', 'pico_simultaneas', 'pico_por_segundo', 'mos', 'perda_%'],
        r.trunks.map((t) => [t.name, t.received, t.attempts, t.connected, t.asr, t.ner, t.peakConcurrent, t.peakPerSecond, t.mos, t.lossPct])),
      ...table(['ddd', 'recebidas', 'feitas', 'atendidas'], r.areas.map((a) => [a.area, a.received, a.outbound, a.answered])),
    ].join('\r\n') + '\r\n';
  }
}
