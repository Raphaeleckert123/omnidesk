// Teste de carga de um incidente em massa (ex.: rompimento de fibra): N clientes escrevem pelo WhatsApp em poucos minutos
// e M atendentes respondem e encerram. Mede perda de mensagens, latência do webhook, fila, respeito ao limite de
// atendimentos simultâneos, distribuição entre atendentes e o tempo até esvaziar a fila.
// Uso: DATABASE_URL=... node tests/carga-incidente.mjs   (API em localhost:3001 com WHATSAPP_GRAPH_URL=http://localhost:4010)
// PULL=1: os atendentes não esperam a distribuição, puxam da fila na mão (disputando os mesmos atendimentos) e mandam resposta pronta na hora.
// Ajustes por variável: CLIENTS=400 AGENTS=10 ARRIVAL_S=180 MAX_CONC=5 HANDLE_S=20 (tempo médio de atendimento, comprimido)
import { createRequire } from 'node:module';
import { createHmac } from 'node:crypto';
import { io } from 'socket.io-client';
import { startMock } from './mock-servers.mjs';

const require = createRequire(new URL('../apps/api/package.json', import.meta.url));
const { Client } = require('pg');
const API = process.env.API_URL ?? 'http://localhost:3001';
const CLIENTS = Number(process.env.CLIENTS ?? 400), AGENTS = Number(process.env.AGENTS ?? 10), ARRIVAL_S = Number(process.env.ARRIVAL_S ?? 180);
const PULL = process.env.PULL === '1', PULL_MAX = Number(process.env.PULL_MAX ?? 8), PULL_BATCH = Number(process.env.PULL_BATCH ?? 3);
const pull = { accepted: 0, lost: 0, server5xx: 0, throttled: 0, other: [] };
const MAX_CONC = Number(process.env.MAX_CONC ?? 5), HANDLE_S = Number(process.env.HANDLE_S ?? 20);
// Cada atendente sai de um IP próprio (em produção, cada um tem o seu); sem isso o limite por IP barraria o próprio teste.
const ipOf = new Map();
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
let fails = 0;
const check = (c, l) => { console.log(`${c ? 'OK  ' : 'FALHA'} ${l}`); if (!c) fails++; };
const pct = (a, p) => { const s = [...a].sort((x, y) => x - y); return s.length ? s[Math.min(s.length - 1, Math.floor(s.length * p))] : 0; };
const rnd = (() => { let s = 42; return () => (s = (s * 1664525 + 1013904223) % 4294967296) / 4294967296; })(); // determinístico

async function http(method, path, body, token, raw) {
  const h = raw?.headers ?? {};
  if (body !== undefined) h['Content-Type'] = 'application/json';
  if (token) { h.Authorization = `Bearer ${token}`; if (ipOf.has(token)) h['X-Forwarded-For'] = ipOf.get(token); }
  const t0 = performance.now();
  const r = await fetch(API + path, { method, headers: h, body: raw ? raw.raw : body !== undefined ? JSON.stringify(body) : undefined });
  const ms = performance.now() - t0;
  const t = await r.text(); let data; try { data = JSON.parse(t); } catch { data = t; }
  return { status: r.status, data, ms };
}
const login = async (email, password = process.env.SEED_PASSWORD) => {
  for (let i = 0; i < 6; i++) { const r = await http('POST', '/api/auth/login', { email, password }); if (r.status === 200) return r.data.accessToken; await sleep(12_000); }
  throw new Error('login falhou: ' + email);
};

const mock = await startMock(4010);
const db = new Client({ connectionString: process.env.DATABASE_URL });
await db.connect();
const admin = await login('admin@teste.invalid');
const depts = (await http('GET', '/api/departments', undefined, admin)).data;
const dept = depts.find((d) => d.name === 'Comercial');

// ---- Equipe: AGENTS atendentes no setor (ana e bruno do seed + novos), todos com o mesmo limite simultâneo
const agents = [];
const seedAgents = ['ana@teste.invalid', 'bruno@teste.invalid'];
const users = (await http('GET', '/api/users', undefined, admin)).data;
for (let i = 0; i < AGENTS; i++) {
  let email = seedAgents[i];
  if (!email) {
    email = `carga${i}@teste.invalid`;
    const c = await http('POST', '/api/users', { name: `Atendente Carga ${i}`, email, password: process.env.SEED_PASSWORD, role: 'agent', maxConcurrent: MAX_CONC, departmentIds: [dept.id] }, admin);
    if (c.status !== 201) throw new Error('não criou atendente: ' + JSON.stringify(c.data));
  }
  const u = users.find((x) => x.email === email) ?? (await http('GET', '/api/users', undefined, admin)).data.find((x) => x.email === email);
  await http('PATCH', `/api/users/${u.id}`, { maxConcurrent: MAX_CONC, departmentIds: [dept.id] }, admin);
  agents.push({ email, id: u.id });
}
await sleep(10_500); // cache de usuário do servidor (10 s)
await db.query('UPDATE departments SET "slaFirstResponseMin" = 5, "slaResolutionMin" = 60 WHERE id = $1', [dept.id]);

