import { Injectable, Logger } from '@nestjs/common';
import type { EntityManager } from 'typeorm';
import { isOpen } from '../common/business-hours.js';
import { cleanDocument, validCnpj, validCpf } from '../common/documents.js';
import { normalizePhone, phoneKey } from '../common/phone.js';
import { documentHash } from '../customers/customers.service.js';
import { safeFetch } from '../common/safe-fetch.js';
import { breakerOf } from '../ai/ai-breaker.service.js';
import { AiService, PROMISES_HANDOFF } from '../ai/ai.service.js';
import { AiError } from '../ai/providers.js';
import { Contact, Customer, Flow, Tenant } from '../entities/index.js';
import type { BotState, Conversation } from '../entities/conversation.entity.js';
import type { FlowGraph, FlowNode } from '../entities/flow.entity.js';

/** Mensagem do robô: texto simples ou texto com metadados (ex.: resposta da IA com as fontes usadas). */
export type BotOutput = string | { text: string; meta: Record<string, unknown> };

export interface BotResult {
  messages: BotOutput[];
  outcome: 'wait' | 'transfer' | 'close';
  /** Setor de destino (transfer). null = setor padrão do canal. */
  departmentId?: string | null;
  state: BotState | null;
  contactPatch?: Partial<Pick<Contact, 'name' | 'email' | 'phone'>>;
  /** Cliente identificado pelo documento neste passo (vira nota para o atendente). */
  identified?: { id: string; name: string; created: boolean } | null;
}

interface Ctx {
  em: EntityManager;
  conv: Conversation;
  contact: Contact;
  protocol: string;
  graph: FlowGraph;
  state: BotState;
  messages: BotOutput[];
  contactPatch: BotResult['contactPatch'];
  /** 1ª mensagem do cliente (início do fluxo): o bloco de IA responde a ela se nenhum bloco a consumiu. */
  trigger: string | null;
  identified: BotResult['identified'];
  /** Setor que a IA escolheu ao passar para um humano. */
  aiDepartmentId?: string | null;
}

const MAX_STEPS = 60;

/** Fluxo "virtual" do canal sem fluxo com o assistente de IA atendendo primeiro. */
export const ASSISTANT_FLOW_ID = 'assistente-ia';

/** Monta o fluxo do assistente do canal: responde com a IA; "precisa de humano" ou limite → fila; resolvido → encerra. */
const PURE_GREETING = /^(oi+|ol[aá]|bom dia|boa tarde|boa noite|e a[ií]|opa|hello|hi|oie?|salve)[\s!.,?]*$/i;

export function assistantGraph(welcome: string, maxTurns: number): FlowGraph {
  return {
    nodes: [
      { id: 'start', type: 'start', position: { x: 0, y: 0 }, data: {} },
      { id: 'ai', type: 'ai', position: { x: 0, y: 120 }, data: { text: welcome, instructions: '', maxTurns } },
    ],
    edges: [{ id: 'e1', source: 'start', target: 'ai', sourceHandle: 'next' }],
  } as unknown as FlowGraph;
}

/** Executa os fluxos de chatbot/URA, um passo de cada vez, guardando o estado na conversa. */
@Injectable()
export class FlowEngine {
  private readonly logger = new Logger(FlowEngine.name);

  constructor(private readonly ai: AiService) {}

  /** Inicia o fluxo numa conversa nova. */
  async start(
    em: EntityManager, conv: Conversation, contact: Contact, flowId: string, protocol: string, firstMessage: string | null = null, graph?: FlowGraph,
  ): Promise<BotResult> {
    const state: BotState = { flowId, nodeId: null, waiting: false, vars: {}, retries: 0 };
    return this.run(em, conv, contact, state, null, protocol, firstMessage, graph);
  }

  /** Continua o fluxo com a resposta do cliente. `graph` substitui o fluxo salvo (assistente do canal). */
  async resume(em: EntityManager, conv: Conversation, contact: Contact, input: string, protocol: string, graph?: FlowGraph): Promise<BotResult> {
    return this.run(em, conv, contact, conv.botState!, input, protocol, null, graph);
  }

