// Teste de carga do PABX (nível call center): muitas chamadas chegando ao mesmo tempo, muitos atendentes,
// distribuição pela fila com habilidade, gravação de todas. Usa o Asterisk falso (mock-ari.mjs), então mede a
// central do OmniDesk (API + Redis + banco), não o áudio. Parâmetros por variável de ambiente:
//   CARGA_ATENDENTES=200 CARGA_CHAMADAS=1000 CARGA_POR_SEGUNDO=25 CARGA_CONVERSA_MS=6000
//   CARGA_REACAO_MS=1000  tempo máximo (p95) para a fila oferecer a chamada a quem está livre. Numa avalanche ele mede mais a
//                         máquina do que a fila; o ci.sh usa um limite folgado nela e um rígido no ritmo de operação.
import { createHmac, randomUUID } from 'node:crypto';
import { request } from 'node:http';
import { createRequire } from 'node:module';

const API = process.env.API_URL ?? 'http://localhost:3001';
const ARI = process.env.MOCK_ARI_URL ?? 'http://localhost:4020';
const AGENTS = Number(process.env.CARGA_ATENDENTES ?? 200);
const CALLS = Number(process.env.CARGA_CHAMADAS ?? 1000);
const RATE = Number(process.env.CARGA_POR_SEGUNDO ?? 25);
const TALK = Number(process.env.CARGA_CONVERSA_MS ?? 6000);
const REACTION = Number(process.env.CARGA_REACAO_MS ?? 1000);
const require = createRequire(new URL('../apps/api/package.json', import.meta.url));
const { Client } = require('pg');
const db = new Client({ connectionString: process.env.DATABASE_URL });
await db.connect();
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
let fails = 0;
const check = (cond, label) => { console.log(`${cond ? 'OK  ' : 'FALHA'} ${label}`); if (!cond) fails++; };
const ctl = async (path, body) => (await fetch(ARI + '/control/' + path, { method: body ? 'POST' : 'GET', headers: { 'Content-Type': 'application/json' }, body: body ? JSON.stringify(body) : undefined })).json();
const pct = (xs, p) => { const s = [...xs].sort((a, b) => a - b); return s.length ? s[Math.min(s.length - 1, Math.floor((p / 100) * s.length))] : 0; };

// Cada atendente fala de um IP de loopback diferente (127.0.x.y), como pessoas em computadores diferentes.
function api(method, path, body, token, localAddress) {
  return new Promise((resolve, reject) => {
    const u = new URL(API + path);
    const data = body ? JSON.stringify(body) : undefined;
    // API em outra máquina: sai pelo endereço normal e diz o do atendente como faria o proxy de entrada.
    const from = localAddress && !/^(localhost|127\.)/.test(u.hostname) ? localAddress.replace(/^127\./, '10.') : undefined;
    if (from) localAddress = undefined;
    const req = request({ host: u.hostname, port: u.port, path: u.pathname + u.search, method, localAddress,
      // O endereço de origem é IPv4: força IPv4 também no destino (localhost pode resolver para ::1 primeiro).
      family: localAddress ? 4 : undefined,
      headers: { ...(data ? { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(data) } : {}), ...(token ? { Authorization: `Bearer ${token}` } : {}), ...(from ? { 'X-Forwarded-For': from } : {}) } }, (res) => {
      let t = '';
      res.on('data', (c) => (t += c));
      res.on('end', () => { let d; try { d = JSON.parse(t); } catch { d = t; } resolve({ status: res.statusCode, data: d }); });
    });
    req.on('error', reject);
    if (data) req.write(data);
    req.end();
  });
}
const b64 = (o) => Buffer.from(JSON.stringify(o)).toString('base64url');
function token(user) {
  const now = Math.floor(Date.now() / 1000);
  const head = b64({ alg: 'HS256', typ: 'JWT' });
  const body = b64({ sub: user.id, tid: user.tenantId, role: 'agent', name: user.name, typ: 'access', ver: user.tokenVersion, iat: now, exp: now + 3600 });
  return `${head}.${body}.${createHmac('sha256', process.env.JWT_ACCESS_SECRET).update(`${head}.${body}`).digest('base64url')}`;
}
const ep = (id) => `a_${id.replace(/-/g, '')}`;

