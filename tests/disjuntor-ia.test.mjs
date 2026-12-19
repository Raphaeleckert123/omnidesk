// Disjuntor da IA: incidente em massa (manual ou pela fila) e teto de tokens por hora desligam o atendimento automático da IA
// (o cliente recebe um aviso e vai para a fila humana); depois volta ao normal. Também limita respostas da IA por conversa.
// A API precisa rodar com: ANTHROPIC_BASE_URL=http://localhost:4010 AI_ALLOWED_PRIVATE_HOSTS=localhost AI_BREAKER_TICK_MS=300
import { createRequire } from 'node:module';
import { aiCalls, startMock } from './mock-servers.mjs';

const require = createRequire(new URL('../apps/api/package.json', import.meta.url));
const { Client } = require('pg');
const API = process.env.API_URL ?? 'http://localhost:3001';
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
let fails = 0;
const check = (c, l) => { console.log(`${c ? 'OK  ' : 'FALHA'} ${l}`); if (!c) fails++; };
async function http(method, path, body, token) {
  const h = token ? { Authorization: `Bearer ${token}` } : {};
  if (body != null) h['Content-Type'] = 'application/json';
  for (let i = 0; ; i++) {
    const r = await fetch(API + path, { method, headers: h, body: body == null ? undefined : JSON.stringify(body) });
    if (r.status === 429 && i < 4) { await sleep((Number(r.headers.get('retry-after')) || 15) * 1000 + 250); continue; }
    const t = await r.text(); let data; try { data = JSON.parse(t); } catch { data = t; }
    return { status: r.status, data };
  }
}
async function until(fn, ms = 8000) { const end = Date.now() + ms; for (;;) { const v = await fn(); if (v || Date.now() > end) return v; await sleep(150); } }

await startMock(4010);
const db = new Client({ connectionString: process.env.DATABASE_URL });
await db.connect();
const login = async (email) => (await http('POST', '/api/auth/login', { email, password: process.env.SEED_PASSWORD })).data.accessToken;
const T = await login('admin@teste.invalid');
const SUP = await login('supervisor@teste.invalid');
const ANA = await login('ana@teste.invalid');
const comercial = (await http('GET', '/api/departments', null, T)).data.find((d) => d.name === 'Comercial');

await http('PUT', '/api/settings/ai', { enabled: true, provider: 'anthropic', model: 'claude-opus-5-5', assistantName: 'Lia', instructions: '', autoClassify: false, autoSummary: false, maskSensitive: true, monthlyTokenLimit: 0, apiKey: 'sk-ant-teste' }, T);
await http('POST', '/api/knowledge', { title: 'Prazo de entrega', content: 'A entrega leva 5 dias úteis para todo o Brasil.', active: true }, T);
const loja = (await http('POST', '/api/channels', { type: 'webchat', name: 'Loja', settings: { departmentMenu: false, defaultDepartmentId: comercial.id, ai: { mode: 'custom', assistantName: 'Bia', instructions: '', autoReply: true, welcome: 'Oi! Sou a Bia.', maxTurns: 8, copilot: false } } }, T)).data;
const visitor = async (name) => (await http('POST', `/api/public/webchat/${loja.publicKey}/session`, { name, email: `${name.toLowerCase().replace(/\W/g, '')}@example.com` })).data;
const msgs = async (s) => (await http('GET', '/api/public/webchat/messages', null, s.token)).data.messages;
const convOf = async (name) => (await db.query(`SELECT c.* FROM conversations c JOIN contacts ct ON ct.id = c."contactId" WHERE ct.email = $1`, [`${name.toLowerCase().replace(/\W/g, '')}@example.com`])).rows[0];
const say = (s, body) => http('POST', '/api/public/webchat/messages', { body }, s.token);

// ---- Estado inicial e permissões
const st0 = (await http('GET', '/api/ai/breaker', null, ANA)).data;
check(st0.active === false && st0.turnsPer10Min === 15 && st0.auto === false, 'disjuntor: começa desarmado, com limite padrão de respostas por conversa');
check((await http('POST', '/api/ai/breaker/trip', null, ANA)).status === 403, 'disjuntor: atendente não aciona');
check((await http('PUT', '/api/ai/breaker', { ...st0, tokensPerHour: -1 }, T)).status === 400, 'disjuntor: configuração inválida recusada');

// ---- Normal: a IA atende
const s1 = await visitor('Ana Normal');
await say(s1, 'Qual o prazo de entrega?');
check(!!(await until(async () => (await msgs(s1)).some((m) => m.body?.includes('5 dias úteis')))), 'normal: a IA responde pela base');

// ---- Botão do supervisor: IA desligada, aviso, fila humana
const before = aiCalls.length;
const trip = await http('POST', '/api/ai/breaker/trip', null, SUP);
check(trip.status === 200 && trip.data.active === true, 'supervisor aciona o modo incidente');
const s2 = await visitor('Beto Incidente');
await say(s2, 'Qual o prazo de entrega?');
check(!!(await until(async () => (await msgs(s2)).some((m) => /problema que afeta vários clientes/.test(m.body ?? '')))), 'incidente: o cliente recebe o aviso configurado');
const c2 = await until(async () => { const c = await convOf('Beto Incidente'); return c?.status !== 'bot' && c; });
check(!!c2 && c2.status === 'queued' && c2.departmentId === comercial.id, 'incidente: vai direto para a fila humana do setor padrão');
check(aiCalls.length === before && !(await msgs(s2)).some((m) => m.body?.includes('5 dias úteis')), 'incidente: nenhuma chamada à IA (custo zero)');
// Quem já estava no robô antes também não consome IA
await say(s1, 'E o frete?');
await sleep(800);
check(aiCalls.length === before, 'incidente: conversa que já estava com a IA também não gera chamada');