  private async run(
    em: EntityManager, conv: Conversation, contact: Contact, initial: BotState, input: string | null, protocol: string, trigger: string | null = null,
    override?: FlowGraph,
  ): Promise<BotResult> {
    const graph = override ?? (initial.flowId === ASSISTANT_FLOW_ID ? null : (await em.findOneBy(Flow, { id: initial.flowId, tenantId: conv.tenantId }))?.published);
    if (!graph) return { messages: [], outcome: 'transfer', departmentId: null, state: null };

    const ctx: Ctx = {
      em, conv, contact, protocol, graph, state: { ...initial, vars: { ...initial.vars } }, messages: [], contactPatch: undefined, trigger, identified: null,
    };
    if (!ctx.state.nodeId) ctx.state.nodeId = ctx.graph.nodes.find((n) => n.type === 'start')?.id ?? null;

    let pendingInput = input;
    for (let step = 0; step < MAX_STEPS; step++) {
      const node = ctx.graph.nodes.find((n) => n.id === ctx.state.nodeId);
      if (!node) return this.done(ctx, 'transfer', null); // fim sem destino: vai para o setor padrão

      // Bloco esperando resposta do cliente
      if (node.type === 'menu' || node.type === 'question') {
        if (!ctx.state.waiting || pendingInput === null) {
          ctx.messages.push(node.type === 'menu' ? this.menuText(ctx, node) : this.interp(ctx, node.data.text));
          ctx.state.waiting = true;
          return this.wait(ctx);
        }
        const answer = pendingInput;
        pendingInput = null;
        ctx.trigger = null;
        const handle = node.type === 'menu' ? this.matchOption(node, answer) : this.answerQuestion(ctx, node, answer);
        if (handle) {
          this.go(ctx, node, handle);
          continue;
        }
        // Resposta inválida
        ctx.state.retries++;
        const max = Number(node.data.maxRetries ?? 3);
        if (node.type === 'menu' && ctx.state.retries >= max && this.edge(ctx, node, 'invalid')) {
          this.go(ctx, node, 'invalid');
          continue;
        }
        ctx.messages.push(this.interp(ctx, node.data.invalidText || (node.type === 'menu' ? 'Opção inválida.' : 'Resposta inválida. Tente novamente.')));
        if (node.type === 'menu') ctx.messages.push(this.menuText(ctx, node));
        return this.wait(ctx);
      }

      // Identificar cliente pelo CPF/CNPJ (quem já foi reconhecido pelo telefone pode pular a pergunta).
      if (node.type === 'identify') {
        if (!ctx.state.waiting || pendingInput === null) {
          if (!ctx.state.waiting && ctx.contact.customerId && node.data.skipIfKnown !== false) {
            const known = await ctx.em.findOneBy(Customer, { id: ctx.contact.customerId, tenantId: ctx.conv.tenantId });
            if (known) {
              this.setCustomerVars(ctx, known);
              this.go(ctx, node, 'found');
              continue;
            }
          }
          ctx.messages.push(this.interp(ctx, node.data.text || 'Para localizar seu cadastro, informe seu CPF ou CNPJ (só os números).'));
          ctx.state.waiting = true;
          return this.wait(ctx);
        }
        const answer = pendingInput;
        pendingInput = null;
        ctx.trigger = null;
        let doc: string | null = null;
        try { doc = cleanDocument(answer); } catch { doc = null; }
        if (!doc) {
          ctx.state.retries++;
          if (ctx.state.retries >= Number(node.data.maxRetries ?? 3)) { this.go(ctx, node, 'notfound'); continue; }
          ctx.messages.push(this.interp(ctx, node.data.invalidText || 'Documento inválido. Confira e envie o CPF ou CNPJ novamente (só os números).'));
          return this.wait(ctx);
        }
        ctx.state.vars.documento = doc;
        let customer = await ctx.em.findOneBy(Customer, { tenantId: ctx.conv.tenantId, documentHash: documentHash(doc) });
        let created = false;
        if (!customer && node.data.createIfMissing) {
          const phone = normalizePhone(ctx.contact.phone ?? (ctx.contact.channelType === 'whatsapp' ? ctx.contact.externalId : null));
          customer = await ctx.em.save(Customer, ctx.em.create(Customer, {
            tenantId: ctx.conv.tenantId, name: ctx.contact.name.slice(0, 120), document: doc, documentHash: documentHash(doc),
            phone, phoneKey: phoneKey(phone), tagIds: [],
          }));
          created = true;
        }
        if (customer) {
          await ctx.em.update(Contact, ctx.contact.id, { customerId: customer.id });
          ctx.contact.customerId = customer.id;
          this.setCustomerVars(ctx, customer);
          ctx.identified = { id: customer.id, name: customer.name, created };
        }
        this.go(ctx, node, customer && !created ? 'found' : 'notfound');
        continue;
      }

      // Assistente de IA: conversa com o cliente até resolver ou passar para um humano.
      if (node.type === 'ai') {
        if (!ctx.state.waiting) {
          if (node.data.text) ctx.messages.push(this.interp(ctx, node.data.text));
          ctx.state.waiting = true;
          // Cliente só disse "oi" e a boas-vindas já foi enviada: não precisa de uma 2ª saudação da IA.
          const greetingOnly = !!node.data.text && ctx.trigger !== null && PURE_GREETING.test(ctx.trigger.trim());
          if (pendingInput === null && ctx.trigger !== null && !greetingOnly) pendingInput = ctx.trigger; // responde a 1ª mensagem do cliente
        }
        if (pendingInput === null) return this.wait(ctx);
        pendingInput = null;
        ctx.trigger = null;
        const handle = await this.aiTurn(ctx, node);
        if (handle === 'resolved' && !this.edge(ctx, node, handle)) return this.done(ctx, 'close'); // resolvido sem próximo passo: encerra
        // Sem próximo passo no fluxo: vai direto para o setor que a IA identificou na conversa.
        if (handle === 'handoff' && !this.edge(ctx, node, handle)) return this.done(ctx, 'transfer', ctx.aiDepartmentId ?? null);
        if (handle) { this.go(ctx, node, handle); continue; }
        return this.wait(ctx);
      }

      switch (node.type) {
        case 'start':
          this.go(ctx, node, 'next');
          break;
        case 'message':
          ctx.messages.push(this.interp(ctx, node.data.text));
          this.go(ctx, node, 'next');
          break;
        case 'condition':
          this.go(ctx, node, await this.evaluate(ctx, node));
          break;
        case 'http':
          this.go(ctx, node, await this.callHttp(ctx, node));
          break;
        case 'transfer':
          if (node.data.text) ctx.messages.push(this.interp(ctx, node.data.text));
          return this.done(ctx, 'transfer', node.data.departmentId);
        case 'end':
          if (node.data.text) ctx.messages.push(this.interp(ctx, node.data.text));
          return this.done(ctx, 'close');
      }
    }
    this.logger.warn(`Fluxo ${initial.flowId} excedeu ${MAX_STEPS} passos (possível ciclo). Encaminhando para atendimento humano.`);
    return this.done(ctx, 'transfer', null);
  }

