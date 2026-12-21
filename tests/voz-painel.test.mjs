// Painel de call center: números ao vivo por fila, monitoria pelo supervisor (ouvir, sussurrar, entrar),
// mudar ligação de fila, pausar/liberar atendente, permissões e auditoria.
// Precisa do Asterisk falso (mock-ari.mjs) e da API com ARI_URL, ARI_PASSWORD, VOIP_CONFIG_DIR e VOIP_SOUNDS_DIR (tests/ci.sh já sobe assim).
import { createRequire } from 'node:module';
const apiRequire = createRequire(new URL('../apps/api/package.json', import.meta.url));
const { Client } = apiRequire('pg');
const db = new Client({ connectionString: process.env.DATABASE_URL });
await db.connect();

const API = process.env.API_URL ?? 'http://localhost:3001';
const ARI = process.env.MOCK_ARI_URL ?? 'http://localhost:4020';
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
let fails = 0;
const check = (cond, label) => { console.log(`${cond ? 'OK  ' : 'FALHA'} ${label}`); if (!cond) fails++; };

async function fetchRL(url, opts) {
  for (let i = 0; ; i++) {
    const r = await fetch(url, opts);
    if (r.status !== 429 || i >= 4) return r;
    const wait = Number(r.headers.get('retry-after')) || 15;
    console.log(`     (limite de requisições atingido, aguardando ${wait}s)`);
    await sleep(wait * 1000 + 250);
  }
}
async function http(method, path, body, token) {
  const isForm = body instanceof FormData;
  const r = await fetchRL(API + path, {
    method, headers: { ...(isForm || !body ? {} : { 'Content-Type': 'application/json' }), ...(token ? { Authorization: `Bearer ${token}` } : {}) },
    body: isForm ? body : body ? JSON.stringify(body) : undefined,
  });
  const text = await r.text();
  let data; try { data = JSON.parse(text); } catch { data = text; }
  return { status: r.status, data };
}
const ctl = async (path, body) => (await fetch(ARI + '/control/' + path, { method: body ? 'POST' : 'GET', headers: { 'Content-Type': 'application/json' }, body: body ? JSON.stringify(body) : undefined })).json();
const ep = (userId) => `a_${userId.replace(/-/g, '')}`;
async function until(fn, label, ms = 6000, every = 80) {
  const t0 = Date.now();
  let v;
  while (Date.now() - t0 < ms) { v = await fn(); if (v) return v; await sleep(every); }
  console.log(`     (tempo esgotado esperando: ${label})`);
  return v;
}

const login = async (email) => (await http('POST', '/api/auth/login', { email, password: process.env.SEED_PASSWORD })).data;
const admin = await login('admin@teste.invalid');
const ana = await login('ana@teste.invalid');
const bruno = await login('bruno@teste.invalid');
const sup = await login('supervisor@teste.invalid');
const A = admin.accessToken;
const S = sup.accessToken;
await until(async () => (await http('GET', '/api/voice/me', null, A)).data.connected, 'ARI', 20000, 500);
const depts = (await http('GET', '/api/departments', null, A)).data;
const D = Object.fromEntries(depts.map((d) => [d.name.split(' ')[0], d.id]));

const setState = (u, status, reason) => http('PUT', '/api/voice/me/state', { status, ...(reason ? { reason } : {}) }, u.accessToken);
const myState = async (u) => (await http('GET', '/api/voice/me', null, u.accessToken)).data;
const board = async () => (await http('GET', '/api/voice/board', null, S)).data;
const register = (u, registered = true) => ctl('agent', { endpoint: ep(u.user.id), registered, mode: 'answer', delayMs: 30 });
for (const u of [ana, bruno, sup, admin]) { await register(u); await setState(u, 'offline'); }