const wa = (await http('POST', '/api/channels', {
  type: 'whatsapp', name: 'WhatsApp Carga', settings: { phoneNumberId: '555', wabaId: '556', departmentMenu: false, defaultDepartmentId: dept.id },
  secrets: { accessToken: 'token-carga', appSecret: 'app-secret-carga' },
}, admin)).data;
let wn = 0;
const inbound = (from, name, body) => {
  const raw = JSON.stringify({ entry: [{ changes: [{ value: { metadata: { phone_number_id: '555' }, contacts: [{ wa_id: from, profile: { name } }], messages: [{ id: `wamid.carga.${++wn}`, from, type: 'text', text: { body } }] } }] }] });
  return http('POST', `/api/webhooks/whatsapp/${wa.publicKey}`, undefined, null, { raw, headers: { 'Content-Type': 'application/json', 'X-Hub-Signature-256': 'sha256=' + createHmac('sha256', 'app-secret-carga').update(raw).digest('hex') } });
};

// ---- Atendentes: conectados por socket; ao receber atendimento respondem e encerram depois de um tempo
const handled = new Map(agents.map((a) => [a.id, 0]));
const busy = new Set();
let stopAgents = false;
const sockets = [];
for (const a of agents) {
  const token = await login(a.email);
  a.token = token; ipOf.set(token, `10.20.0.${10 + agents.indexOf(a)}`);
  await http('PATCH', '/api/users/me/status', { status: 'available' }, token);
  const handle = async (convId) => {
    if (busy.has(convId)) return; busy.add(convId);
    await sleep(PULL ? 0 : 500 + rnd() * 1500);
    await http('POST', `/api/conversations/${convId}/messages`, { body: 'Olá! Estamos cientes do problema na sua região e a equipe técnica já está em campo.' }, token);
    await sleep(HANDLE_S * 1000 * (0.4 + rnd() * 1.2));
    const r = await http('POST', `/api/conversations/${convId}/close`, {}, token);
    if (r.status < 300) handled.set(a.id, handled.get(a.id) + 1);
  };
  const s = io(API + '/agents', { auth: { token }, transports: ['websocket'] });
  s.on('conversation', (ev) => { if (!stopAgents && ev?.assignedUser?.id === a.id && ev.status === 'open') void handle(ev.id); });
  await new Promise((r) => s.on('connect', r));
  sockets.push(s);
  if (PULL) void (async () => {
    while (!stopAgents) {
      const q = (await http('GET', '/api/conversations?view=queue', undefined, token)).data;
      const mine = busy.size ? [...busy].length : 0; // aproximação: o servidor é quem manda
      if (Array.isArray(q)) {
        const open = (await db.query(`SELECT count(*)::int AS n FROM conversations WHERE "assignedUserId" = $1 AND status = 'open'`, [a.id])).rows[0].n;
        const take = q.slice(0, Math.max(0, Math.min(PULL_BATCH, PULL_MAX - open)));
        await Promise.all(take.map(async (c) => {
          const r = await http('POST', `/api/conversations/${c.id}/accept`, undefined, token);
          if (r.status < 300) { pull.accepted++; void handle(c.id); }
          else if (r.status === 429) pull.throttled++;
          else if (r.status >= 500) pull.server5xx++;
          else if ([400, 403, 404, 409].includes(r.status)) pull.lost++;
          else pull.other.push(r.status);
        }));
      }
      await sleep(PULL ? 1500 : 8000);
    }
  })();
  // rede de segurança: a cada 8 s pega o que já está atribuído e ainda não foi tratado
  void (async () => { while (!stopAgents) { const l = (await http('GET', '/api/conversations?view=mine', undefined, token)).data; if (Array.isArray(l)) for (const c of l) if (c.status === 'open') void handle(c.id); await sleep(8000); } })();
}
console.log(`Equipe: ${agents.length} atendentes (limite ${MAX_CONC} simultâneos cada) · ${CLIENTS} clientes em ${ARRIVAL_S}s`);

