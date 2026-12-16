import { BadRequestException, ConflictException, Injectable, Logger, NotFoundException, type OnModuleDestroy, type OnModuleInit } from '@nestjs/common';
import { InjectDataSource, InjectRepository } from '@nestjs/typeorm';
import { DataSource, In, Repository, type EntityManager } from 'typeorm';
import { AuditService } from '../audit/audit.service.js';
import { RedisService } from '../common/redis.service.js';
import { parseCsv, standardFields } from '../common/csv.js';
import { cleanDocument, formatDocument } from '../common/documents.js';
import { normalizePhone, phoneKey } from '../common/phone.js';
import type { AuthUser } from '../common/types.js';
import { Campaign, CampaignListRow, CampaignSend, Channel, Contact, Customer } from '../entities/index.js';
import type { CampaignAudience, CampaignRepeat, CampaignStatus, CampaignTemplate } from '../entities/campaign.entity.js';
import { CustomersService } from '../customers/customers.service.js';
import { renderTemplate, templateVariableCount, WhatsAppClient, type WaTemplate } from '../whatsapp/whatsapp.client.js';

export interface CampaignInput {
  name?: string;
  channelId?: string;
  template?: CampaignTemplate;
  audience?: CampaignAudience;
  /** Lista CSV (público "csv"). */
  csv?: string;
  /** Também cadastra/atualiza os contatos do CSV na base de clientes. */
  saveToBase?: boolean;
  /** Quando começar: ISO; null/ausente = agora. */
  startAt?: string | null;
  repeat?: CampaignRepeat;
  ratePerMinute?: number;
  replyTagId?: string | null;
  /** Salva como rascunho, sem agendar. */
  draft?: boolean;
}

interface Recipient { phone: string; key: string; customerId: string | null; fields: Record<string, string> }

/** Palavras que, respondidas a uma campanha, descadastram o cliente dos próximos disparos. */
const STOP_WORDS = new Set(['sair', 'parar', 'pare', 'stop', 'cancelar', 'descadastrar', 'nao quero', 'não quero']);
const REPLY_WINDOW_MS = 7 * 24 * 3600_000;
const TICK_MS = Math.max(Number(process.env.CAMPAIGN_TICK_MS) || 5_000, 500);
const MAX_AUDIENCE = 50_000;
const STUCK_MS = 10 * 60_000;

/** Disparos em massa de templates do WhatsApp, únicos ou recorrentes (rotinas). */
@Injectable()
export class CampaignsService implements OnModuleInit, OnModuleDestroy {
  private readonly logger = new Logger('Campanhas');
  private timer: NodeJS.Timeout | null = null;
  private busy = false;

  constructor(
    private readonly audit: AuditService,
    private readonly redis: RedisService,
    private readonly whatsapp: WhatsAppClient,
    private readonly customersService: CustomersService,
    @InjectDataSource() private readonly ds: DataSource,
    @InjectRepository(Campaign) private readonly campaigns: Repository<Campaign>,
    @InjectRepository(CampaignListRow) private readonly list: Repository<CampaignListRow>,
    @InjectRepository(CampaignSend) private readonly sends: Repository<CampaignSend>,
    @InjectRepository(Customer) private readonly customers: Repository<Customer>,
    @InjectRepository(Channel) private readonly channels: Repository<Channel>,
  ) {}

  onModuleInit() {
    this.timer = setInterval(() => void this.tick(), TICK_MS);
    this.timer.unref();
  }

  onModuleDestroy() {
    if (this.timer) clearInterval(this.timer);
  }

  // ---------------- Consulta ----------------

  private async stats(ids: { id: string; run: number }[]) {
    const map = new Map<string, Record<string, number>>();
    if (!ids.length) return map;
    const rows: { campaignId: string; status: string; replied: string; n: string }[] = await this.sends.query(
      `SELECT s."campaignId", s.status, count(*) FILTER (WHERE s."repliedAt" IS NOT NULL) AS replied, count(*) AS n
         FROM campaign_sends s JOIN unnest($1::uuid[], $2::int[]) AS x(id, run) ON x.id = s."campaignId" AND x.run = s.run
        GROUP BY s."campaignId", s.status`, [ids.map((i) => i.id), ids.map((i) => i.run)]);
    for (const r of rows) {
      const m = map.get(r.campaignId) ?? { total: 0, replied: 0 };
      m[r.status] = Number(r.n);
      m.total! += Number(r.n);
      m.replied! += Number(r.replied);
      map.set(r.campaignId, m);
    }
    return map;
  }

