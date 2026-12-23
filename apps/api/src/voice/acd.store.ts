import { Injectable } from '@nestjs/common';
import type { ChainableCommander } from 'ioredis';
import { randomUUID } from 'node:crypto';
import { RedisService } from '../common/redis.service.js';
import type { CallStatus } from '../entities/voice-call.entity.js';

/**
 * Estado ao vivo do PABX no Redis (compartilhado por todas as instâncias da API).
 * - chamada:   v:call:<id>          hash com o estado da chamada
 * - canal:     v:chan:<ariId>       → id da chamada ("c:<id>" cliente, "a:<id>" perna do atendente)
 * - fila:      v:q:<tenant>:<fila> zset de chamadas; menor score = próxima (prioridade, depois ordem de chegada)
 * - filas com chamadas: v:qd:<tenant>
 * - rodízio:   v:rr:<fila>          último atendente escolhido (estratégia round_robin)
 * - atendente: v:agent:<userId>     hash (status, desde, motivo, chamada, último fim)
 * - livres:    v:avail:<tenant>     zset userId → desde quando está livre (quem espera mais recebe primeiro)
 * - ativos:    v:agents:<tenant>    set de atendentes logados no PABX
 * - chamadas ativas: v:calls:<tenant>, empresas com chamadas: v:tenants
 * - pós-atendimento: v:wrap          zset userId → quando volta a ficar livre
 */

export type AgentVoiceStatus = 'offline' | 'available' | 'ringing' | 'oncall' | 'wrapup' | 'paused';

export interface LiveCall {
  id: string;
  /** Cliente sugerido pelo CPF/CNPJ digitado na URA (não confirmado): só serve para a prioridade na fila. */
  doccust?: string;
  tenantId: string;
  channelId: string;
  node: number;
  /** Canal ARI do cliente. */
  chan: string;
  /** Saída: linha reserva por onde está discando, quando a operadora da linha (channelId) falhou. */
  via?: string;
  /** Aviso de gravação ainda tocando (id da reprodução); até acabar, a chamada não toca em ninguém. */
  notice?: string;
  noticeUntil?: number;
  /** 1 = o cliente ouviu o aviso: só então a chamada é gravada. */
  warned?: number;
  conv: string;
  contact: string;
  contactName: string;
  from: string;
  to: string;
  status: CallStatus;
  dept: string;
  prio: number;
  /** Entrada na fila (ms) — mantida nas transferências para não perder o lugar. */
  enq: number;
  started: number;
  answered: number;
  agent: string;
  /** Canal ARI da perna do atendente. */
  achan: string;
  bridge: string;
  rec: string;
  /** Prazo (ms) da URA esperando tecla. */
  ivrUntil: number;
  /** Quando começou a tocar no atendente atual (ms). */
  ringAt: number;
  playback: string;
  held: number;
  transfers: number;
  missed: number;
  /** URA: 'doc' = digitando o CPF/CNPJ. */
  step?: 'doc' | '' | 'done';
  /** Dígitos teclados na etapa do documento. */
  digits?: string;
  /** Atendente específico para quem a chamada foi transferida (vazio = qualquer um do setor). */
  target: string;
  /** 'out' = ligação feita pelo atendente (clicar para ligar). Vazio = recebida. */
  dir?: 'out' | '';
  /** Saída: número como vai para a operadora. */
  dial?: string;
  /** Saída: número da empresa que o cliente vê (vazio = o que a operadora usar). */
  shown?: string;
  /** Saída: estado do atendente antes de ligar (volta para ele se a ligação não completar). */
  prev?: string;
  prevReason?: string;
  /** Fila em que está (o setor `dept` é o dono da fila). */
  queue?: string;
  /** Filas por onde já passou (evita laço de transbordo), separadas por vírgula. */
  visited?: string;
  /** Entrada na fila atual (ms): base do tempo máximo e dos níveis de reserva; `enq` mantém a chegada original. */
  qenq?: number;
  overflows?: number;
  /** Prioridade de base (antes do envelhecimento na fila). */
  bprio?: number;
  /** Atendente da última ligação do cliente (fila com "atendente preferencial"). */
  preferred?: string;
  /** Toque em vários ramais ao mesmo tempo: JSON { canal ARI: atendente }. */
  ringing?: string;
  /** Último anúncio de posição (ms). */
  announcedAt?: number;
  /** Reprodução do aviso de entrada da fila (o anúncio de posição não a interrompe). */
  intro?: string;
  /** Total em espera (hold), em ms; e a última amostra de qualidade do áudio. */
  holdMs?: number;
  qrtt?: number;
  qjit?: number;
  qloss?: number;
  qmos?: number;
  sampledAt?: number;
  /** Pedido de retorno (a chamada é virtual até o atendente atender). */
  cb?: string;
}

