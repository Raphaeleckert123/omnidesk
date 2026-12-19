import { BadRequestException, HttpException, Injectable, Logger, NotFoundException, type OnModuleDestroy, type OnModuleInit } from '@nestjs/common';
import { InjectDataSource, InjectRepository } from '@nestjs/typeorm';
import { DataSource, Repository } from 'typeorm';
import { AuditService } from '../audit/audit.service.js';
import type { AuthUser } from '../common/types.js';
import { onConversationEvent, type ConversationEventNotice } from '../conversations/conversation-events.js';
import { protocolOf } from '../conversations/conversation-view.js';
import { ConversationsService } from '../conversations/conversations.service.js';
import { MessagingService } from '../conversations/messaging.service.js';
import { AUTOMATION_TRIGGERS, AutomationRule, AutomationRun, type AutomationAction, type AutomationConditions, type AutomationTrigger } from '../entities/automation.entity.js';
import { Contact, Conversation, Department } from '../entities/index.js';
import { RealtimeService, rooms } from '../realtime/realtime.service.js';

const TICK_MS = Math.max(200, Number(process.env.AUTOMATION_TICK_MS) || 30_000);
const MAX_ATTEMPTS = 3;
const MAX_RULES = 50;
const MAX_ACTIONS = 5;
/** Assinatura das ações feitas pelo sistema: aparece no histórico e na auditoria como "Automação". */
const systemUser = (tenantId: string): AuthUser => ({ id: '00000000-0000-0000-0000-000000000000', tenantId, role: 'admin', name: 'Automação' });

export interface RuleInput { name?: string; enabled?: boolean; trigger?: string; conditions?: AutomationConditions; actions?: AutomationAction[] }

/**
 * Automação por eventos: escuta o que acontece nos atendimentos (SLA estourado, parado, encerrado, reaberto) e executa as
 * regras da empresa. Cada execução fica no histórico; falha temporária é repetida (3 tentativas), retomando da ação em que parou.
 */
@Injectable()
export class AutomationService implements OnModuleInit, OnModuleDestroy {
  private readonly logger = new Logger(AutomationService.name);
  private timer?: NodeJS.Timeout;
  private off?: () => void;
  private busy = false;
  private lastPrune = 0;

  constructor(
    @InjectDataSource() private readonly ds: DataSource,
    private readonly audit: AuditService,
    private readonly conversations: ConversationsService,
    private readonly messaging: MessagingService,
    private readonly realtime: RealtimeService,
    @InjectRepository(AutomationRule) private readonly rules: Repository<AutomationRule>,
    @InjectRepository(AutomationRun) private readonly runs: Repository<AutomationRun>,
    @InjectRepository(Conversation) private readonly convRepo: Repository<Conversation>,
    @InjectRepository(Department) private readonly departments: Repository<Department>,
  ) {}

  onModuleInit() {
    this.off = onConversationEvent((n) => void this.onEvent(n));
    this.timer = setInterval(() => void this.retryDue(), TICK_MS);
  }

  onModuleDestroy() { this.off?.(); clearInterval(this.timer); }

  // ---------------- Execução ----------------

  private async onEvent(n: ConversationEventNotice) {
    if (!(AUTOMATION_TRIGGERS as readonly string[]).includes(n.type)) return;
    try {
      const rules = await this.rules.find({ where: { tenantId: n.tenantId, trigger: n.type as AutomationTrigger, enabled: true }, order: { createdAt: 'ASC' } });
      if (!rules.length) return;
      const conv = await this.convRepo.findOneBy({ id: n.conversationId, tenantId: n.tenantId });
      if (!conv) return;
      for (const rule of rules) {
        if (!this.matches(rule.conditions, conv)) continue;
        const run = await this.runs.save(this.runs.create({
          tenantId: n.tenantId, ruleId: rule.id, ruleName: rule.name, conversationId: conv.id, trigger: rule.trigger, status: 'retrying', attempts: 0, progress: 0, nextAttemptAt: null,
        }));
        await this.execute(run, rule);
      }
    } catch (err) {
      this.logger.error(`Automação (${n.type}): ${(err as Error).message}`);
    }
  }

  private matches(c: AutomationConditions, conv: Conversation) {
    if (c.departmentId && conv.departmentId !== c.departmentId) return false;
    if (c.minPriority && (conv.priority ?? 0) < c.minPriority) return false;
    return true;
  }