  // ---------- Passos ----------

  /** Uma resposta da IA. Devolve a saída a seguir ("handoff"/"resolved") ou null para continuar conversando. */
  private async aiTurn(ctx: Ctx, node: FlowNode): Promise<string | null> {
    const maxTurns = Math.min(Math.max(Number(node.data.maxTurns) || 6, 1), 20);
    try {
      const out = await this.ai.botTurn(ctx.em, ctx.conv, String(node.data.instructions ?? ''));
      ctx.state.retries++;
      // Ao passar para um humano o cliente já recebe o aviso do setor: o "vou chamar um atendente" da IA seria o mesmo recado em duplicidade.
      const redundant = ctx.state.flowId === ASSISTANT_FLOW_ID && out.action === 'handoff' && out.reply.length <= 220 && PROMISES_HANDOFF.test(out.reply);
      if (out.reply && !redundant) ctx.messages.push({ text: out.reply, meta: { ai: true, action: out.action, sources: out.sources, reason: out.reason } });
      if (out.action === 'handoff') { ctx.aiDepartmentId = out.departmentId; return 'handoff'; }
      if (out.action === 'resolved') return 'resolved';
      if (ctx.state.retries >= maxTurns) {
        ctx.messages.push(this.interp(ctx, node.data.limitText || 'Vou chamar um atendente para continuar te ajudando. Só um instante!'));
        return 'handoff';
      }
      return null;
    } catch (err) {
      // IA indisponível, sem crédito ou recusou: o cliente nunca fica sem resposta, vai para um humano.
      const reason = err instanceof AiError ? err.message : 'erro inesperado';
      this.logger.warn(`Assistente IA não respondeu (conversa ${ctx.conv.id}): ${(err as Error).message}`);
      // No assistente do canal o aviso de encaminhamento ao setor vem logo depois; num fluxo próprio o cliente precisa de um recado aqui.
      const breaker = err instanceof AiError && err.code === 'paused' ? breakerOf((await ctx.em.findOneBy(Tenant, { id: ctx.conv.tenantId }))?.settings) : null;
      if (breaker?.state?.active) {
        // Incidente: avisa o cliente (no assistente do canal o aviso do setor vem em seguida) e segue para a fila humana.
        if (ctx.state.retries === 0 || ctx.state.flowId !== ASSISTANT_FLOW_ID) ctx.messages.push({ text: breaker.message, meta: { ai: true, action: 'handoff', sources: [], reason: 'IA desligada pelo disjuntor' } });
        return 'handoff';
      }
      if (ctx.state.flowId !== ASSISTANT_FLOW_ID) ctx.messages.push({ text: 'Vou chamar um atendente para te ajudar. Só um instante!', meta: { ai: true, action: 'handoff', sources: [], reason: `IA indisponível: ${reason}` } });
      return 'handoff';
    }
  }