// ---- Amostragem do banco a cada segundo: fila, em atendimento, pico de simultâneos por atendente
const samples = [];
let maxPerAgent = 0, peakQueue = 0;
const sampler = (async () => {
  while (!stopAgents) {
    const q = (await db.query(`SELECT status, count(*)::int AS n FROM conversations WHERE "channelId" = $1 GROUP BY status`, [wa.id])).rows;
    const per = (await db.query(`SELECT max(n)::int AS m FROM (SELECT count(*) AS n FROM conversations WHERE "channelId" = $1 AND status = 'open' GROUP BY "assignedUserId") x`, [wa.id])).rows[0];
    const queued = q.find((x) => x.status === 'queued')?.n ?? 0;
    peakQueue = Math.max(peakQueue, queued); maxPerAgent = Math.max(maxPerAgent, per?.m ?? 0);
    samples.push({ t: Date.now(), queued, open: q.find((x) => x.status === 'open')?.n ?? 0, closed: q.find((x) => x.status === 'closed')?.n ?? 0 });
    await sleep(1000);
  }
})();

// ---- Chegada dos clientes: rajada no início (a maioria nos primeiros 40% do tempo), alguns insistem
const lat = [], errors = [];
const t0 = Date.now();
const arrivals = Array.from({ length: CLIENTS }, (_, i) => {
  const x = rnd();
  return { i, at: (x < 0.7 ? x / 0.7 * 0.4 : 0.4 + (x - 0.7) / 0.3 * 0.6) * ARRIVAL_S * 1000 };
}).sort((a, b) => a.at - b.at);
await Promise.all(arrivals.map(async ({ i, at }) => {
  await sleep(Math.max(0, t0 + at - Date.now()));
  const from = `5551990${String(10_000 + i).slice(-5)}`.padEnd(13, '0').slice(0, 13);
  const r = await inbound(from, `Cliente Fibra ${i}`, 'Estou sem internet, a luz do modem está vermelha');
  lat.push(r.ms); if (r.status >= 300) errors.push(r.status);
  if (i % 5 === 0) { // quem espera muito manda "alguém aí?" (não pode gerar atendimento duplicado)
    await sleep(15_000 + rnd() * 20_000);
    const r2 = await inbound(from, `Cliente Fibra ${i}`, 'Alguém aí?');
    lat.push(r2.ms); if (r2.status >= 300) errors.push(r2.status);
  }
}));
const arrivedAfter = (Date.now() - t0) / 1000;

// ---- Espera esvaziar a fila e encerrar tudo (limite generoso)
const deadline = Date.now() + (CLIENTS / (AGENTS * MAX_CONC) * HANDLE_S * 4 + 120) * 1000;
let remaining = CLIENTS;
while (Date.now() < deadline) {
  remaining = Number((await db.query(`SELECT count(*) FROM conversations WHERE "channelId" = $1 AND status <> 'closed'`, [wa.id])).rows[0].count);
  const total = Number((await db.query(`SELECT count(*) FROM conversations WHERE "channelId" = $1`, [wa.id])).rows[0].count);
  if (total >= CLIENTS && remaining === 0) break;
  await sleep(2000);
}
const totalTime = (Date.now() - t0) / 1000;
stopAgents = true; await sampler;
for (const s of sockets) s.close();

// ---- Resultados
const stat = (await db.query(`SELECT count(*)::int AS total, count(DISTINCT "contactId")::int AS contacts,
   count(*) FILTER (WHERE status = 'closed')::int AS closed,
   count(*) FILTER (WHERE "assignedUserId" IS NULL)::int AS unassigned FROM conversations WHERE "channelId" = $1`, [wa.id])).rows[0];
const waits = (await db.query(`SELECT extract(epoch FROM (coalesce("assignedAt", "closedAt") - coalesce("queuedAt", "createdAt"))) AS s FROM conversations WHERE "channelId" = $1 AND "assignedAt" IS NOT NULL`, [wa.id])).rows.map((r) => Number(r.s));
const msgs = Number((await db.query(`SELECT count(*) FROM messages m JOIN conversations c ON c.id = m."conversationId" WHERE c."channelId" = $1 AND m."senderType" = 'contact'`, [wa.id])).rows[0].count);
const counts = [...handled.values()];
const firstResp = (await db.query(`SELECT extract(epoch FROM ("firstResponseAt" - "createdAt")) AS s FROM conversations WHERE "channelId" = $1 AND "firstResponseAt" IS NOT NULL`, [wa.id])).rows.map((r) => Number(r.s));
const sla = (await db.query(`SELECT count(*) FILTER (WHERE "firstResponseAt" - "createdAt" <= interval '5 minutes')::int AS ok, count(*)::int AS n FROM conversations WHERE "channelId" = $1 AND "firstResponseAt" IS NOT NULL`, [wa.id])).rows[0];