// ---------------- Preparação: setor, atendentes e canal ----------------
const admin = (await api('POST', '/api/auth/login', { email: 'admin@teste.invalid', password: process.env.SEED_PASSWORD }, null, '127.0.9.1')).data;
const tenantId = admin.user.tenantId;
const ref = (await db.query(`SELECT "passwordHash" FROM users WHERE email = 'ana@teste.invalid'`)).rows[0];
const dept = (await db.query(`INSERT INTO departments ("tenantId", name, position, distribution) VALUES ($1, 'Central de carga', 99, 'least_busy') RETURNING id`, [tenantId])).rows[0].id;
const users = [];
for (let i = 0; i < AGENTS; i++) {
  const u = (await db.query(
    `INSERT INTO users ("tenantId", name, email, "passwordHash", role) VALUES ($1, $2, $3, $4, 'agent') RETURNING id, "tenantId", name, "tokenVersion"`,
    [tenantId, `Carga ${i + 1}`, `carga${i + 1}-${randomUUID().slice(0, 6)}@teste.invalid`, ref.passwordHash],
  )).rows[0];
  await db.query(`INSERT INTO department_members ("tenantId", "departmentId", "userId", "voiceSkill") VALUES ($1, $2, $3, $4)`, [tenantId, dept, u.id, 1 + (i % 10)]);
  users.push({ ...u, token: token(u), ip: `127.0.${1 + Math.floor(i / 250)}.${2 + (i % 250)}` });
}
const ch = await api('POST', '/api/channels', {
  type: 'voice', name: 'Central de carga',
  settings: { trunk: { host: 'carga.operadora.test', maxCalls: 5000 }, defaultDepartmentId: dept, voice: { ringSeconds: 10, wrapUpSeconds: 0, maxWaitSeconds: 900, record: true } },
}, admin.accessToken, '127.0.9.1');
check(ch.status === 201, 'canal de voz da carga criado');
const TRUNK = `t_${ch.data.id.replace(/-/g, '')}`;

for (const u of users) await ctl('agent', { endpoint: ep(u.id), registered: true, mode: 'answer', delayMs: 100 + Math.floor(Math.random() * 400), talkMs: Math.round(TALK * (0.7 + Math.random() * 0.6)) });
await ctl('config', { playMs: 20 });
const t0s = Date.now();
const ready = await Promise.all(users.map((u) => api('PUT', '/api/voice/me/state', { status: 'available' }, u.token, u.ip)));
check(ready.every((r) => r.data?.status === 'available'), `${AGENTS} atendentes disponíveis (${Date.now() - t0s} ms)`);

// ---------------- Carga ----------------
console.log(`Enviando ${CALLS} chamadas a ${RATE}/s para ${AGENTS} atendentes (conversa de ~${TALK / 1000}s)...`);
const placed = new Map(); // chan -> t
const started = Date.now();
let peakActive = 0;
const sampler = setInterval(async () => {
  const n = (await db.query(`SELECT count(*)::int AS n FROM voice_calls WHERE "endedAt" IS NULL AND "channelId" = $1`, [ch.data.id])).rows[0].n;
  peakActive = Math.max(peakActive, n);
}, 500);
for (let i = 0; i < CALLS; i++) {
  const due = started + (i * 1000) / RATE;
  if (due > Date.now()) await sleep(due - Date.now());
  const from = `55119${String(10000000 + i).padStart(8, '0')}`;
  const { chan } = await ctl('call', { trunk: TRUNK, from, exten: '1130000000' });
  placed.set(chan, Date.now());
}
const sendSeconds = (Date.now() - started) / 1000;
// Espera todas terminarem (a última conversa + folga)
const deadline = Date.now() + TALK * 3 + 60_000 + (CALLS / AGENTS) * TALK;
let pending = CALLS;
while (Date.now() < deadline) {
  pending = (await db.query(`SELECT count(*)::int AS n FROM voice_calls WHERE "channelId" = $1 AND ("endedAt" IS NULL OR "recordingMediaId" IS NULL)`, [ch.data.id])).rows[0].n;
  const total = (await db.query(`SELECT count(*)::int AS n FROM voice_calls WHERE "channelId" = $1`, [ch.data.id])).rows[0].n;
  if (total === CALLS && pending === 0) break;
  await sleep(500);
}
clearInterval(sampler);
const totalSeconds = (Date.now() - started) / 1000;

// ---------------- Resultados ----------------
const rows = (await db.query(`SELECT id, status, "agentUserId", "startedAt", "queuedAt", "answeredAt", "endedAt", "waitSeconds", "missedOffers", "recordingMediaId" FROM voice_calls WHERE "channelId" = $1`, [ch.data.id])).rows;
const st = await ctl('state');
const mine = new Set(rows.map((r) => r.id));
const byCall = new Map();
for (const o of st.originates) if (mine.has(o.callId)) byCall.set(o.callId, [...(byCall.get(o.callId) ?? []), o]);
// Tempo de reação da fila: da hora em que a chamada e um atendente ficaram disponíveis ao mesmo tempo até a
// central ligar para o ramal dele (a chamada entrou na fila, ou o atendente terminou a anterior).
const freeAt = new Map(users.map((u) => [u.id, t0s]));
const reaction = [];
for (const r of [...rows].filter((r) => r.answeredAt).sort((a, b) => new Date(a.answeredAt) - new Date(b.answeredAt))) {
  const o = byCall.get(r.id)?.[0];
  if (o) reaction.push(Math.max(0, o.at - Math.max(new Date(r.queuedAt).getTime(), freeAt.get(r.agentUserId) ?? 0)));
  freeAt.set(r.agentUserId, new Date(r.endedAt).getTime());
}
const answerWait = rows.filter((r) => r.answeredAt).map((r) => new Date(r.answeredAt) - new Date(r.queuedAt));