  /** Roda as ações a partir de `run.progress`. Erro de regra de negócio (4xx) não adianta repetir; os demais têm nova tentativa. */
  private async execute(run: AutomationRun, rule: AutomationRule) {
    run.attempts += 1;
    let error: Error | null = null;
    try {
      const conv = await this.convRepo.findOneBy({ id: run.conversationId, tenantId: run.tenantId });
      if (!conv) throw new NotFoundException('Atendimento não encontrado');
      for (let i = run.progress; i < rule.actions.length; i++) {
        await this.act(rule.actions[i]!, run.tenantId, run.conversationId);
        run.progress = i + 1;
      }
    } catch (err) {
      error = err as Error;
    }
    if (!error) { run.status = 'ok'; run.error = null; run.nextAttemptAt = null; }
    else {
      const permanent = error instanceof HttpException && error.getStatus() < 500;
      run.error = error.message.slice(0, 300);
      if (permanent || run.attempts >= MAX_ATTEMPTS) { run.status = 'failed'; run.nextAttemptAt = null; }
      else { run.status = 'retrying'; run.nextAttemptAt = new Date(Date.now() + 2 ** run.attempts * 60_000); }
    }
    await this.runs.update(run.id, { status: run.status, attempts: run.attempts, progress: run.progress, error: run.error, nextAttemptAt: run.nextAttemptAt });
  }

  private async act(a: AutomationAction, tenantId: string, conversationId: string) {
    const user = systemUser(tenantId);
    const conv = await this.convRepo.findOneByOrFail({ id: conversationId, tenantId });
    switch (a.type) {
      case 'set_priority':
        if (conv.status !== 'closed') await this.conversations.setPriority(user, conversationId, a.priority);
        return;
      case 'transfer':
        if (conv.status !== 'closed') await this.conversations.transfer(user, conversationId, { departmentId: a.departmentId });
        return;
      case 'notify': {
        const contact = await this.contactOf(conv);
        this.realtime.toAgents([rooms.supervisors(tenantId), ...(conv.assignedUserId ? [rooms.user(conv.assignedUserId)] : [])], 'alert', {
          kind: 'automation', conversationId, protocol: protocolOf(conv), contactName: contact?.name ?? '', text: this.fill(a.text, conv, contact),
        });
        return;
      }
      case 'note': {
        const contact = await this.contactOf(conv);
        await this.messaging.publish(conv, await this.messaging.save(conv, { senderType: 'system', internal: true, body: `Automação: ${this.fill(a.text, conv, contact)}` }));
        await this.messaging.emitConversation(conversationId);
        return;
      }
      case 'send_message': {
        const contact = await this.contactOf(conv);
        await this.messaging.publish(conv, await this.messaging.save(conv, { senderType: 'bot', body: this.fill(a.text, conv, contact) }));
        return;
      }
    }
  }

  private contactOf(conv: Conversation) { return this.ds.getRepository(Contact).findOneBy({ id: conv.contactId, tenantId: conv.tenantId }); }

  /** Variáveis do texto: {{nome}} do cliente e {{protocolo}}. */
  private fill(text: string, conv: Conversation, contact: Contact | null) {
    return text.replace(/\{\{\s*nome\s*\}\}/gi, contact?.name ?? '').replace(/\{\{\s*protocolo\s*\}\}/gi, protocolOf(conv));
  }

  /** Pega (sem pegar em dobro, mesmo com várias cópias da API) as execuções vencidas para tentar de novo. */
  async retryDue() {
    if (this.busy) return;
    this.busy = true;
    try {
      const raw = await this.ds.query(
        `UPDATE automation_runs SET "nextAttemptAt" = now() + interval '5 minutes'
          WHERE id IN (SELECT id FROM automation_runs WHERE status = 'retrying' AND "nextAttemptAt" IS NOT NULL AND "nextAttemptAt" <= now() ORDER BY "nextAttemptAt" LIMIT 20 FOR UPDATE SKIP LOCKED)
          RETURNING id`);
      const ids: string[] = (Array.isArray(raw[0]) ? raw[0] : raw).map((r: { id: string }) => r.id);
      for (const id of ids) {
        const run = await this.runs.findOneBy({ id });
        const rule = run && (await this.rules.findOneBy({ id: run.ruleId, tenantId: run.tenantId }));
        if (!run) continue;
        if (!rule) { await this.runs.update(id, { status: 'failed', error: 'Regra removida', nextAttemptAt: null }); continue; }
        await this.execute(run, rule);
      }
      if (Date.now() - this.lastPrune > 3_600_000) {
        this.lastPrune = Date.now();
        await this.ds.query(`DELETE FROM automation_runs WHERE "createdAt" < now() - interval '30 days'`);
      }
    } catch (err) {
      this.logger.error(`Repetição de automações: ${(err as Error).message}`);
    } finally {
      this.busy = false;
    }
  }

  // ---------------- Cadastro das regras ----------------