  private view(c: Campaign, stats?: Record<string, number>, extra: Record<string, unknown> = {}) {
    return {
      id: c.id, name: c.name, channelId: c.channelId, template: c.template, audience: c.audience, status: c.status, repeat: c.repeat,
      nextRunAt: c.nextRunAt, lastRunAt: c.lastRunAt, run: c.run, ratePerMinute: c.ratePerMinute, replyTagId: c.replyTagId,
      createdAt: c.createdAt, updatedAt: c.updatedAt, stats: stats ?? { total: 0, replied: 0 }, ...extra,
    };
  }

  async listAll(user: AuthUser) {
    const rows = await this.campaigns.find({ where: { tenantId: user.tenantId }, order: { createdAt: 'DESC' }, take: 200 });
    const stats = await this.stats(rows.map((r) => ({ id: r.id, run: r.run })));
    return rows.map((r) => this.view(r, stats.get(r.id)));
  }

  private async own(user: AuthUser, id: string) {
    const c = await this.campaigns.findOneBy({ id, tenantId: user.tenantId });
    if (!c) throw new NotFoundException('Campanha não encontrada');
    return c;
  }

  async get(user: AuthUser, id: string) {
    const c = await this.own(user, id);
    const stats = await this.stats([{ id: c.id, run: c.run }]);
    const listSize = c.audience.source === 'csv' ? await this.list.countBy({ campaignId: c.id }) : null;
    return this.view(c, stats.get(c.id), { listSize });
  }

  async listSends(user: AuthUser, id: string, q: { status?: string; run?: number; limit?: number; offset?: number }) {
    const c = await this.own(user, id);
    const where: Record<string, unknown> = { campaignId: c.id, run: Number(q.run) || c.run };
    if (q.status) where.status = q.status;
    const [rows, total] = await this.sends.findAndCount({
      where, order: { createdAt: 'ASC' }, take: Math.min(Math.max(Number(q.limit) || 100, 1), 500), skip: Math.max(Number(q.offset) || 0, 0),
    });
    return {
      total,
      items: rows.map((s) => ({ id: s.id, phone: s.phone, name: s.fields?.nome ?? null, status: s.status, error: s.error, sentAt: s.sentAt, repliedAt: s.repliedAt })),
    };
  }

  // ---------------- Cadastro ----------------

