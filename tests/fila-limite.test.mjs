// Limite de atendimentos simultâneos ao puxar da fila à mão (por atendente, com folga configurável) e aviso automático
// de alta demanda ao cliente. Roda depois do seed (usuários e setores de demonstração).
import { createRequire } from 'node:module';

const require = createRequire(new URL('../apps/api/package.json', import.meta.url));

const { Client } = require('pg');
const API = process.env.API_URL ?? 'http://localhost:3001';
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
let fails = 0;
const check = (c, l) => { console.log(`${c ? 'OK  ' : 'FALHA'} ${l}`); if (!c) fails++; };
async function http(method, path, body, token) {
  const h = {};
  if (body !== undefined) h['Content-Type'] = 'application/json';
  if (token) h.Authorization = `Bearer ${token}`;
  for (let i = 0; ; i++) {
    const r = await fetch(API + path, { method, headers: h, body: body !== undefined ? JSON.stringify(body) : undefined });
    if (r.status === 429 && i < 4) { await sleep((Number(r.headers.get('retry-after')) || 15) * 1000 + 250); continue; }
    const t = await r.text(); let data; try { data = JSON.parse(t); } catch { data = t; }
    return { status: r.status, data };
  }
}
const until = async (fn, ms = 10000) => { const end = Date.now() + ms; for (;;) { const v = await fn(); if (v || Date.now() > end) return v; await sleep(250); } };
const login = async (email) => (await http('POST', '/api/auth/login', { email, password: process.env.SEED_PASSWORD })).data.accessToken;

const db = new Client({ connectionString: process.env.DATABASE_URL });
await db.connect();

const admin = await login('admin@teste.invalid');
const ana = await login('ana@teste.invalid');
const KEY = (await http('GET', '/api/channels', undefined, admin)).data.find((c) => c.type === 'webchat').publicKey;
const users = (await http('GET', '/api/users', undefined, admin)).data;
const anaId = users.find((u) => u.email === 'ana@teste.invalid').id;

async function visitor(name) {
  const sess = (await http('POST', `/api/public/webchat/${KEY}/session`, { name, email: `${name.toLowerCase().replace(/\W/g, '')}@example.com` })).data;
  await http('POST', '/api/public/webchat/messages', { body: 'Oi' }, sess.token);
  await sleep(300);
  await http('POST', '/api/public/webchat/messages', { body: '1' }, sess.token);
  await sleep(500);
  return sess.token;
}
const queued = async () => (await db.query(`SELECT id FROM conversations WHERE status = 'queued' ORDER BY "queuedAt"`)).rows.map((r) => r.id);
const msgsOf = async (tk) => (await http('GET', '/api/public/webchat/messages', undefined, tk)).data.messages.map((m) => m.body ?? '');

check((await http('PATCH', `/api/users/${anaId}`, { maxConcurrent: 2 }, admin)).status === 200, 'limite individual da Ana: 2 simultâneos');
check((await http('GET', '/api/settings/queue', undefined, ana)).data.pullMode === 'block', 'padrão: respeita o limite ao puxar da fila');
check((await http('PUT', '/api/settings/queue', { pullMode: 'off', pullExtra: 0, supervisorsExempt: true, demandEnabled: false, demandAbove: 3, demandMessage: '' }, ana)).status === 403, 'atendente não altera as regras da fila');
check((await http('PUT', '/api/settings/queue', { pullMode: 'block', pullExtra: 99, supervisorsExempt: true, demandEnabled: false, demandAbove: 3, demandMessage: '' }, admin)).status === 400, 'regra inválida recusada');

// Ninguém online: as conversas ficam na fila (sem distribuição automática)
const tks = [];
for (let i = 0; i < 4; i++) tks.push(await visitor(`Fila Limite ${i}`));
const ids = await queued();
check(ids.length === 4, 'quatro clientes aguardando na fila');

check((await http('POST', `/api/conversations/${ids[0]}/accept`, undefined, ana)).status === 201, 'Ana puxa a 1ª');
check((await http('POST', `/api/conversations/${ids[1]}/accept`, undefined, ana)).status === 201, 'Ana puxa a 2ª (chega ao limite)');
const over = await http('POST', `/api/conversations/${ids[2]}/accept`, undefined, ana);
check(over.status === 400 && /limite: 2/.test(JSON.stringify(over.data)), 'a 3ª é barrada com a explicação do limite');
check((await db.query('SELECT status FROM conversations WHERE id = $1', [ids[2]])).rows[0].status === 'queued', 'a conversa barrada continua na fila');

// Puxadas simultâneas não furam o limite
const racers = await Promise.all([ids[2], ids[3]].map((id) => http('POST', `/api/conversations/${id}/accept`, undefined, ana)));
check(racers.every((r) => r.status === 400), 'sem vaga, puxadas simultâneas também são barradas');

// Folga configurável
await http('PUT', '/api/settings/queue', { pullMode: 'block', pullExtra: 1, supervisorsExempt: true, demandEnabled: false, demandAbove: 3, demandMessage: '' }, admin);
check((await http('POST', `/api/conversations/${ids[2]}/accept`, undefined, ana)).status === 201, 'com 1 vaga extra, a 3ª passa');
check((await http('POST', `/api/conversations/${ids[3]}/accept`, undefined, ana)).status === 400, 'a 4ª passa do limite+extra e é barrada');
await http('PUT', '/api/settings/queue', { pullMode: 'off', pullExtra: 0, supervisorsExempt: true, demandEnabled: false, demandAbove: 3, demandMessage: '' }, admin);
check((await http('POST', `/api/conversations/${ids[3]}/accept`, undefined, ana)).status === 201, 'sem limite ao puxar: a 4ª passa');
const audit = (await db.query(`SELECT count(*)::int n FROM audit_logs WHERE action = 'settings.queue'`)).rows[0].n;
check(audit >= 2, 'mudanças das regras da fila ficam na auditoria');

// ---- Aviso automático de alta demanda ao cliente
await http('PUT', '/api/settings/queue', { pullMode: 'block', pullExtra: 0, supervisorsExempt: true, demandEnabled: true, demandAbove: 2, demandMessage: 'Alta demanda! Há {{fila}} na sua frente.' }, admin);
const early = await visitor('Demanda A');
check(!(await msgsOf(early)).some((m) => m.includes('Alta demanda')), 'fila pequena: sem aviso');
await visitor('Demanda B');
const third = await visitor('Demanda C');
const hist = await msgsOf(third);
check(hist.some((m) => m === 'Alta demanda! Há 2 na sua frente.'), 'fila grande: o cliente recebe o aviso com o tamanho da fila');
await http('PUT', '/api/settings/queue', { pullMode: 'block', pullExtra: 0, supervisorsExempt: true, demandEnabled: false, demandAbove: 2, demandMessage: '' }, admin);
const quiet = await visitor('Demanda D');
check(!(await msgsOf(quiet)).some((m) => m.includes('Alta demanda')), 'aviso desligado: nenhum aviso');

await db.end();
console.log(fails ? `\n${fails} falha(s)` : '\nTodos os testes da fila passaram.');
process.exit(fails ? 1 : 0);