  private setCustomerVars(ctx: Ctx, c: Customer) {
    ctx.state.vars.cliente_nome = c.name;
    ctx.state.vars.cliente_id = c.id;
  }

  private menuText(ctx: Ctx, node: FlowNode) {
    const opts = (node.data.options as { label: string }[]).map((o, i) => `${i + 1} - ${o.label}`).join('\n');
    return `${this.interp(ctx, node.data.text)}\n${opts}`;
  }

  private matchOption(node: FlowNode, answer: string): string | null {
    const options = node.data.options as { id: string; label: string }[];
    const text = answer.trim().toLowerCase();
    const n = Number.parseInt(text, 10);
    if (String(n) === text && options[n - 1]) return options[n - 1]!.id;
    return options.find((o) => o.label.trim().toLowerCase() === text)?.id ?? null;
  }

  private answerQuestion(ctx: Ctx, node: FlowNode, raw: string): string | null {
    const value = this.validate(node.data.validation ?? 'text', raw.trim());
    if (value === null) return null;
    ctx.state.vars[node.data.variable] = value;
    const field = node.data.saveToContact as 'name' | 'email' | 'phone' | undefined;
    if (field && ['name', 'email', 'phone'].includes(field)) {
      ctx.contactPatch = { ...ctx.contactPatch, [field]: String(value).slice(0, field === 'email' ? 200 : field === 'phone' ? 30 : 120) };
      (ctx.contact as any)[field] = value;
    }
    return 'next';
  }

  private validate(kind: string, v: string): string | number | null {
    if (!v || v.length > 1000) return null;
    switch (kind) {
      case 'email': return /^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/.test(v) ? v.toLowerCase() : null;
      case 'number': {
        const n = Number(v.replace(',', '.'));
        return Number.isFinite(n) ? n : null;
      }
      case 'phone': {
        const d = v.replace(/\D/g, '');
        return d.length >= 10 && d.length <= 13 ? d : null;
      }
      case 'cpf': return validCpf(v) ? v.replace(/\D/g, '') : null;
      case 'cnpj': return validCnpj(v) ? v.replace(/\D/g, '') : null;
      default: return v;
    }
  }