  private async validate(user: AuthUser, dto: CampaignInput, current?: Campaign) {
    const patch: Partial<Campaign> = {};
    if (dto.name !== undefined) {
      const name = dto.name.trim().slice(0, 80);
      if (!name) throw new BadRequestException('Informe o nome da campanha');
      patch.name = name;
    }
    const channelId = dto.channelId ?? current?.channelId;
    if (dto.channelId !== undefined) {
      const ch = await this.channels.findOneBy({ id: dto.channelId, tenantId: user.tenantId });
      if (!ch || ch.type !== 'whatsapp') throw new BadRequestException('Escolha um canal de WhatsApp');
      patch.channelId = ch.id;
    }
    if (dto.template !== undefined || dto.channelId !== undefined) {
      const tpl = dto.template ?? current?.template;
      if (!tpl?.name) throw new BadRequestException('Escolha o template');
      const t = await this.findTemplate(channelId!, tpl.name, tpl.language);
      if (!t) throw new BadRequestException('Template não encontrado ou não aprovado neste canal');
      const n = templateVariableCount(t);
      const variables = (tpl.variables ?? []).slice(0, n).map((v) => String(v ?? '').slice(0, 500));
      if (variables.length < n || variables.some((v) => !v.trim())) throw new BadRequestException(`Preencha as ${n} variáveis do template`);
      patch.template = { name: t.name, language: t.language, variables };
    }
    if (dto.audience !== undefined) {
      const source = dto.audience.source === 'csv' ? 'csv' : 'base';
      const tagIds = source === 'base' ? await this.customersService.validTags(user.tenantId, dto.audience.tagIds, 'customer') : [];
      patch.audience = { source, tagIds, tagMode: dto.audience.tagMode === 'all' ? 'all' : 'any' };
    }
    if (dto.repeat !== undefined) {
      if (!['none', 'daily', 'weekly', 'monthly'].includes(dto.repeat)) throw new BadRequestException('Repetição inválida');
      patch.repeat = dto.repeat;
    }
    if (dto.ratePerMinute !== undefined) patch.ratePerMinute = Math.min(Math.max(Math.round(dto.ratePerMinute) || 60, 1), 1000);
    if (dto.replyTagId !== undefined) {
      patch.replyTagId = dto.replyTagId ? (await this.customersService.validTags(user.tenantId, [dto.replyTagId], 'conversation'))[0]! : null;
    }
    if (dto.startAt !== undefined) {
      const at = dto.startAt ? new Date(dto.startAt) : new Date();
      if (Number.isNaN(at.getTime())) throw new BadRequestException('Data de início inválida');
      patch.nextRunAt = at;
    }
    return patch;
  }

  private async findTemplate(channelId: string, name: string, language?: string): Promise<WaTemplate | undefined> {
    const list = await this.whatsapp.listTemplates(channelId);
    return list.find((t) => t.name === name && (!language || t.language === language));
  }

  /** Lê o CSV de destinatários: precisa de uma coluna de telefone; as demais viram campos ({{coluna}}). */
  private parseList(csv: string) {
    const { rows } = parseCsv(csv, MAX_AUDIENCE);
    const out: { phone: string; fields: Record<string, string> }[] = [];
    const errors: { line: number; error: string }[] = [];
    const seen = new Set<string>();
    for (const [i, row] of rows.entries()) {
      const f = standardFields(row);
      const phone = f.phone ? normalizePhone(f.phone) : null;
      if (!phone) { if (errors.length < 200) errors.push({ line: i + 2, error: f.phone ? 'telefone inválido' : 'sem telefone' }); continue; }
      const key = phoneKey(phone)!;
      if (seen.has(key)) continue;
      seen.add(key);
      const fields: Record<string, string> = {};
      for (const [k, v] of Object.entries(row)) if (k && v) fields[k.slice(0, 40)] = String(v).slice(0, 300);
      if (f.name) fields.nome = f.name.slice(0, 120);
      if (f.document) fields.documento = f.document.slice(0, 30);
      fields.telefone = phone;
      out.push({ phone, fields });
    }
    if (!out.length) throw new BadRequestException('Nenhum telefone válido no arquivo (é preciso uma coluna "telefone", "celular" ou "whatsapp")');
    return { rows: out, errors };
  }

  async create(user: AuthUser, dto: CampaignInput) {
    if (!dto.name || !dto.channelId || !dto.template || !dto.audience) throw new BadRequestException('Informe nome, canal, template e público');
    const patch = await this.validate(user, dto);
    const parsed = patch.audience!.source === 'csv' ? this.parseList(dto.csv ?? '') : null;
    const c = await this.ds.transaction(async (em) => {
      const c = await em.save(Campaign, em.create(Campaign, {
        repeat: 'none', ratePerMinute: 60, replyTagId: null, ...patch, tenantId: user.tenantId, createdBy: user.id, run: 0,
        status: dto.draft ? 'draft' : 'scheduled', nextRunAt: dto.draft ? null : (patch.nextRunAt ?? new Date()),
      }));
      if (parsed) await this.saveList(em, c.id, parsed.rows);
      return c;
    });
    let imported: unknown = null;
    if (parsed && dto.saveToBase) imported = await this.customersService.importCsv(user, dto.csv!, []);
    await this.audit.log({ tenantId: user.tenantId, userId: user.id, action: 'campaign.create', entity: 'campaign', entityId: c.id, meta: { source: c.audience.source, list: parsed?.rows.length ?? null } });
    return { ...(await this.get(user, c.id)), listErrors: parsed?.errors ?? [], imported };
  }