export interface AgentState {
  userId: string;
  tenantId: string;
  name: string;
  status: AgentVoiceStatus;
  since: number;
  reason: string;
  call: string;
  lastEnd: number;
}

const NUM = new Set(['node', 'prio', 'enq', 'started', 'answered', 'ivrUntil', 'ringAt', 'held', 'transfers', 'missed', 'qenq', 'overflows', 'bprio', 'announcedAt', 'holdMs', 'qrtt', 'qjit', 'qloss', 'qmos', 'sampledAt', 'noticeUntil', 'warned']);
const DAY = 86_400;

/** Score da fila: prioridade (0-9, maior primeiro) e depois chegada. */
export const queueScore = (prio: number, enq: number) => (9 - Math.max(0, Math.min(9, prio))) * 1e13 + enq;

@Injectable()
export class AcdStore {
  constructor(private readonly redis: RedisService) {}

  get r() {
    return this.redis.client;
  }

  // ---------------- Chamadas ----------------

  async createCall(c: LiveCall) {
    await this.r.multi()
      .hset(`v:call:${c.id}`, this.flat(c)).expire(`v:call:${c.id}`, DAY)
      .set(`v:chan:${c.chan}`, `c:${c.id}`, 'EX', DAY)
      .sadd(`v:calls:${c.tenantId}`, c.id).sadd('v:tenants', c.tenantId)
      .exec();
  }

  async getCall(id: string): Promise<LiveCall | null> {
    const h = await this.r.hgetall(`v:call:${id}`);
    return h.id ? this.parse(h) : null;
  }

  async getCalls(ids: string[]): Promise<LiveCall[]> {
    if (!ids.length) return [];
    const p = this.r.pipeline();
    for (const id of ids) p.hgetall(`v:call:${id}`);
    const res = (await p.exec()) ?? [];
    return res.map(([, h]) => h as Record<string, string>).filter((h) => h?.id).map((h) => this.parse(h));
  }

  async patchCall(id: string, patch: Partial<LiveCall>) {
    if (Object.keys(patch).length) await this.r.hset(`v:call:${id}`, this.flat(patch));
  }

  /** Marca a chamada como encerrada. Devolve false se já estava (o encerramento roda uma vez só). */
  async claimEnd(id: string): Promise<boolean> {
    return (await this.r.hsetnx(`v:call:${id}`, 'ended', '1')) === 1;
  }

  async dropCall(c: LiveCall) {
    await this.r.multi()
      .srem(`v:calls:${c.tenantId}`, c.id)
      .expire(`v:call:${c.id}`, 600)
      .zrem(`v:q:${c.tenantId}:${c.queue || c.dept}`, c.id)
      .exec();
  }

  async mapChannel(ariId: string, value: string) {
    await this.r.set(`v:chan:${ariId}`, value, 'EX', DAY);
  }

  /** Canal ARI → { chamada, perna }. */
  async byChannel(ariId: string): Promise<{ callId: string; leg: 'c' | 'a' } | null> {
    const v = await this.r.get(`v:chan:${ariId}`);
    if (!v) return null;
    return { leg: v[0] as 'c' | 'a', callId: v.slice(2) };
  }

  async activeCallIds(tenantId: string) {
    return this.r.smembers(`v:calls:${tenantId}`);
  }

