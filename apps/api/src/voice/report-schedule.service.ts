import { BadRequestException, Injectable, Logger, OnModuleDestroy, OnModuleInit } from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { Repository } from 'typeorm';
import { AuditService } from '../audit/audit.service.js';
import { EmailService } from '../channels/email.service.js';
import type { AuthUser } from '../common/types.js';
import { Channel, Tenant } from '../entities/index.js';
import type { VoiceReportSchedule } from '../entities/tenant.entity.js';
import { RedisService } from '../common/redis.service.js';
import { VoiceReportsService } from './voice-reports.service.js';

const TICK_MS = Math.max(1_000, Number(process.env.VOIP_REPORT_TICK_MS) || 60_000);
/** Depois de uma falha (ou enquanto envia), só tenta de novo passado este tempo. */
const RETRY_SECONDS = 3600;

const day = (d: Date) => d.toISOString().slice(0, 10);

/** Último período completo antes de `now`, no fuso da empresa. */
export function lastPeriod(frequency: VoiceReportSchedule['frequency'], now: Date, tz: string) {
  const parts = new Intl.DateTimeFormat('en-CA', { timeZone: tz, year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', hourCycle: 'h23' }).formatToParts(now);
  const get = (type: string) => Number(parts.find((p) => p.type === type)!.value);
  const today = new Date(Date.UTC(get('year'), get('month') - 1, get('day')));
  const shift = (d: Date, days: number) => new Date(d.getTime() + days * 86_400_000);
  let from: Date;
  let to: Date;
  if (frequency === 'daily') {
    from = to = shift(today, -1);
  } else if (frequency === 'weekly') {
    const monday = shift(today, -((today.getUTCDay() + 6) % 7));
    from = shift(monday, -7);
    to = shift(monday, -1);
  } else {
    to = shift(new Date(Date.UTC(today.getUTCFullYear(), today.getUTCMonth(), 1)), -1);
    from = new Date(Date.UTC(to.getUTCFullYear(), to.getUTCMonth(), 1));
  }
  // Na própria virada do período, espera a hora escolhida; atrasado (servidor fora do ar), envia logo.
  const firstDay = day(shift(to, 1)) === day(today);
  return { from: day(from), to: day(to), key: `${frequency}:${day(from)}`, hour: get('hour'), firstDay };
}

@Injectable()
export class VoiceReportScheduleService implements OnModuleInit, OnModuleDestroy {
  private readonly logger = new Logger(VoiceReportScheduleService.name);
  private timer?: NodeJS.Timeout;

  constructor(
    private readonly reports: VoiceReportsService,
    private readonly email: EmailService,
    private readonly redis: RedisService,
    private readonly audit: AuditService,
    @InjectRepository(Tenant) private readonly tenants: Repository<Tenant>,
    @InjectRepository(Channel) private readonly channels: Repository<Channel>,
  ) {}

  onModuleInit() {
    this.timer = setInterval(() => void this.tick().catch((e) => this.logger.error(`Relatório agendado: ${(e as Error).message}`)), TICK_MS);
    this.timer.unref();
  }

  onModuleDestroy() { clearInterval(this.timer); }

  async get(tenantId: string) {
    const t = await this.tenants.findOneByOrFail({ id: tenantId });
    const s = t.settings?.voiceReport;
    const channels = await this.channels.find({ where: { tenantId, type: 'email', active: true }, select: { id: true, name: true } });
    return {
      enabled: s?.enabled ?? false, frequency: s?.frequency ?? 'weekly', hour: s?.hour ?? 7, recipients: s?.recipients ?? [],
      channelId: s?.channelId ?? '', lastError: s?.lastError ?? '', channels: channels.map((c) => ({ id: c.id, name: c.name })),
    };
  }

  async save(user: AuthUser, dto: Omit<VoiceReportSchedule, 'lastSent' | 'lastError'>, ip: string) {
    const t = await this.tenants.findOneByOrFail({ id: user.tenantId });
    const recipients = [...new Set(dto.recipients.map((r) => r.trim().toLowerCase()).filter(Boolean))];
    if (dto.enabled) {
      if (!recipients.length) throw new BadRequestException('Informe ao menos um e-mail de destino');
      if (!(await this.channels.existsBy({ id: dto.channelId, tenantId: user.tenantId, type: 'email' }))) {
        throw new BadRequestException('Escolha um canal de e-mail para enviar');
      }
    }
    // Ao ligar (ou trocar a frequência), o primeiro envio é o do próximo período, não o que já passou.
    const current = lastPeriod(dto.frequency, new Date(), this.timezone(t)).key;
    const old = t.settings?.voiceReport;
    const lastSent = old?.enabled && old.frequency === dto.frequency ? old.lastSent : current;
    await this.write(user.tenantId, { enabled: dto.enabled, frequency: dto.frequency, hour: dto.hour, recipients, channelId: dto.channelId, lastSent });
    await this.audit.log({ tenantId: user.tenantId, userId: user.id, action: 'voice.report_schedule', entity: 'tenant', entityId: user.tenantId, meta: { enabled: dto.enabled, frequency: dto.frequency, recipients: recipients.length }, ip });
    return this.get(user.tenantId);
  }

  /** "Enviar agora": o último período completo, sem mexer no agendamento. */
  async sendNow(user: AuthUser, ip: string) {
    const t = await this.tenants.findOneByOrFail({ id: user.tenantId });
    const s = t.settings?.voiceReport;
    if (!s?.channelId || !s.recipients.length) throw new BadRequestException('Salve o canal e os e-mails de destino antes de enviar');
    if (!(await this.redis.client.set(`v:report-now:${t.id}`, '1', 'EX', 60, 'NX'))) throw new BadRequestException('Aguarde um minuto para enviar de novo');
    const period = lastPeriod(s.frequency, new Date(), this.timezone(t));
    try {
      await this.deliver(t, s, period.from, period.to);
    } catch (err) {
      throw new BadRequestException(`O e-mail não foi enviado: ${(err as Error).message.slice(0, 200)}`);
    }
    await this.audit.log({ tenantId: t.id, userId: user.id, action: 'voice.report_send', entity: 'tenant', entityId: t.id, meta: { from: period.from, to: period.to }, ip });
    return { ok: true, from: period.from, to: period.to };
  }

  private timezone(t: Tenant) {
    return t.settings?.businessHours?.timezone || 'America/Sao_Paulo';
  }

  private write(tenantId: string, s: VoiceReportSchedule) {
    return this.tenants.query(`UPDATE tenants SET settings = jsonb_set(settings, '{voiceReport}', $2::jsonb) WHERE id = $1`, [tenantId, JSON.stringify(s)]);
  }

  private async deliver(t: Tenant, s: VoiceReportSchedule, from: string, to: string) {
    // O relatório é montado com o mesmo código da tela; o "usuário" aqui só identifica a empresa.
    const asTenant = { tenantId: t.id } as AuthUser;
    const report = await this.reports.build(asTenant, from, to);
    const csv = await this.reports.csv(asTenant, from, to);
    const br = (d: string) => d.split('-').reverse().join('/');
    const period = from === to ? br(from) : `${br(from)} a ${br(to)}`;
    const n = (v: unknown) => (v == null ? '—' : String(v));
    const total = report.total as Record<string, number | null>;
    const text = [
      `Relatório de telefonia de ${t.name} — ${period}`, '',
      `Recebidas: ${n(total.received)}`, `Atendidas: ${n(total.answered)}`, `Abandonadas: ${n(total.abandoned)} (${n(total.abandonRate)}%)`,
      `Nível de serviço (${report.slaSeconds} s): ${n(total.serviceLevel)}%`, `Espera média: ${n(total.averageWaitSeconds)} s`,
      `Conversa média: ${n(total.averageTalkSeconds)} s`, `Ligações feitas: ${n(total.outbound)}`, '', 'O detalhamento está na planilha anexa.',
    ].join('\n');
    await this.email.sendReport(s.channelId, s.recipients, `Relatório de telefonia — ${period}`, text, { name: `telefonia-${from}-a-${to}.csv`, content: `\ufeff${csv}` });
  }

  private async tick() {
    const tenants = await this.tenants.createQueryBuilder('t').where(`t.settings->'voiceReport'->>'enabled' = 'true'`).getMany();
    for (const t of tenants) {
      const s = t.settings.voiceReport!;
      const p = lastPeriod(s.frequency, new Date(), this.timezone(t));
      if (s.lastSent === p.key || (p.firstDay && p.hour < s.hour)) continue;
      // Só uma instância envia; em caso de falha, a próxima tentativa é daqui a uma hora.
      if (!(await this.redis.client.set(`v:report:${t.id}:${p.key}`, '1', 'EX', RETRY_SECONDS, 'NX'))) continue;
      try {
        await this.deliver(t, s, p.from, p.to);
        await this.write(t.id, { ...s, lastSent: p.key, lastError: '' });
      } catch (err) {
        this.logger.warn(`Relatório agendado da empresa ${t.id} não enviado: ${(err as Error).message}`);
        await this.write(t.id, { ...s, lastError: (err as Error).message.slice(0, 200) });
      }
    }
  }
}