  private async saveList(em: EntityManager, campaignId: string, rows: { phone: string; fields: Record<string, string> }[]) {
    await em.delete(CampaignListRow, { campaignId });
    for (let i = 0; i < rows.length; i += 500) {
      await em.insert(CampaignListRow, rows.slice(i, i + 500).map((r) => ({ campaignId, phone: r.phone, fields: r.fields })));
    }
  }

  async update(user: AuthUser, id: string, dto: CampaignInput) {
    const c = await this.own(user, id);
    if (c.status === 'running') throw new ConflictException('Pause a campanha antes de alterá-la');
    const patch = await this.validate(user, dto, c);
    if (dto.draft) { patch.status = 'draft'; patch.nextRunAt = null; }
    // Nova data de início reagenda (rascunho, concluída ou cancelada voltam a valer).
    else if (dto.startAt !== undefined && c.status !== 'paused') patch.status = 'scheduled';
    const source = patch.audience?.source ?? c.audience.source;
    const parsed = source === 'csv' && dto.csv ? this.parseList(dto.csv) : null;
    if (source === 'csv' && !parsed && c.audience.source !== 'csv') throw new BadRequestException('Envie o arquivo CSV com os destinatários');
    await this.ds.transaction(async (em) => {
      if (Object.keys(patch).length) await em.update(Campaign, c.id, patch);
      if (parsed) await this.saveList(em, c.id, parsed.rows);
      if (source === 'base' && c.audience.source === 'csv') await em.delete(CampaignListRow, { campaignId: c.id });
    });
    if (parsed && dto.saveToBase) await this.customersService.importCsv(user, dto.csv!, []);
    await this.audit.log({ tenantId: user.tenantId, userId: user.id, action: 'campaign.update', entity: 'campaign', entityId: c.id, meta: { fields: Object.keys(patch) } });
    return { ...(await this.get(user, c.id)), listErrors: parsed?.errors ?? [] };
  }

  async remove(user: AuthUser, id: string) {
    const c = await this.own(user, id);
    if (c.status === 'running') throw new ConflictException('Pause ou cancele a campanha antes de excluí-la');
    await this.ds.transaction(async (em) => {
      await em.delete(CampaignSend, { campaignId: c.id });
      await em.delete(CampaignListRow, { campaignId: c.id });
      await em.delete(Campaign, c.id);
    });
    await this.audit.log({ tenantId: user.tenantId, userId: user.id, action: 'campaign.delete', entity: 'campaign', entityId: c.id });
  }

  // ---------------- Ações ----------------

  async action(user: AuthUser, id: string, action: 'start' | 'pause' | 'resume' | 'cancel') {
    const c = await this.own(user, id);
    const pending = await this.sends.existsBy({ campaignId: c.id, run: c.run, status: In(['pending', 'sending']) });
    let patch: Partial<Campaign>;
    if (action === 'start') {
      if (c.status === 'running') throw new ConflictException('A campanha já está em andamento');
      patch = { status: 'scheduled', nextRunAt: new Date() };
      // Execução interrompida: começar de novo abre uma nova execução.
      if (pending) await this.sends.update({ campaignId: c.id, run: c.run, status: 'pending' }, { status: 'skipped', error: 'execução substituída' });
    } else if (action === 'pause') {
      if (!['running', 'scheduled'].includes(c.status)) throw new ConflictException('Só é possível pausar campanhas agendadas ou em andamento');
      patch = { status: 'paused' };
    } else if (action === 'resume') {
      if (c.status !== 'paused') throw new ConflictException('A campanha não está pausada');
      patch = pending ? { status: 'running' } : { status: 'scheduled', nextRunAt: c.nextRunAt && c.nextRunAt > new Date() ? c.nextRunAt : new Date() };
    } else {
      if (['done', 'canceled', 'draft'].includes(c.status)) throw new ConflictException('A campanha não está ativa');
      patch = { status: 'canceled', nextRunAt: null };
      await this.sends.update({ campaignId: c.id, run: c.run, status: 'pending' }, { status: 'skipped', error: 'campanha cancelada' });
    }
    await this.campaigns.update(c.id, patch);
    await this.audit.log({ tenantId: user.tenantId, userId: user.id, action: `campaign.${action}`, entity: 'campaign', entityId: c.id });
    return this.get(user, c.id);
  }