  /**
   * Linhas ocupadas agora: na empresa, no canal pedido e em ligações feitas pelos atendentes. Pedido de retorno ainda
   * esperando atendente não ocupa linha. Contado dentro do Redis: roda a cada chamada que chega, e trazer todas as
   * chamadas em curso para contar aqui custava a maior parte do processador com a central cheia.
   */
  async busy(tenantId: string, channelId: string): Promise<{ all: number; line: number; out: number }> {
    const [all, line, out] = (await this.r.eval(
      `local all, line, out = 0, 0, 0
       for _, id in ipairs(redis.call('smembers', KEYS[1])) do
         local c = redis.call('hmget', 'v:call:' .. id, 'id', 'via', 'channelId', 'cb', 'status', 'dir')
         local waiting = c[4] and c[4] ~= '' and (c[5] == 'queued' or c[5] == 'ringing')
         if c[1] and not waiting then
           all = all + 1
           if ((c[2] and c[2] ~= '') and c[2] or c[3]) == ARGV[1] then line = line + 1 end
           if c[6] == 'out' then out = out + 1 end
         end
       end
       return { all, line, out }`,
      1, `v:calls:${tenantId}`, channelId,
    )) as number[];
    return { all: all!, line: line!, out: out! };
  }

  /** Chamadas ativas na instalação inteira. */
  async totalActiveCalls() {
    let n = 0;
    for (const t of await this.r.smembers('v:tenants')) n += await this.r.scard(`v:calls:${t}`);
    return n;
  }

  /** Conta mais uma ocorrência dentro de uma janela de tempo; devolve quantas já houve. */
  async hit(key: string, seconds: number) {
    const n = await this.r.incr(key);
    if (n === 1) await this.r.expire(key, seconds);
    return n;
  }

  /** Última ligação recebida que a central recusou nesta linha (mostrada no diagnóstico). Guardada por 7 dias. */
  async setLineRefusal(channelId: string, refusal: { at: string; from: string; reason: string }) {
    await this.r.set(`v:refused:${channelId}`, JSON.stringify(refusal), 'EX', 7 * 86400);
  }

  async lineRefusal(channelId: string): Promise<{ at: string; from: string; reason: string } | null> {
    const raw = await this.r.get(`v:refused:${channelId}`);
    return raw ? JSON.parse(raw) : null;
  }

  async tenantsWithCalls() {
    return this.r.smembers('v:tenants');
  }

  async forgetTenant(tenantId: string) {
    if ((await this.r.scard(`v:calls:${tenantId}`)) === 0) await this.r.srem('v:tenants', tenantId);
  }

  // ---------------- Filas ----------------

  async enqueue(c: Pick<LiveCall, 'id' | 'tenantId' | 'prio' | 'enq' | 'queue' | 'dept'>) {
    const q = c.queue || c.dept;
    await this.r.multi()
      .zadd(`v:q:${c.tenantId}:${q}`, queueScore(c.prio, c.enq), c.id)
      .sadd(`v:qd:${c.tenantId}`, q)
      .exec();
  }

  async dequeue(tenantId: string, queue: string, callId: string) {
    return (await this.r.zrem(`v:q:${tenantId}:${queue}`, callId)) === 1;
  }

  /** As primeiras chamadas de cada fila, juntas, na ordem de quem deve ser atendido antes. */
  async queued(tenantId: string, perQueue: number): Promise<{ queue: string; callId: string; score: number }[]> {
    const queues = await this.r.smembers(`v:qd:${tenantId}`);
    if (!queues.length) return [];
    const p = this.r.pipeline();
    for (const q of queues) p.zrange(`v:q:${tenantId}:${q}`, 0, perQueue - 1, 'WITHSCORES');
    const res = (await p.exec()) ?? [];
    const out: { queue: string; callId: string; score: number }[] = [];
    const empty: string[] = [];
    res.forEach(([, v], i) => {
      const arr = v as string[];
      if (!arr?.length) empty.push(queues[i]!);
      for (let j = 0; j < (arr?.length ?? 0); j += 2) out.push({ queue: queues[i]!, callId: arr[j]!, score: Number(arr[j + 1]) });
    });
    if (empty.length) await this.r.srem(`v:qd:${tenantId}`, ...empty);
    return out.sort((a, b) => a.score - b.score);
  }

  async queueSize(tenantId: string, queue: string) {
    return this.r.zcard(`v:q:${tenantId}:${queue}`);
  }

  /** Muda a ordem de uma chamada que ainda está na fila (não recoloca quem já saiu). */
  async rescore(tenantId: string, queue: string, callId: string, score: number) {
    await this.r.zadd(`v:q:${tenantId}:${queue}`, 'XX', score, callId);
  }