const ch = await http('POST', '/api/channels', {
  type: 'voice', name: 'Painel',
  settings: {
    trunk: { host: 'sip.operadora-teste.com.br', username: 'painel', register: true }, defaultDepartmentId: D.Suporte,
    voice: { ivr: [], ivrTimeoutSeconds: 2, ringSeconds: 5, wrapUpSeconds: 0, maxWaitSeconds: 600, record: false },
  },
  secrets: { sipPassword: 'SenhaDoTronco-Op3' },
}, A);
check(ch.status === 201, 'canal de voz para o painel');
const CH = ch.data.id;
const TRUNK = `t_${CH.replace(/-/g, '')}`;
const mkQueue = async (name, extra = {}) => {
  const r = await http('POST', '/api/voice/queues', { name, departmentId: D.Suporte, membership: 'custom', wrapUpSeconds: 0, ...extra }, A);
  check(r.status === 201, `fila "${name}" criada`);
  return r.data.id;
};
const Q = await mkQueue('Painel A', { slaSeconds: 30, slaTarget: 80, alertWaitSeconds: 60 });
const Q2 = await mkQueue('Painel B');
await http('PUT', `/api/voice/queues/${Q}/members`, { members: [{ userId: ana.user.id }] }, A);
await http('PUT', `/api/voice/queues/${Q2}/members`, { members: [{ userId: bruno.user.id }] }, A);
await http('PATCH', `/api/channels/${CH}`, { settings: { voice: { ivr: [{ digit: '1', departmentId: D.Suporte, queueId: Q }] } } }, A);

// Sem o áudio do menu a URA não espera a tecla.
const wav = Buffer.alloc(44 + 1600);
wav.write('RIFF', 0); wav.writeUInt32LE(36 + 1600, 4); wav.write('WAVE', 8); wav.write('fmt ', 12); wav.writeUInt32LE(16, 16);
wav.writeUInt16LE(1, 20); wav.writeUInt16LE(1, 22); wav.writeUInt32LE(8000, 24); wav.writeUInt32LE(16000, 28); wav.writeUInt16LE(2, 32);
wav.writeUInt16LE(16, 34); wav.write('data', 36); wav.writeUInt32LE(1600, 40);
const fd = new FormData();
fd.append('file', new Blob([wav], { type: 'audio/wav' }), 'menu.wav');
check((await http('POST', `/api/voice/channels/${CH}/prompts/menu`, fd, A)).status === 201, 'áudio do menu enviado');

const callBy = async (id) => (await db.query('SELECT * FROM voice_calls WHERE id = $1', [id])).rows[0];
async function ring(from) {
  const t0 = new Date(Date.now() - 50);
  const { chan } = await ctl('call', { trunk: TRUNK, from, exten: '1130000000', name: '' });
  const call = await until(async () => (await db.query('SELECT * FROM voice_calls WHERE "fromNumber" = $1 AND direction = \'in\' AND "startedAt" >= $2 ORDER BY "startedAt" DESC LIMIT 1', [from, t0])).rows[0], `chamada ${from}`);
  await until(async () => (await ctl('state')).plays.some((p) => p.chan === chan && p.media.endsWith('/menu')), 'menu');
  await ctl('dtmf', { chan, digit: '1' });
  return { chan, id: call.id };
}
const status = (id, st) => until(async () => { const c = await callBy(id); return c?.status === st ? c : null; }, `chamada ${st}`);
const state = () => ctl('state');
const legsOf = async (u) => (await state()).channels.filter((c) => c.endpoint === ep(u.user.id));
const bridgeOf = async (chanId) => (await state()).bridges.find((b) => b.channels.includes(chanId));
const connected = (u) => until(async () => (await myState(u)).monitoring?.connected, 'monitoria conectada');
const monitor = (id, mode, token = S) => http('POST', `/api/voice/calls/${id}/monitor`, { mode }, token);

// ---------------- Painel ao vivo ----------------
await setState(ana, 'available');
const c1 = await ring('5588911120001');
check(!!(await status(c1.id, 'answered')), 'chamada atendida');
check((await callBy(c1.id)).queueId === Q, 'a tecla 1 leva à fila do painel');
let b = await board();
let bq = b.queues.find((q) => q.queueId === Q);
check(bq && bq.agentsBusy === 1 && bq.agentsOnline === 1 && bq.agentsAvailable === 0, 'painel: ocupação da fila');
check(bq.today.answered === 1 && bq.today.abandoned === 0 && bq.today.serviceLevel === 100, 'painel: números de hoje da fila');
check(bq.slaTarget === 80 && bq.alertWaitSeconds === 60, 'painel: meta e limite de alerta da fila');
check(b.agents.find((a) => a.userId === ana.user.id)?.answeredToday >= 1, 'painel: atendidas hoje por atendente');

// ---------------- Permissões ----------------
check((await monitor(c1.id, 'listen', bruno.accessToken)).status === 403, 'atendente não monitora');
check((await http('GET', '/api/voice/board', null, bruno.accessToken)).status === 403, 'atendente não vê o painel');
check((await monitor('00000000-0000-4000-8000-000000000000', 'listen')).status === 404, 'ligação inexistente');
check((await monitor(c1.id, 'espiar')).status === 400, 'modo desconhecido é recusado');
await register(sup, false);
check((await monitor(c1.id, 'listen')).status === 400, 'sem o ramal conectado não há monitoria');
await register(sup, true);

