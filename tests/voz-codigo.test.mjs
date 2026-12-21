// Receber ligação com código de acesso: a próxima ligação da linha pula URA, IA e fila, vai para o administrador
// (ou é gravada), o áudio some em pouco tempo e só quem tem permissão mexe nisso.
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
  const buf = Buffer.from(await r.arrayBuffer());
  const type = r.headers.get('content-type') ?? '';
  let data = buf;
  if (!type.startsWith('audio/')) { try { data = JSON.parse(buf.toString('utf8')); } catch { data = buf.toString('utf8'); } }
  return { status: r.status, data, headers: r.headers };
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
const sup = await login('supervisor@teste.invalid');
const A = admin.accessToken;
await until(async () => (await http('GET', '/api/voice/me', null, A)).data.connected, 'ARI', 20000, 500);
const D = (await http('GET', '/api/departments', null, A)).data.find((d) => d.name.startsWith('Suporte')).id;
const register = (registered, extra = {}) => ctl('agent', { endpoint: ep(admin.user.id), registered, mode: 'answer', delayMs: 300, ...extra });
const setState = (u, status) => http('PUT', '/api/voice/me/state', { status }, u.accessToken);
const myState = async () => (await http('GET', '/api/voice/me', null, A)).data;
await register(false);
await setState(admin, 'offline');

const ch = await http('POST', '/api/channels', {
  type: 'voice', name: 'Código',
  settings: {
    trunk: { host: 'sip.operadora-teste.com.br', username: 'codigo', register: true }, defaultDepartmentId: D,
    voice: { ivr: [{ digit: '1', departmentId: D }], ivrTimeoutSeconds: 5, ringSeconds: 5, maxWaitSeconds: 600, record: false },
  },
  secrets: { sipPassword: 'SenhaDoTronco-Op4' },
}, A);
check(ch.status === 201, 'canal de voz para o código');
const CH = ch.data.id;
const TRUNK = `t_${CH.replace(/-/g, '')}`;
const wav = Buffer.alloc(44 + 1600);
wav.write('RIFF', 0); wav.writeUInt32LE(36 + 1600, 4); wav.write('WAVE', 8); wav.write('fmt ', 12); wav.writeUInt32LE(16, 16);
wav.writeUInt16LE(1, 20); wav.writeUInt16LE(1, 22); wav.writeUInt32LE(8000, 24); wav.writeUInt32LE(16000, 28); wav.writeUInt16LE(2, 32);
wav.writeUInt16LE(16, 34); wav.write('data', 36); wav.writeUInt32LE(1600, 40);
const fd = new FormData();
fd.append('file', new Blob([wav], { type: 'audio/wav' }), 'menu.wav');
check((await http('POST', `/api/voice/channels/${CH}/prompts/menu`, fd, A)).status === 201, 'áudio do menu enviado');

const state = () => ctl('state');
const channel = async (id) => (await state()).channels.find((c) => c.id === id);
const played = async (chan) => (await state()).plays.filter((p) => p.chan === chan).length;
const callsFrom = async (from) => (await db.query('SELECT count(*)::int AS n FROM voice_calls WHERE "fromNumber" = $1', [from])).rows[0].n;
const ring = async (from) => (await ctl('call', { trunk: TRUNK, from, exten: '1130000000', name: '' })).chan;
const status = async (token = A) => (await http('GET', '/api/voice/code-call', null, token)).data;
const arm = (minutes = 5, token = A, channelId = CH) => http('POST', '/api/voice/code-call', { channelId, minutes }, token);
const line = async () => (await status()).lines.find((l) => l.channelId === CH);
const capture = async (from) => (await status()).captures.find((c) => c.from === from);
const captureIs = async (from, st) => {
  const found = await until(async () => { const c = await capture(from); return c?.status === st ? c : null; }, `captura ${st}`, 8000, 200);
  if (!found) console.log('     ', JSON.stringify(await status()));
  return found;
};

// ---------------- Permissão e validação ----------------
for (const [who, token] of [['atendente', ana.accessToken], ['supervisor', sup.accessToken]]) {
  check((await arm(5, token)).status === 403 && (await http('GET', '/api/voice/code-call', null, token)).status === 403, `${who} não usa o recebimento de código`);
}
check((await arm(60)).status === 400 && (await arm(1)).status === 400, 'tempo fora do intervalo é recusado');
check((await arm(5, A, '00000000-0000-4000-8000-000000000000')).status === 404, 'linha inexistente');