  /** Posição na fila (1 = próxima); null se não está nela. */
  async position(tenantId: string, queue: string, callId: string): Promise<number | null> {
    const i = await this.r.zrank(`v:q:${tenantId}:${queue}`, callId);
    return i === null ? null : i + 1;
  }

  async lastPicked(queue: string) {
    return (await this.r.get(`v:rr:${queue}`)) ?? '';
  }

  async setLastPicked(queue: string, userId: string) {
    await this.r.set(`v:rr:${queue}`, userId, 'EX', 7 * DAY);
  }

  /** Chamadas atendidas hoje por atendente (estratégia "menos chamadas"). */
  async countAnswered(userId: string, day: string) {
    const key = `v:ans:${day}:${userId}`;
    await this.r.multi().incr(key).expire(key, 2 * DAY).exec();
  }

  async answeredToday(userIds: string[], day: string): Promise<Map<string, number>> {
    if (!userIds.length) return new Map();
    const vals = await this.r.mget(userIds.map((u) => `v:ans:${day}:${u}`));
    return new Map(userIds.map((u, i) => [u, Number(vals[i] ?? 0)]));
  }

  // ---------------- Atendentes ----------------

  async getAgent(userId: string): Promise<AgentState | null> {
    const h = await this.r.hgetall(`v:agent:${userId}`);
    if (!h.status) return null;
    return {
      userId, tenantId: h.tenantId!, name: h.name ?? '', status: h.status as AgentVoiceStatus, since: Number(h.since ?? 0),
      reason: h.reason ?? '', call: h.call ?? '', lastEnd: Number(h.lastEnd ?? 0),
    };
  }

  async getAgents(tenantId: string): Promise<AgentState[]> {
    const ids = await this.r.smembers(`v:agents:${tenantId}`);
    if (!ids.length) return [];
    const p = this.r.pipeline();
    for (const id of ids) p.hgetall(`v:agent:${id}`);
    const res = (await p.exec()) ?? [];
    return res.map(([, h], i) => {
      const x = h as Record<string, string>;
      return {
        userId: ids[i]!, tenantId, name: x.name ?? '', status: (x.status ?? 'offline') as AgentVoiceStatus, since: Number(x.since ?? 0),
        reason: x.reason ?? '', call: x.call ?? '', lastEnd: Number(x.lastEnd ?? 0),
      };
    });
  }

  /** Quem está no telefone agora e em que estado (fora os offline). Bem mais leve que getAgents: usado a cada chamada. */
  async loggedAgents(tenantId: string): Promise<Map<string, AgentVoiceStatus>> {
    const flat = (await this.r.eval(
      `local out = {}
       for _, id in ipairs(redis.call('smembers', KEYS[1])) do
         local s = redis.call('hget', 'v:agent:' .. id, 'status')
         if s and s ~= 'offline' then out[#out + 1] = id; out[#out + 1] = s end
       end
       return out`,
      1, `v:agents:${tenantId}`,
    )) as string[];
    const on = new Map<string, AgentVoiceStatus>();
    for (let i = 0; i < flat.length; i += 2) on.set(flat[i]!, flat[i + 1] as AgentVoiceStatus);
    return on;
  }

  /** Avisado a cada mudança de estado aceita (histórico para os relatórios). */
  onAgentStatus?: (tenantId: string, userId: string, status: AgentVoiceStatus, reason: string) => void;