// ---------------- Ouvir ----------------
const anaLeg = (await legsOf(ana))[0];
const callBridge = await bridgeOf(anaLeg.id);
const r1 = await monitor(c1.id, 'listen');
check(r1.status === 201 && r1.data.ringing === true, 'escuta pedida: o ramal do supervisor é chamado');
check(!!(await connected(sup)), 'monitoria conectada');
let st = await state();
let snoop = st.snoops.at(-1);
check(snoop.of === anaLeg.id && snoop.spy === 'both' && snoop.whisper === 'none', 'escuta: ouve os dois lados sem falar');
let supLeg = (await legsOf(sup))[0];
let monBridge = await bridgeOf(supLeg.id);
check(monBridge && monBridge.id !== callBridge.id && (await until(async () => (await bridgeOf(snoop.id))?.id === monBridge.id, 'espião na ponte')), 'supervisor e escuta numa ponte própria');
check((await bridgeOf(anaLeg.id)).channels.length === 2, 'a ligação continua só com cliente e atendente');
check((await myState(sup)).monitoring.agentName === ana.user.name, 'telefone do supervisor mostra quem está sendo ouvido');
b = await board();
check(b.calls.find((c) => c.id === c1.id)?.monitors[0]?.mode === 'listen', 'painel mostra quem está ouvindo');

// ---------------- Sussurrar, entrar e voltar a ouvir ----------------
check((await monitor(c1.id, 'whisper')).data.ringing === false, 'troca para sussurro sem ligar de novo');
await until(async () => (await state()).snoops.at(-1).whisper === 'out', 'sussurro');
st = await state();
snoop = st.snoops.at(-1);
check(snoop.whisper === 'out' && st.channels.filter((c) => c.kind === 'n').length === 1, 'sussurro: a voz vai só para o atendente (um espião por vez)');
check((await myState(sup)).monitoring?.mode === 'whisper', 'monitoria segue ativa depois da troca');

await monitor(c1.id, 'barge');
await until(async () => (await bridgeOf(supLeg.id))?.id === callBridge.id, 'entrada na ligação');
st = await state();
check(st.bridges.find((x) => x.id === callBridge.id).channels.length === 3, 'entrar: os três na mesma conversa');
check(!st.channels.some((c) => c.kind === 'n') && !st.bridges.some((x) => x.id === monBridge.id), 'espião e ponte da escuta são desfeitos');

await monitor(c1.id, 'listen');
await until(async () => (await bridgeOf(supLeg.id))?.id !== callBridge.id && (await state()).channels.some((c) => c.kind === 'n'), 'volta à escuta');
check((await bridgeOf(anaLeg.id)).channels.length === 2, 'voltar a ouvir tira o supervisor da conversa');

check((await http('DELETE', '/api/voice/monitor', null, S)).status === 200, 'supervisor sai da monitoria');
await until(async () => !(await legsOf(sup)).length, 'ramal do supervisor desligado');
st = await state();
check(!st.channels.some((c) => c.kind === 'n') && st.bridges.length === 1, 'nada sobra na central');
check((await callBy(c1.id)).status === 'answered' && (await myState(sup)).monitoring === null, 'a ligação do cliente continua');

// ---------------- Supervisor que está na fila volta a ficar disponível ----------------
await http('PUT', `/api/voice/queues/${Q}/members`, { members: [{ userId: ana.user.id }, { userId: sup.user.id, level: 2 }] }, A);
await setState(sup, 'available');
await monitor(c1.id, 'listen');
await connected(sup);
check((await myState(sup)).status === 'paused', 'quem monitora não recebe chamada da fila');
supLeg = (await legsOf(sup))[0];
await ctl('hangup', { chan: supLeg.id });
await until(async () => (await myState(sup)).status === 'available', 'volta a disponível');
check((await myState(sup)).status === 'available' && (await myState(sup)).monitoring === null, 'ao desligar o telefone volta a ficar disponível');
await setState(sup, 'offline');

