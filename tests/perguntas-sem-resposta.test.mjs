// Perguntas sem resposta: o que a IA não achou na base de conhecimento vira uma lista para a equipe responder (cria artigo),
// ignorar, reabrir ou excluir. Perguntas repetidas são contadas juntas; saudação e pedido de atendente não entram.
// A API precisa rodar com: ANTHROPIC_BASE_URL=http://localhost:4010 AI_ALLOWED_PRIVATE_HOSTS=localhost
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

const ASK = 'Vocês aceitam pagamento em criptomoedas?';
const U = async (token = SUP, st = 'open') => (await http('GET', `/api/knowledge/unanswered?status=${st}`, null, token));

check((await U()).data.items.length === 0 && (await U()).data.open === 0, 'lista começa vazia');
check((await U(ANA)).status === 403, 'atendente não vê a lista');

const a1 = await visitor('Pergunta Um'); await say(a1, ASK);
await until(async () => (await U()).data.items.length === 1);
const list1 = (await U()).data;
check(list1.items.length === 1 && list1.items[0].count === 1 && /criptomoedas/.test(list1.items[0].question), 'pergunta sem artigo na base entra na lista');

const a2 = await visitor('Pergunta Dois'); await say(a2, 'VOCÊS ACEITAM PAGAMENTO EM CRIPTOMOEDAS');
check(!!(await until(async () => (await U()).data.items[0]?.count === 2)), 'a mesma pergunta (outra grafia) é contada junto: 2×');
check((await U()).data.items.length === 1, 'continua um único item agrupado');

const a3 = await visitor('Saudacao Tres'); await say(a3, 'Oi, tudo bem?');
const a4 = await visitor('Humano Quatro'); await say(a4, 'Quero falar com um atendente agora');
const a5 = await visitor('Base Cinco'); await say(a5, 'Qual o prazo de entrega?');
await until(async () => (await msgs(a5)).some((m) => m.body?.includes('5 dias úteis')));
await sleep(800);
check((await U()).data.items.length === 1, 'saudação, pedido de atendente e pergunta respondida pela base não entram');

const raw = (await db.query(`SELECT question FROM unanswered_questions`)).rows;
check(raw.length === 1 && !/criptomoedas/i.test(raw[0].question), 'o texto da pergunta fica cifrado no banco');

// ---- Responder: vira artigo e a IA passa a usar
const id = list1.items[0].id;
check((await http('POST', `/api/knowledge/unanswered/${id}/answer`, { content: '' }, SUP)).status === 400, 'resposta vazia é recusada');
const ans = await http('POST', `/api/knowledge/unanswered/${id}/answer`, { title: 'Pagamento em criptomoedas', content: 'Aceitamos Bitcoin e USDT. O pagamento é confirmado em até 1 hora.' }, SUP);
check(ans.status === 201 && ans.data.article?.title === 'Pagamento em criptomoedas' && ans.data.question.status === 'answered', 'responder cria o artigo da base e marca como respondida');
check((await U()).data.items.length === 0 && (await U(SUP, 'answered')).data.items.length === 1, 'sai de "a responder" e vai para "respondidas"');
check((await http('POST', `/api/knowledge/unanswered/${id}/answer`, { content: 'outra vez' }, SUP)).status === 400, 'não responde duas vezes');
const a6 = await visitor('Agora Seis'); await say(a6, ASK);
check(!!(await until(async () => (await msgs(a6)).some((m) => m.body?.includes('Aceitamos Bitcoin')))), 'a IA já responde a pergunta com o artigo novo');
await sleep(500);
check((await U()).data.items.length === 0, 'e não volta para a lista');

// ---- Ignorar, reabrir e excluir
const a7 = await visitor('Sete Garantia'); await say(a7, 'Qual a garantia estendida do modelo premium?');
await until(async () => (await U()).data.items.length === 1);
const id2 = (await U()).data.items[0].id;
check((await http('POST', `/api/knowledge/unanswered/${id2}/ignore`, {}, SUP)).data.status === 'ignored', 'ignorar tira da lista');
check((await U()).data.items.length === 0 && (await U(SUP, 'ignored')).data.items.length === 1, 'aparece em "ignoradas"');
check((await http('POST', `/api/knowledge/unanswered/${id2}/reopen`, {}, SUP)).data.status === 'open', 'reabrir devolve para "a responder"');
const a8 = await visitor('Oito Garantia'); await say(a8, 'Qual a garantia estendida do modelo premium?');
check(!!(await until(async () => (await U()).data.items[0]?.count === 2)), 'perguntar de novo conta de novo');
check((await http('DELETE', `/api/knowledge/unanswered/${id2}`, null, SUP)).status === 204 && (await U()).data.items.length === 0, 'excluir remove da lista');
check((await http('DELETE', `/api/knowledge/unanswered/${id2}`, null, SUP)).status === 404, 'excluir de novo: não encontrada');

await db.end();
console.log(fails ? `\n${fails} falha(s)` : '\nTodos os testes de perguntas sem resposta passaram.');
process.exit(fails ? 1 : 0);