// ---------------- Sem ramal conectado: a central atende e grava ----------------
const r1 = await arm(5);
check(r1.status === 201 && r1.data.lines.find((l) => l.channelId === CH).armed.mine === true, 'linha esperando o código');
const c1 = await ring('5511900000001');
await captureIs('5511900000001', 'recording');
await sleep(300);
check((await channel(c1))?.state === 'Up' && (await state()).recordings.some((n) => n.startsWith('omni_code_')), 'ligação atendida e gravando');
check((await played(c1)) === 0, 'sem URA nem áudio para quem ligou');
check((await callsFrom('5511900000001')) === 0, 'não vira atendimento nem aparece no histórico');
check((await line()).armed === null, 'vale para uma ligação só');
await ctl('hangup', { chan: c1 });
const k1 = await captureIs('5511900000001', 'ready');
check(!!k1, 'áudio pronto quando quem ligou desliga');
const audio = await http('GET', `/api/voice/code-call/${k1.id}/audio`, null, A);
check(audio.status === 200 && audio.data.subarray(0, 4).toString() === 'RIFF' && audio.headers.get('cache-control') === 'no-store', 'administrador ouve o áudio, sem cache');
check((await http('GET', `/api/voice/code-call/${k1.id}/audio`, null, sup.accessToken)).status === 403, 'outro perfil não ouve');
check(!(await state()).stored.some((n) => n.startsWith('omni_code_')), 'gravação não fica no disco do Asterisk');

// A próxima volta ao normal (URA)
const c2 = await ring('5511900000002');
check(!!(await until(async () => (await played(c2)) > 0, 'menu')), 'a ligação seguinte volta para a URA');
check((await callsFrom('5511900000002')) === 1, 'e é um atendimento normal');
await ctl('hangup', { chan: c2 });

// ---------------- Ramal conectado: toca no administrador ----------------
await register(true);
await sleep(200);
await setState(admin, 'available');
await arm(5);
const c3 = await ring('5511900000003');
await captureIs('5511900000003', 'ringing');
check((await channel(c3))?.state === 'Ring', 'quem ligou só é atendido quando o administrador atende');
check((await myState()).status === 'paused', 'o administrador não recebe outra chamada enquanto isso');
await captureIs('5511900000003', 'talking');
const st3 = await state();
const adminLeg = st3.channels.find((c) => c.endpoint === ep(admin.user.id));
const bridge = st3.bridges.find((b) => b.channels.includes(c3));
check(adminLeg && bridge?.channels.includes(adminLeg.id) && bridge.recording?.startsWith('omni_code_'), 'administrador e ligação juntos, gravando');
await ctl('hangup', { chan: c3 });
check(!!(await captureIs('5511900000003', 'ready')), 'fica o áudio para ouvir de novo');
await until(async () => (await myState()).status === 'available', 'volta a disponível');
st3.after = await state();
check(!st3.after.channels.some((c) => c.id === adminLeg.id) && !st3.after.bridges.length, 'nada sobra na central');
check((await myState()).status === 'available', 'o administrador volta a ficar disponível');

// ---------------- Não atendeu: grava ----------------
await register(true, { mode: 'noanswer', noAnswerMs: 500 });
await arm(5);
const c4 = await ring('5511900000004');
await captureIs('5511900000004', 'recording');
await sleep(300);
check((await channel(c4))?.state === 'Up', 'sem resposta no ramal, a central atende e grava');
await ctl('hangup', { chan: c4 });
check(!!(await captureIs('5511900000004', 'ready')), 'código gravado mesmo sem ninguém atender');

// ---------------- Cancelar e apagar ----------------
await register(false);
await arm(2);
check((await http('DELETE', `/api/voice/code-call/${CH}`, null, A)).status === 200 && (await line()).armed === null, 'cancelar a espera');
const c5 = await ring('5511900000005');
check(!!(await until(async () => (await played(c5)) > 0, 'menu')), 'depois de cancelar, a ligação vai para a URA');
await ctl('hangup', { chan: c5 });
check((await http('DELETE', `/api/voice/code-call/${k1.id}/audio`, null, A)).status === 200, 'apagar o áudio');
check((await http('GET', `/api/voice/code-call/${k1.id}/audio`, null, A)).status === 404, 'apagado não volta');

const audit = (await db.query(`SELECT DISTINCT action FROM audit_logs WHERE action LIKE 'voice.code%'`)).rows.map((r) => r.action);
check(['voice.code_arm', 'voice.code_received', 'voice.code_listen', 'voice.code_cancel', 'voice.code_delete'].every((a) => audit.includes(a)), 'tudo fica na auditoria');

await setState(admin, 'offline');
await http('PATCH', `/api/channels/${CH}`, { active: false }, A);
await db.end();
console.log(fails ? `\n${fails} FALHA(S)` : '\nCódigo de acesso por ligação: todos os testes passaram.');
process.exit(fails ? 1 : 0);