// ---------------- Fim da ligação encerra a monitoria ----------------
await monitor(c1.id, 'whisper');
await connected(sup);
await ctl('hangup', { chan: c1.chan });
await status(c1.id, 'completed');
await until(async () => !(await legsOf(sup)).length, 'monitoria encerrada com a ligação');
st = await state();
check(!st.channels.some((c) => c.kind === 'n') && (await myState(sup)).monitoring === null, 'cliente desligou: a monitoria acaba junto');
check((await monitor(c1.id, 'listen')).status === 409, 'ligação encerrada não pode ser monitorada');

// ---------------- Mudar de fila e pausar atendente ----------------
check((await http('PUT', `/api/voice/agents/${ana.user.id}/state`, { status: 'paused' }, S)).status === 200, 'supervisor pausa atendente');
check((await myState(ana)).status === 'paused', 'atendente em pausa');
check((await http('PUT', `/api/voice/agents/${ana.user.id}/state`, { status: 'available' }, S)).status === 200 && (await myState(ana)).status === 'available', 'supervisor libera a pausa');
check((await http('PUT', `/api/voice/agents/${ana.user.id}/state`, { status: 'available' }, S)).status === 409, 'só libera quem está em pausa');
await setState(ana, 'paused', 'Almoço');
await setState(bruno, 'paused', 'Almoço');

const c2 = await ring('5588911120002');
await status(c2.id, 'queued');
check((await monitor(c2.id, 'listen')).status === 409, 'ligação esperando na fila não tem escuta');
const move = (id, queueId, token = S) => http('POST', `/api/voice/calls/${id}/move`, { queueId }, token);
check((await move(c2.id, Q2, bruno.accessToken)).status === 403, 'atendente não muda ligação de fila');
check((await move(c2.id, '00000000-0000-4000-8000-000000000000')).status === 404, 'fila inexistente');
check((await move(c2.id, Q)).status === 409, 'mover para a própria fila não faz nada');
check((await move(c2.id, Q2)).status === 201, 'ligação movida para outra fila');
const moved = await callBy(c2.id);
check(moved.queueId === Q2 && moved.status === 'queued', 'ligação esperando na nova fila');
const entries = (await db.query('SELECT * FROM voice_queue_entries WHERE "callId" = $1 ORDER BY "enteredAt"', [c2.id])).rows;
check(entries.length === 2 && entries[0].queueId === Q && entries[0].outcome === 'transfer' && entries[1].queueId === Q2, 'as duas passagens ficam registradas');
b = await board();
check(b.queues.find((q) => q.queueId === Q2).waiting === 1 && b.queues.find((q) => q.queueId === Q).waiting === 0, 'painel reflete a mudança');
check(b.queues.find((q) => q.queueId === Q2).oldestQueuedAt > 0, 'painel: desde quando o primeiro espera');
await setState(bruno, 'available');
check(!!(await status(c2.id, 'answered')), 'quem atende é o atendente da nova fila');
check((await callBy(c2.id)).agentUserId === bruno.user.id, 'atendida pelo Bruno');
check((await move(c2.id, Q)).status === 409, 'ligação em conversa não se move de fila');
await ctl('hangup', { chan: c2.chan });
await status(c2.id, 'completed');

// ---------------- Permissão retirada ----------------
const users = (await http('GET', '/api/users', null, A)).data;
const supRow = users.find((u) => u.id === sup.user.id);
check(supRow.permissions.includes('voice.monitor'), 'supervisor pode monitorar por padrão');
await http('PATCH', `/api/users/${sup.user.id}`, { permissions: supRow.permissions.filter((p) => p !== 'voice.monitor') }, A);
await sleep(10_500); // o estado do usuário fica em cache por 10 s
check((await monitor(c2.id, 'listen')).status === 403, 'permissão retirada bloqueia a monitoria');
await http('PATCH', `/api/users/${sup.user.id}`, { permissions: supRow.permissions }, A);

const audit = (await db.query(`SELECT DISTINCT action FROM audit_logs WHERE action IN ('voice.monitor_start','voice.monitor_mode','voice.monitor_stop','voice.move')`)).rows.map((r) => r.action);
check(audit.length === 4, 'monitoria e mudança de fila ficam na auditoria');

for (const u of [ana, bruno, sup, admin]) await setState(u, 'offline');
await http('DELETE', `/api/voice/queues/${Q}`, null, A);
await http('DELETE', `/api/voice/queues/${Q2}`, null, A);
await db.end();
console.log(fails ? `\n${fails} FALHA(S)` : '\nPainel de call center: todos os testes passaram.');
process.exit(fails ? 1 : 0);