  /** Quantos destinatários a campanha teria agora (antes de disparar). */
  async preview(user: AuthUser, dto: { audience: CampaignAudience; csv?: string }) {
    const source = dto.audience?.source === 'csv' ? 'csv' : 'base';
    if (source === 'csv') {
      const parsed = this.parseList(dto.csv ?? '');
      const optOut = await this.optedOutKeys(user.tenantId, parsed.rows.map((r) => phoneKey(r.phone)!));
      const ok = parsed.rows.filter((r) => !optOut.has(phoneKey(r.phone)!));
      return { total: ok.length, optOut: parsed.rows.length - ok.length, invalid: parsed.errors.length, errors: parsed.errors.slice(0, 20), columns: Object.keys(parsed.rows[0]!.fields), sample: ok.slice(0, 5).map((r) => r.fields) };
    }
    const tagIds = await this.customersService.validTags(user.tenantId, dto.audience.tagIds, 'customer');
    const list = await this.baseRecipients(user.tenantId, { source, tagIds, tagMode: dto.audience.tagMode });
    return { total: list.length, optOut: await this.baseOptOutCount(user.tenantId, { source, tagIds, tagMode: dto.audience.tagMode }), invalid: 0, errors: [], columns: ['nome', 'primeiro_nome', 'telefone', 'documento'], sample: list.slice(0, 5).map((r) => r.fields) };
  }

  // ---------------- Público ----------------

  private baseQuery(tenantId: string, a: CampaignAudience) {
    const qb = this.customers.createQueryBuilder('cu').where('cu.tenantId = :t', { t: tenantId }).andWhere('cu.phoneKey IS NOT NULL');
    if (a.tagIds?.length) qb.andWhere(a.tagMode === 'all' ? 'cu.tagIds @> :tags::uuid[]' : 'cu.tagIds && :tags::uuid[]', { tags: a.tagIds });
    return qb;
  }

  private async baseOptOutCount(tenantId: string, a: CampaignAudience) {
    return this.baseQuery(tenantId, a).andWhere('cu.optOut = true').getCount();
  }

  private async baseRecipients(tenantId: string, a: CampaignAudience): Promise<Recipient[]> {
    const rows = await this.baseQuery(tenantId, a).andWhere('cu.optOut = false').orderBy('cu.name', 'ASC').take(MAX_AUDIENCE).getMany();
    const seen = new Set<string>();
    const out: Recipient[] = [];
    for (const c of rows) {
      if (!c.phone || !c.phoneKey || seen.has(c.phoneKey)) continue;
      seen.add(c.phoneKey);
      out.push({ phone: c.phone, key: c.phoneKey, customerId: c.id, fields: {
        nome: c.name, primeiro_nome: c.name.split(' ')[0] ?? c.name, telefone: c.phone, documento: formatDocument(c.document) ?? '',
      } });
    }
    return out;
  }

  private async optedOutKeys(tenantId: string, keys: string[]) {
    const set = new Set<string>();
    for (let i = 0; i < keys.length; i += 5000) {
      const rows = await this.customers.find({ where: { tenantId, phoneKey: In(keys.slice(i, i + 5000)), optOut: true }, select: { id: true, phoneKey: true } });
      for (const r of rows) if (r.phoneKey) set.add(r.phoneKey);
    }
    return set;
  }