  private async clean(tenantId: string, dto: RuleInput, current?: AutomationRule) {
    const patch: Partial<AutomationRule> = {};
    if (dto.name !== undefined) {
      const name = dto.name.trim().replace(/\s+/g, ' ').slice(0, 80);
      if (!name) throw new BadRequestException('Dê um nome à regra');
      patch.name = name;
    }
    if (dto.enabled !== undefined) patch.enabled = !!dto.enabled;
    if (dto.trigger !== undefined) {
      if (!(AUTOMATION_TRIGGERS as readonly string[]).includes(dto.trigger)) throw new BadRequestException('Evento inválido');
      patch.trigger = dto.trigger as AutomationTrigger;
    }
    const dept = async (id: string) => { if (!(await this.departments.existsBy({ id, tenantId }))) throw new BadRequestException('Setor não encontrado'); };
    if (dto.conditions !== undefined) {
      const c: AutomationConditions = {};
      if (dto.conditions.departmentId) { await dept(dto.conditions.departmentId); c.departmentId = dto.conditions.departmentId; }
      if (dto.conditions.minPriority) {
        if (![1, 2].includes(dto.conditions.minPriority)) throw new BadRequestException('Prioridade mínima inválida');
        c.minPriority = dto.conditions.minPriority;
      }
      patch.conditions = c;
    }
    if (dto.actions !== undefined) {
      if (!Array.isArray(dto.actions) || !dto.actions.length || dto.actions.length > MAX_ACTIONS) throw new BadRequestException(`Use de 1 a ${MAX_ACTIONS} ações`);
      const out: AutomationAction[] = [];
      for (const a of dto.actions) {
        const text = 'text' in a && typeof a.text === 'string' ? a.text.trim().slice(0, 1000) : '';
        switch (a.type) {
          case 'set_priority':
            if (![0, 1, 2].includes(a.priority)) throw new BadRequestException('Prioridade inválida');
            out.push({ type: 'set_priority', priority: a.priority }); break;
          case 'transfer':
            await dept(a.departmentId); out.push({ type: 'transfer', departmentId: a.departmentId }); break;
          case 'notify': case 'note': case 'send_message':
            if (!text) throw new BadRequestException('Escreva o texto da ação');
            out.push({ type: a.type, text }); break;
          default: throw new BadRequestException('Ação inválida');
        }
      }
      patch.actions = out;
    }
    void current;
    return patch;
  }

  list(user: AuthUser) { return this.rules.find({ where: { tenantId: user.tenantId }, order: { createdAt: 'ASC' } }); }

  async create(user: AuthUser, dto: RuleInput) {
    if (!dto.name?.trim() || !dto.trigger || !dto.actions) throw new BadRequestException('Informe nome, evento e ações');
    if ((await this.rules.countBy({ tenantId: user.tenantId })) >= MAX_RULES) throw new BadRequestException(`Limite de ${MAX_RULES} regras`);
    const patch = await this.clean(user.tenantId, dto);
    const r = await this.rules.save(this.rules.create({ enabled: true, conditions: {}, ...patch, tenantId: user.tenantId }));
    await this.audit.log({ tenantId: user.tenantId, userId: user.id, action: 'automation.create', entity: 'automation', entityId: r.id });
    return r;
  }

  async update(user: AuthUser, id: string, dto: RuleInput) {
    const r = await this.rules.findOneBy({ id, tenantId: user.tenantId });
    if (!r) throw new NotFoundException('Regra não encontrada');
    const patch = await this.clean(user.tenantId, dto, r);
    if (Object.keys(patch).length) await this.rules.update(r.id, patch);
    await this.audit.log({ tenantId: user.tenantId, userId: user.id, action: 'automation.update', entity: 'automation', entityId: r.id, meta: { fields: Object.keys(patch) } });
    return this.rules.findOneByOrFail({ id });
  }

  async remove(user: AuthUser, id: string) {
    const r = await this.rules.findOneBy({ id, tenantId: user.tenantId });
    if (!r) throw new NotFoundException('Regra não encontrada');
    await this.rules.delete(r.id);
    await this.audit.log({ tenantId: user.tenantId, userId: user.id, action: 'automation.delete', entity: 'automation', entityId: id, meta: { name: r.name } });
  }

  history(user: AuthUser, q: { ruleId?: string; status?: string; limit?: number }) {
    const qb = this.runs.createQueryBuilder('r').where('r.tenantId = :t', { t: user.tenantId });
    if (q.ruleId && /^[0-9a-f-]{36}$/i.test(q.ruleId)) qb.andWhere('r.ruleId = :rule', { rule: q.ruleId });
    if (q.status && ['ok', 'retrying', 'failed'].includes(q.status)) qb.andWhere('r.status = :s', { s: q.status });
    return qb.orderBy('r.createdAt', 'DESC').take(Math.min(Math.max(Number(q.limit) || 50, 1), 200)).getMany();
  }
}