  /**
   * Muda o estado do atendente. `expect`: só muda se o estado atual for um destes (evita corrida entre instâncias).
   * Mantém o conjunto de livres em dia. Devolve false se o estado atual não era o esperado.
   */
  async setAgent(a: { userId: string; tenantId: string; name?: string }, status: AgentVoiceStatus, opts: { reason?: string; call?: string; expect?: AgentVoiceStatus[]; endedCall?: boolean } = {}): Promise<boolean> {
    const key = `v:agent:${a.userId}`;
    const now = Date.now();
    const fields: string[] = ['tenantId', a.tenantId, 'status', status, 'since', String(now), 'reason', opts.reason ?? '', 'call', opts.call ?? ''];
    if (a.name) fields.push('name', a.name);
    if (opts.endedCall) fields.push('lastEnd', String(now));
    // Script atômico: confere o estado esperado, grava e atualiza livres/logados.
    const res = await this.r.eval(
      `local cur = redis.call('hget', KEYS[1], 'status') or 'offline'
       if ARGV[1] ~= '' then
         local ok = false
         for s in string.gmatch(ARGV[1], '[^,]+') do if s == cur then ok = true end end
         if not ok then return 0 end
       end
       redis.call('hset', KEYS[1], unpack(ARGV, 5))
       redis.call('expire', KEYS[1], 172800)
       local status = ARGV[2]
       if status == 'available' then
         local last = redis.call('hget', KEYS[1], 'lastEnd') or ARGV[3]
         redis.call('zadd', KEYS[2], tonumber(last), ARGV[4])
       else
         redis.call('zrem', KEYS[2], ARGV[4])
       end
       if status == 'offline' then redis.call('srem', KEYS[3], ARGV[4]) else redis.call('sadd', KEYS[3], ARGV[4]) end
       if status ~= 'wrapup' then redis.call('zrem', KEYS[4], ARGV[4]) end
       return 1`,
      4, key, `v:avail:${a.tenantId}`, `v:agents:${a.tenantId}`, 'v:wrap',
      (opts.expect ?? []).join(','), status, String(now), a.userId, ...fields,
    );
    if (res !== 1) return false;
    this.onAgentStatus?.(a.tenantId, a.userId, status, opts.reason ?? '');
    return true;
  }

  /** Atendentes livres (do que espera há mais tempo para o mais recente). */
  async available(tenantId: string): Promise<{ userId: string; idleSince: number }[]> {
    const arr = await this.r.zrange(`v:avail:${tenantId}`, 0, -1, 'WITHSCORES');
    const out: { userId: string; idleSince: number }[] = [];
    for (let i = 0; i < arr.length; i += 2) out.push({ userId: arr[i]!, idleSince: Number(arr[i + 1]) });
    return out;
  }

  /** Reserva o atendente livre para uma chamada. Só um despacho consegue (ZREM atômico). */
  async claimAgent(tenantId: string, userId: string) {
    return (await this.r.zrem(`v:avail:${tenantId}`, userId)) === 1;
  }

  async scheduleWrapUp(userId: string, until: number) {
    await this.r.zadd('v:wrap', until, userId);
  }

  async dueWrapUps(now = Date.now()) {
    return this.r.zrangebyscore('v:wrap', 0, now);
  }

  async clearWrapUp(userId: string) {
    return (await this.r.zrem('v:wrap', userId)) === 1;
  }

  // ---------------- Travas ----------------

  /** Trava curta no Redis (despacho da fila de uma empresa). Devolve a função de liberar, ou null. */
  async lock(key: string, ttlMs = 5_000): Promise<(() => Promise<void>) | null> {
    const token = randomUUID();
    if ((await this.r.set(`v:lock:${key}`, token, 'PX', ttlMs, 'NX')) !== 'OK') return null;
    return async () => {
      await this.r.eval("if redis.call('get', KEYS[1]) == ARGV[1] then return redis.call('del', KEYS[1]) end return 0", 1, `v:lock:${key}`, token);
    };
  }

  /** Contador com teto (ligações por hora/dia). Soma 1 só se não passar do máximo; devolve false se passaria. */
  async bump(key: string, ttlSec: number, max: number): Promise<boolean> {
    const res = await this.r.eval(
      `local n = redis.call('incr', KEYS[1])
       if n == 1 then redis.call('expire', KEYS[1], tonumber(ARGV[1])) end
       if n > tonumber(ARGV[2]) then redis.call('decr', KEYS[1]) return 0 end
       return 1`,
      1, `v:cnt:${key}`, String(ttlSec), String(max),
    );
    return res === 1;
  }

  async unbump(key: string) {
    await this.r.decr(`v:cnt:${key}`);
  }

  pipeline(): ChainableCommander {
    return this.r.pipeline();
  }

  // ---------------- Auxiliares ----------------

  private flat(o: Partial<LiveCall>): Record<string, string> {
    return Object.fromEntries(Object.entries(o).filter(([, v]) => v !== undefined).map(([k, v]) => [k, String(v ?? '')]));
  }

  private parse(h: Record<string, string>): LiveCall {
    const o: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(h)) o[k] = NUM.has(k) ? Number(v || 0) : v;
    return o as unknown as LiveCall;
  }
}