  private async csvRecipients(c: Campaign): Promise<Recipient[]> {
    const rows = await this.list.find({ where: { campaignId: c.id } });
    const keys = rows.map((r) => phoneKey(r.phone)!).filter(Boolean);
    const optOut = await this.optedOutKeys(c.tenantId, keys);
    const known = new Map<string, Customer>();
    for (let i = 0; i < keys.length; i += 5000) {
      const list = await this.customers.find({ where: { tenantId: c.tenantId, phoneKey: In(keys.slice(i, i + 5000)) } });
      for (const k of list) if (k.phoneKey && !known.has(k.phoneKey)) known.set(k.phoneKey, k);
    }
    const out: Recipient[] = [];
    for (const r of rows) {
      const key = phoneKey(r.phone);
      if (!key || optOut.has(key)) continue;
      const cust = known.get(key);
      const fields = { ...r.fields };
      if (!fields.nome && cust) fields.nome = cust.name;
      if (fields.nome && !fields.primeiro_nome) fields.primeiro_nome = fields.nome.split(' ')[0]!;
      if (fields.documento) fields.documento = formatDocument(cleanDocumentSafe(fields.documento)) ?? fields.documento;
      out.push({ phone: r.phone, key, customerId: cust?.id ?? null, fields });
    }
    return out;
  }

  // ---------------- Execução ----------------

  /** Roda a cada poucos segundos: inicia execuções vencidas e envia o próximo lote de cada campanha. */
  async tick() {
    if (this.busy) return;
    this.busy = true;
    try {
      for (let i = 0; i < 5; i++) if (!(await this.startDue())) break;
      await this.recoverStuck();
      const running = await this.campaigns.find({ where: { status: 'running' }, take: 50 });
      const paused = await this.suspendedTenants();
      for (const c of running) if (!paused.has(c.tenantId)) await this.sendBatch(c).catch((e) => this.logger.error(`Campanha ${c.id}: ${(e as Error).message}`));
    } catch (err) {
      this.logger.error(`Rotina de campanhas: ${(err as Error).message}`);
    } finally {
      this.busy = false;
    }
  }

  /** Empresas suspensas não disparam campanhas; o que ficou pela metade continua quando reativar. */
  private async suspendedTenants() {
    const rows: { id: string }[] = await this.ds.query(`SELECT id FROM tenants WHERE "suspendedAt" IS NOT NULL`);
    return new Set(rows.map((r) => r.id));
  }

  /** Abre a próxima execução de uma campanha vencida: monta a lista de envios. Devolve false se não havia nenhuma. */
  private async startDue(): Promise<boolean> {
    return this.ds.transaction(async (em) => {
      const [c] = await em.query(
        `SELECT id FROM campaigns c WHERE status = 'scheduled' AND "nextRunAt" <= now()
           AND NOT EXISTS (SELECT 1 FROM tenants t WHERE t.id = c."tenantId" AND t."suspendedAt" IS NOT NULL)
         ORDER BY "nextRunAt" LIMIT 1 FOR UPDATE SKIP LOCKED`,
      ) as { id: string }[];
      if (!c) return false;
      const camp = await em.findOneByOrFail(Campaign, { id: c.id });
      const recipients = camp.audience.source === 'csv' ? await this.csvRecipients(camp) : await this.baseRecipients(camp.tenantId, camp.audience);
      const run = camp.run + 1;
      for (let i = 0; i < recipients.length; i += 500) {
        await em.insert(CampaignSend, recipients.slice(i, i + 500).map((r) => ({
          tenantId: camp.tenantId, campaignId: camp.id, run, phone: r.phone, phoneKey: r.key, customerId: r.customerId, fields: r.fields, status: 'pending' as const,
        })));
      }
      await em.update(Campaign, camp.id, { status: 'running', run, lastRunAt: new Date() });
      this.logger.log(`Campanha "${camp.name}": execução ${run} com ${recipients.length} destinatário(s)`);
      return true;
    });
  }

  /** Envio que ficou "enviando" (processo caiu no meio): não dá para saber se saiu; marca como falha. */
  private async recoverStuck() {
    await this.sends.createQueryBuilder().update()
      .set({ status: 'failed', error: 'envio interrompido (reinício do servidor)' })
      .where(`status = 'sending' AND "createdAt" < :at AND ("sentAt" IS NULL)`, { at: new Date(Date.now() - STUCK_MS) })
      .andWhere(`id IN (SELECT id FROM campaign_sends WHERE status = 'sending' LIMIT 500)`)
      .execute();
  }