// ---- Volta ao normal
const reset = await http('POST', '/api/ai/breaker/reset', null, SUP);
check(reset.status === 200 && reset.data.active === false, 'supervisor religa a IA');
const s3 = await visitor('Carla Normal');
await say(s3, 'Qual o prazo de entrega?');
check(!!(await until(async () => (await msgs(s3)).some((m) => m.body?.includes('5 dias úteis')))), 'normal de novo: a IA volta a responder');
const audit = (await db.query(`SELECT action FROM audit_logs WHERE action LIKE 'ai.breaker%'`)).rows.map((r) => r.action);
check(audit.includes('ai.breaker_trip') && audit.includes('ai.breaker_reset'), 'auditoria registra quem desligou e religou');

// ---- Gatilho automático pela fila
const cfg = { auto: true, queueAbove: 2, recoverBelow: 0, tokensPerHour: 0, turnsPer10Min: 15, cooldownMin: 1, message: 'Falha na região. Já estamos resolvendo!' };
check((await http('PUT', '/api/ai/breaker', cfg, T)).status === 200, 'configura gatilho pela fila (2 ou mais aguardando)');
const queued = (await db.query(`SELECT count(*)::int n FROM conversations WHERE status = 'queued'`)).rows[0].n;
for (let i = queued; i < 2; i++) {
  const s = await visitor(`Fila ${i}`); await say(s, 'Quero falar com um atendente');
  await until(async () => (await convOf(`Fila ${i}`))?.status === 'queued');
}
check(!!(await until(async () => (await http('GET', '/api/ai/breaker', null, T)).data.active)), 'fila acima do limite: o disjuntor desliga a IA sozinho');
const stQ = (await http('GET', '/api/ai/breaker', null, T)).data;
check(stQ.source === undefined && stQ.state?.source === 'queue', 'o estado mostra que foi pela fila');
const s4 = await visitor('Dora Fila');
await say(s4, 'oi');
check(!!(await until(async () => (await msgs(s4)).some((m) => m.body === 'Falha na região. Já estamos resolvendo!'))), 'aviso personalizado é o que o cliente recebe');
// Esvazia a fila: volta sozinho após o período de calma (1 min no mínimo → força a calma no banco para não esperar)
await db.query(`UPDATE conversations SET status = 'closed', "closedAt" = now() WHERE status = 'queued'`);
await until(async () => (await db.query(`SELECT settings->'aiBreaker'->'state'->>'calmSince' AS c FROM tenants LIMIT 1`)).rows[0].c);
await db.query(`UPDATE tenants SET settings = jsonb_set(settings, '{aiBreaker,state,calmSince}', to_jsonb((now() - interval '5 minutes')::text))`);
check(!!(await until(async () => !(await http('GET', '/api/ai/breaker', null, T)).data.active, 10000)), 'fila normalizada: a IA volta sozinha');

// ---- Teto de tokens por hora (explosão de custo)
await http('PUT', '/api/ai/breaker', { ...cfg, queueAbove: 0, tokensPerHour: 400, message: '' }, T);
const sT = await visitor('Tito Tokens');
for (let i = 0; i < 4; i++) { await say(sT, `Qual o prazo de entrega? ${i}`); await sleep(500); }
check(!!(await until(async () => (await http('GET', '/api/ai/breaker', null, T)).data.active)), 'consumo acima do teto por hora: o disjuntor desliga a IA');
const stT = (await http('GET', '/api/ai/breaker', null, T)).data;
check(stT.state?.source === 'tokens' && stT.tokensLastHour >= 400, 'o estado mostra que foi pelo consumo, com os tokens da última hora');
await http('POST', '/api/ai/breaker/reset', null, T);
await http('PUT', '/api/ai/breaker', { ...cfg, auto: false, queueAbove: 0, tokensPerHour: 0 }, T);

// ---- Limite de respostas por conversa (laço/abuso)
await http('PUT', '/api/ai/breaker', { ...cfg, auto: false, queueAbove: 0, tokensPerHour: 0, turnsPer10Min: 2 }, T);
const sL = await visitor('Lia Laco');
const callsL = aiCalls.length;
for (let i = 0; i < 4; i++) { await say(sL, `Qual o prazo de entrega? ${i}`); await sleep(500); }
const cL = await until(async () => { const c = await convOf('Lia Laco'); return c?.status === 'queued' && c; });
check(!!cL, 'limite por conversa: passou do teto, vai para um atendente');
check(aiCalls.length - callsL <= 2, 'limite por conversa: a IA respondeu no máximo o permitido');

await db.end();
console.log(fails ? `\n${fails} falha(s)` : '\nTodos os testes do disjuntor passaram.');
process.exit(fails ? 1 : 0);