  private async evaluate(ctx: Ctx, node: FlowNode): Promise<string> {
    if (node.data.mode === 'business_hours') {
      const tenant = await ctx.em.findOneBy(Tenant, { id: ctx.conv.tenantId });
      return isOpen(tenant?.settings?.businessHours) ? 'open' : 'closed';
    }
    const actual = this.lookup(ctx, `vars.${node.data.variable}`);
    const expected = this.interp(ctx, String(node.data.value ?? ''));
    const a = actual == null ? '' : String(actual).trim().toLowerCase();
    const b = expected.trim().toLowerCase();
    let result: boolean;
    switch (node.data.operator) {
      case 'equals': result = a === b; break;
      case 'not_equals': result = a !== b; break;
      case 'contains': result = a.includes(b); break;
      case 'exists': result = a !== ''; break;
      case 'not_exists': result = a === ''; break;
      case 'gt': result = Number(actual) > Number(expected); break;
      case 'lt': result = Number(actual) < Number(expected); break;
      default: result = false;
    }
    return result ? 'true' : 'false';
  }

  private async callHttp(ctx: Ctx, node: FlowNode): Promise<string> {
    const d = node.data;
    try {
      const url = this.interp(ctx, d.url, encodeURIComponent);
      const headers: Record<string, string> = { Accept: 'application/json' };
      for (const h of (d.headers ?? []) as { key: string; value: string }[]) {
        if (h.key && /^[A-Za-z0-9-]{1,60}$/.test(h.key)) headers[h.key] = this.interp(ctx, h.value ?? '');
      }
      let body: string | undefined;
      if (d.body && d.method !== 'GET') {
        body = this.interp(ctx, d.body, (s) => JSON.stringify(s).slice(1, -1));
        headers['Content-Type'] ??= 'application/json';
      }
      const res = await safeFetch(url, { method: d.method, headers, body, timeoutMs: Math.min(Number(d.timeoutMs) || 8000, 15000) });
      ctx.state.vars[d.saveAs] = res.body;
      ctx.state.vars[`${d.saveAs}_status`] = res.status;
      return res.ok ? 'success' : 'error';
    } catch (err) {
      this.logger.warn(`Bloco HTTP falhou: ${(err as Error).message}`);
      ctx.state.vars[`${d.saveAs}_status`] = 0;
      return 'error';
    }
  }

  // ---------- Auxiliares ----------

  private edge(ctx: Ctx, node: FlowNode, handle: string) {
    return ctx.graph.edges.find((e) => e.source === node.id && (e.sourceHandle ?? 'next') === handle);
  }

  private go(ctx: Ctx, node: FlowNode, handle: string) {
    ctx.state.nodeId = this.edge(ctx, node, handle)?.target ?? null;
    ctx.state.waiting = false;
    ctx.state.retries = 0;
  }

  private wait(ctx: Ctx): BotResult {
    return { messages: ctx.messages, outcome: 'wait', state: ctx.state, contactPatch: ctx.contactPatch, identified: ctx.identified };
  }

  private done(ctx: Ctx, outcome: 'transfer' | 'close', departmentId: string | null = null): BotResult {
    return { messages: ctx.messages, outcome, departmentId, state: null, contactPatch: ctx.contactPatch, identified: ctx.identified };
  }

  /** Lê valores como contact.name, protocol ou vars.boleto.linhaDigitavel. */
  private lookup(ctx: Ctx, path: string): unknown {
    const root: Record<string, unknown> = {
      contact: { name: ctx.contact.name, email: ctx.contact.email, phone: ctx.contact.phone },
      protocol: ctx.protocol,
      vars: ctx.state.vars,
    };
    let cur: unknown = root;
    for (const key of path.split('.')) {
      if (key === '__proto__' || key === 'constructor' || key === 'prototype') return undefined;
      if (cur == null || typeof cur !== 'object') return undefined;
      cur = (cur as Record<string, unknown>)[key];
    }
    return cur;
  }

  /** Substitui {{variáveis}} no texto. `escape` é usado em URLs e JSON. */
  private interp(ctx: Ctx, text: string, escape: (s: string) => string = (s) => s): string {
    return String(text ?? '').replace(/\{\{\s*([\w.]+)\s*\}\}/g, (_, path: string) => {
      const v = this.lookup(ctx, path);
      if (v == null) return '';
      return escape(typeof v === 'object' ? JSON.stringify(v) : String(v));
    });
  }
}