console.log('\n--- Resultado -----------------------------------------------');
console.log(`Chegada: ${arrivedAfter.toFixed(0)} s · fila vazia e tudo encerrado em ${totalTime.toFixed(0)} s · pico da fila: ${peakQueue}`);
console.log(`Webhook: ${lat.length} chamadas · p50 ${pct(lat, 0.5).toFixed(0)} ms · p95 ${pct(lat, 0.95).toFixed(0)} ms · máx ${Math.max(...lat).toFixed(0)} ms · erros ${errors.length}`);
console.log(`Atendimentos: ${stat.total} (${stat.contacts} clientes) · encerrados ${stat.closed} · mensagens recebidas ${msgs}`);
console.log(`Espera na fila: p50 ${pct(waits, 0.5).toFixed(0)} s · p95 ${pct(waits, 0.95).toFixed(0)} s · máx ${Math.max(0, ...waits).toFixed(0)} s`);
console.log(`1ª resposta: p50 ${pct(firstResp, 0.5).toFixed(0)} s · p95 ${pct(firstResp, 0.95).toFixed(0)} s · dentro de 5 min: ${sla.ok}/${sla.n}`);
console.log(`Por atendente: ${counts.join(', ')} (mín ${Math.min(...counts)}, máx ${Math.max(...counts)}) · pico simultâneo: ${maxPerAgent}`);
if (PULL) console.log(`Puxar da fila: ${pull.accepted} aceitos · ${pull.lost} perderam a disputa (4xx) · 5xx ${pull.server5xx} · 429 ${pull.throttled} · outros ${[...new Set(pull.other)].join(',') || 0}`);
console.log('-------------------------------------------------------------\n');

check(errors.length === 0, 'nenhuma chamada do webhook falhou (sem 4xx/5xx nem 429)');
const overlap = Number((await db.query(`SELECT count(*) FROM conversations a JOIN conversations b ON b."contactId" = a."contactId" AND b.id <> a.id AND b."createdAt" > a."createdAt" AND (a."closedAt" IS NULL OR b."createdAt" < a."closedAt") WHERE a."channelId" = $1`, [wa.id])).rows[0].count);
check(stat.contacts === CLIENTS && overlap === 0, `${stat.contacts}/${CLIENTS} clientes atendidos, sem atendimento duplicado enquanto o anterior estava aberto (${stat.total} no total; reabertura só após encerrar)`);
check(msgs >= CLIENTS + Math.floor(CLIENTS / 5), `nenhuma mensagem perdida (${msgs} gravadas)`);
check(pct(lat, 0.95) < 1500, `webhook responde rápido sob rajada (p95 ${pct(lat, 0.95).toFixed(0)} ms < 1500 ms)`);
if (PULL) { check(pull.server5xx === 0 && pull.other.length === 0, 'disputa por puxar o mesmo atendimento: perdedor recebe erro de cliente, nunca 5xx'); console.log(`INFO pico simultâneo por atendente puxando: ${maxPerAgent} (limite automático ${MAX_CONC}, limite do teste ${PULL_MAX})`); }
else check(maxPerAgent <= MAX_CONC, `ninguém passa do limite de ${MAX_CONC} simultâneos (pico ${maxPerAgent})`);
check(pull.throttled === 0, 'nenhum atendente barrado pelo limite de requisições');
check(stat.closed === stat.total && stat.unassigned === 0, 'todos os atendimentos foram atribuídos e encerrados');
check(Math.max(...counts) - Math.min(...counts) <= Math.ceil(CLIENTS / AGENTS * 0.5), 'distribuição razoável entre os atendentes');
check(Math.min(...counts) > 0, 'todos os atendentes receberam atendimentos');
await db.end(); mock.close?.();
if (fails) { console.error(`\n${fails} verificação(ões) falharam`); process.exit(1); }
console.log('Teste de carga do incidente passou');
process.exit(0);