  private async sendBatch(c: Campaign) {
    // Com várias instâncias da API, só uma envia cada fatia de tempo: mantém a vazão configurada.
    const slot = Math.floor(Date.now() / TICK_MS);
    if (!(await this.redis.once(`campanha:${c.id}:${slot}`, Math.ceil(TICK_MS / 1000) * 2 + 1))) return;
    // Vazão: no máximo ratePerMinute por minuto (contador no Redis), distribuída ao longo do minuto.
    const minuteKey = `campanha:${c.id}:min:${Math.floor(Date.now() / 60_000)}`;
    const used = Number(await this.redis.client.get(minuteKey)) || 0;
    const size = Math.min(Math.max(1, Math.ceil((c.ratePerMinute * TICK_MS) / 60_000)), c.ratePerMinute - used);
    if (size <= 0) return;
    const claimed: { id: string }[] = await this.sends.query(
      `UPDATE campaign_sends SET status = 'sending' WHERE id IN (
         SELECT id FROM campaign_sends WHERE "campaignId" = $1 AND run = $2 AND status = 'pending' ORDER BY "createdAt", id LIMIT $3 FOR UPDATE SKIP LOCKED
       ) RETURNING id`, [c.id, c.run, size]).then((r: [{ id: string }[], number] | { id: string }[]) => (Array.isArray(r[0]) ? r[0] as { id: string }[] : r as { id: string }[]));
    if (!claimed.length) return this.finishIfDone(c);
    await this.redis.client.multi().incrby(minuteKey, claimed.length).expire(minuteKey, 120).exec();

    const fresh = await this.campaigns.findOneBy({ id: c.id });
    if (!fresh || fresh.status !== 'running') {
      await this.sends.update({ id: In(claimed.map((x) => x.id)) }, { status: 'pending' });
      return;
    }
    let template: WaTemplate | undefined;
    try {
      template = await this.findTemplate(c.channelId, c.template.name, c.template.language);
    } catch (err) {
      await this.sends.update({ id: In(claimed.map((x) => x.id)) }, { status: 'pending' });
      throw err;
    }
    const batch = await this.sends.findBy({ id: In(claimed.map((x) => x.id)) });
    for (const s of batch) {
      if (!template) { await this.sends.update(s.id, { status: 'failed', error: 'template não está mais aprovado' }); continue; }
      const values = c.template.variables.map((v) => fill(v, s.fields ?? {}));
      const empty = values.findIndex((v) => !v.trim());
      if (empty >= 0) { await this.sends.update(s.id, { status: 'skipped', error: `variável {{${empty + 1}}} ficou vazia` }); continue; }
      try {
        const wamid = await this.whatsapp.send(c.channelId, s.phone, {
          type: 'template',
          template: { name: template.name, language: { code: template.language }, ...(values.length ? { components: [{ type: 'body', parameters: values.map((text) => ({ type: 'text', text })) }] } : {}) },
        });
        await this.sends.update(s.id, { status: 'sent', wamid, sentAt: new Date(), body: renderTemplate(template, values).slice(0, 4000), error: null });
      } catch (err) {
        await this.sends.update(s.id, { status: 'failed', error: (err as Error).message.slice(0, 200) });
      }
    }
  }

  private async finishIfDone(c: Campaign) {
    if (await this.sends.existsBy({ campaignId: c.id, run: c.run, status: In(['pending', 'sending']) })) return;
    if (c.repeat === 'none') {
      await this.campaigns.update({ id: c.id, status: 'running' }, { status: 'done', nextRunAt: null });
      this.logger.log(`Campanha "${c.name}" concluída`);
    } else {
      const next = nextRun(c.nextRunAt ?? new Date(), c.repeat);
      await this.campaigns.update({ id: c.id, status: 'running' }, { status: 'scheduled', nextRunAt: next });
      this.logger.log(`Campanha "${c.name}": execução ${c.run} concluída; próxima em ${next.toISOString()}`);
    }
  }

  // ---------------- Retorno ----------------