check(rows.length === CALLS, `${rows.length} de ${CALLS} chamadas registradas`);
check(rows.every((r) => r.status === 'completed'), `todas atendidas e encerradas (${rows.filter((r) => r.status === 'completed').length} concluídas)`);
check(rows.every((r) => r.recordingMediaId), `todas gravadas e salvas cifradas (${rows.filter((r) => r.recordingMediaId).length})`);
check([...byCall.values()].every((os) => os.length === 1), 'nenhuma chamada oferecida duas vezes');
// Nenhum atendente recebeu uma chamada enquanto estava em outra
const answered = rows.filter((r) => r.answeredAt).map((r) => ({ agent: r.agentUserId, a: new Date(r.answeredAt).getTime(), e: new Date(r.endedAt).getTime() })).sort((x, y) => x.a - y.a);
const lastEnd = new Map();
let overlaps = 0;
for (const x of answered) { if ((lastEnd.get(x.agent) ?? 0) > x.a + 5) overlaps++; lastEnd.set(x.agent, Math.max(lastEnd.get(x.agent) ?? 0, x.e)); }
check(overlaps === 0, 'nenhum atendente com duas chamadas ao mesmo tempo');
// Distribuição: a fila prefere quem tem mais habilidade e, entre os de mesma habilidade, quem está livre há mais
// tempo. Quantos níveis entram em ação depende de quantas chamadas acontecem ao mesmo tempo (máquina mais lenta =
// conversas mais longas = mais níveis), então o teste confere a regra, não um número fixo de atendentes.
const skillOf = new Map(users.map((u, i) => [u.id, 1 + (i % 10)]));
const perAgent = new Map(users.map((u) => [u.id, 0]));
for (const x of answered) perAgent.set(x.agent, (perAgent.get(x.agent) ?? 0) + 1);
const levels = new Map(); // nível -> chamadas de cada atendente do nível
for (const [id, n] of perAgent) levels.set(skillOf.get(id), [...(levels.get(skillOf.get(id)) ?? []), n]);
const usedLevels = [...levels.keys()].filter((l) => levels.get(l).some((n) => n > 0)).sort((a, b) => b - a);
const avg = (l) => levels.get(l).reduce((a, b) => a + b, 0) / levels.get(l).length;
// Níveis usados são os mais altos, sem pular nenhum
check(usedLevels.length > 0 && usedLevels.every((l, i) => l === 10 - i), `prefere habilidade maior: níveis usados ${usedLevels.join(', ')}`);
// Dentro de um nível que foi usado em pelo menos duas rodadas, todo mundo do nível recebeu chamada
const busyLevels = usedLevels.filter((l) => avg(l) >= 2);
check(busyLevels.every((l) => levels.get(l).every((n) => n > 0)), `rodízio justo dentro de cada nível (${busyLevels.length} níveis cheios, todos com chamadas para todos)`);
check(usedLevels.length < 2 || avg(usedLevels[0]) >= avg(usedLevels[usedLevels.length - 1]), `nível mais alto atende mais (média ${avg(usedLevels[0]).toFixed(1)} contra ${avg(usedLevels[usedLevels.length - 1]).toFixed(1)} no mais baixo usado)`);
console.log(`     trabalho distribuído entre ${new Set(answered.map((x) => x.agent)).size} de ${AGENTS} atendentes`);
const p95r = pct(reaction, 95);
check(p95r < REACTION, `fila reage rápido: chamada oferecida ao atendente livre em p50 ${pct(reaction, 50)} ms / p95 ${p95r} ms (limite ${REACTION})`);
console.log(`
Resumo da carga
  chamadas: ${CALLS} em ${sendSeconds.toFixed(1)} s (${(CALLS / sendSeconds).toFixed(1)}/s); tudo encerrado em ${totalSeconds.toFixed(1)} s
  atendentes: ${AGENTS}; pico de chamadas simultâneas: ${peakActive}
  espera na fila até atender: p50 ${pct(answerWait, 50)} ms, p95 ${pct(answerWait, 95)} ms, máx ${pct(answerWait, 100)} ms
  reação da fila (chamada e atendente livres → ramal tocando): p50 ${pct(reaction, 50)} ms, p95 ${p95r} ms, máx ${pct(reaction, 100)} ms
  gravações salvas: ${rows.filter((r) => r.recordingMediaId).length}`);
await db.end();
console.log(fails ? `\n${fails} FALHA(S)` : '\nCarga do PABX: todos os testes passaram.');
process.exit(fails ? 1 : 0);