  /** Atualiza o status de entrega (webhook da Meta). Nunca volta atrás (lida não vira entregue). */
  async onStatus(tenantId: string, wamid: string, status: 'sent' | 'delivered' | 'read' | 'failed', error?: string) {
    const rank = `CASE status WHEN 'sent' THEN 1 WHEN 'delivered' THEN 2 WHEN 'read' THEN 3 ELSE 0 END`;
    const target = { sent: 1, delivered: 2, read: 3, failed: 0 }[status];
    if (status === 'failed') {
      await this.sends.query(`UPDATE campaign_sends SET status = 'failed', error = $2 WHERE wamid = $1 AND "tenantId" = $3 AND status IN ('sent','sending')`, [wamid, (error ?? 'falha na entrega').slice(0, 200), tenantId]);
    } else {
      await this.sends.query(`UPDATE campaign_sends SET status = $2 WHERE wamid = $1 AND "tenantId" = $4 AND status IN ('sent','delivered','read') AND ${rank} < $3`, [wamid, status, target, tenantId]);
    }
  }

  /**
   * Primeira mensagem de um atendimento novo no WhatsApp: se o número recebeu uma campanha nos últimos 7 dias,
   * devolve qual (para avisar o atendente e etiquetar). Pedido de "SAIR" descadastra dos próximos disparos.
   */
  async replyOrigin(tenantId: string, contact: Contact, body: string, em?: EntityManager) {
    const key = phoneKey(contact.phone ?? contact.externalId);
    if (!key) return null;
    const repo = em?.getRepository(CampaignSend) ?? this.sends;
    const send = await repo.createQueryBuilder('s')
      .where('s.tenantId = :t AND s.phoneKey = :k AND s.sentAt > :since', { t: tenantId, k: key, since: new Date(Date.now() - REPLY_WINDOW_MS) })
      .andWhere(`s.status IN ('sent','delivered','read')`)
      .orderBy('s.sentAt', 'DESC').getOne();
    if (!send) return null;
    const camp = await (em?.getRepository(Campaign) ?? this.campaigns).findOneBy({ id: send.campaignId });
    if (!camp) return null;
    if (!send.repliedAt) await repo.update(send.id, { repliedAt: new Date() });

    const optOut = STOP_WORDS.has(body.trim().toLowerCase().replace(/[.!]+$/, ''));
    if (optOut) {
      const custRepo = em?.getRepository(Customer) ?? this.customers;
      const res = await custRepo.update({ tenantId, phoneKey: key }, { optOut: true });
      if (!res.affected) {
        // Sem cadastro (veio de um CSV): cria um registro mínimo só para lembrar do descadastro.
        const phone = normalizePhone(contact.phone ?? contact.externalId ?? '') ?? send.phone;
        await custRepo.save(custRepo.create({ tenantId, name: (contact.name || phone).slice(0, 120), phone, phoneKey: key, tagIds: [], optOut: true }));
      }
    }
    return { campaignId: camp.id, campaignName: camp.name, sentAt: send.sentAt!, text: send.body ?? `(template ${camp.template.name})`, tagId: camp.replyTagId, optOut };
  }
}

/** Preenche {{campo}} com os dados do destinatário. Texto sem marcadores vai como está. */
export function fill(template: string, fields: Record<string, string>): string {
  return template.replace(/\{\{\s*([\p{L}\w]+)\s*\}\}/gu, (_, k: string) => fields[k.toLowerCase()] ?? fields[k] ?? '').trim();
}

export function nextRun(from: Date, repeat: CampaignRepeat): Date {
  const d = new Date(from);
  const now = Date.now();
  do {
    if (repeat === 'daily') d.setUTCDate(d.getUTCDate() + 1);
    else if (repeat === 'weekly') d.setUTCDate(d.getUTCDate() + 7);
    else d.setUTCMonth(d.getUTCMonth() + 1);
  } while (d.getTime() <= now);
  return d;
}

function cleanDocumentSafe(v: string): string | null {
  try { return cleanDocument(v); } catch { return null; }
}

export type { CampaignStatus };
