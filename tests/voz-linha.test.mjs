// Diagnóstico das linhas de telefone: registro e resposta da operadora, última falha e isolamento por empresa.
// Precisa do Asterisk falso (mock-ari.mjs) e da API com ARI_URL, ARI_PASSWORD e VOIP_CONFIG_DIR (tests/ci.sh já sobe assim).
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

async function http(method, path, body, token) {
  for (let i = 0; ; i++) {
    const r = await fetch(API + path, {
      method, headers: { ...(body ? { 'Content-Type': 'application/json' } : {}), ...(token ? { Authorization: `Bearer ${token}` } : {}) },
      body: body ? JSON.stringify(body) : undefined,
    });
    if (r.status === 429 && i < 4) { await sleep((Number(r.headers.get('retry-after')) || 15) * 1000 + 250); continue; }
    const text = await r.text();
    let data; try { data = JSON.parse(text); } catch { data = text; }
    return { status: r.status, data };
  }
}
const ctl = async (path, body) => (await fetch(ARI + '/control/' + path, { method: body ? 'POST' : 'GET', headers: { 'Content-Type': 'application/json' }, body: body ? JSON.stringify(body) : undefined })).json();
async function until(fn, ms = 8000, every = 100) {
  const t0 = Date.now();
  let v;
  while (Date.now() - t0 < ms) { v = await fn(); if (v) return v; await sleep(every); }
  return v;
}

const login = async (email) => (await http('POST', '/api/auth/login', { email, password: process.env.SEED_PASSWORD })).data;
const A = (await login('admin@teste.invalid')).accessToken;
const ana = await login('ana@teste.invalid');
const stamp = Date.now().toString(36);
const dept = (await http('GET', '/api/departments', null, A)).data.find((d) => d.name.startsWith('Suporte')).id;
const endpoint = (id) => `t_${id.replace(/-/g, '')}`;
const create = async (name, trunk, extra = {}) => (await http('POST', '/api/channels', {
  type: 'voice', name: `${name} ${stamp}`, settings: { trunk, defaultDepartmentId: dept, voice: { ivr: [], record: false, outbound: { enabled: true, manualDial: 'everyone' } } }, ...extra,
}, A)).data;
const secrets = { sipPassword: 'senha-do-tronco-123' };
const reg = await create('Registrada', { host: '203.0.113.10', port: 5061, transport: 'tls', register: true, username: 'contaA' }, { secrets });
const ip = await create('Por IP', { host: '203.0.113.11', transport: 'tcp', register: false, maxCalls: 1 });
const nopass = await create('Sem senha', { host: '203.0.113.12', register: true, username: 'contaC' });
const CLIENT = 'sip:contaA@203.0.113.10:5061;transport=tls';
const SERVER = 'sip:203.0.113.10:5061;transport=tls';
const metric = (value) => `# TYPE asterisk_pjsip_outbound_registration_status gauge\nasterisk_pjsip_outbound_registration_status{eid="02:00",username="${CLIENT}",domain="${SERVER}",channel_type="PJSIP"} ${value}\n`;
const reach = (channel, online) => ctl('agent', { endpoint: endpoint(channel.id), registered: online });
const status = async (token = A) => (await http('GET', '/api/voice/lines/status', null, token));
const lineOf = async (channel) => (await status()).data.find((l) => l.channelId === channel.id);
const is = async (channel, level, title) => {
  const l = await lineOf(channel);
  return [l?.level === level && title.test(l.title), `${l?.level}: ${l?.title}`];
};
const expect = async (channel, level, title, label) => { const [ok, seen] = await is(channel, level, title); check(ok, `${label} (${seen})`); };

check((await status(ana.accessToken)).status === 403, 'atendente não vê o diagnóstico');
check((await http('GET', '/api/voice/lines/status')).status === 401, 'sem login, nada');

await reach(reg, true); await reach(ip, true);
await ctl('config', { metrics: metric(1) });
await expect(reg, 'ok', /^Registrada na operadora$/, 'registrada: métrica do Asterisk casada pelo endereço TLS');
await expect(ip, 'ok', /A operadora responde/, 'linha sem registro, operadora respondendo');
await expect(nopass, 'error', /Falta o usuário ou a senha/, 'registro ligado sem senha é apontado');
await ctl('config', { metrics: metric(2) });
await expect(reg, 'error', /recusou o registro/, 'operadora responde mas recusa o registro');
await reach(reg, false);
await expect(reg, 'error', /não responde/, 'sem resposta não é tratado como senha errada');
await ctl('config', { metrics: metric(1) });
await expect(reg, 'warn', /Registrada, mas/, 'registrada sem responder ao teste de contato');
await reach(reg, true);
await ctl('config', { metrics: '' });
await expect(reg, 'warn', /Aguardando o registro/, 'ainda sem resposta do registro');
await ctl('config', { metrics: null });
await expect(reg, 'warn', /não informa o registro/, 'Asterisk antigo (sem métricas): avisa para atualizar');
await ctl('config', { metrics: metric(1) });
await reach(ip, false);
await expect(ip, 'error', /não responde/, 'linha por IP fora do ar');
await http('PATCH', `/api/channels/${ip.id}`, { active: false }, A);
await expect(ip, 'off', /desativada/, 'linha desativada');
await http('PATCH', `/api/channels/${ip.id}`, { active: true }, A);
await reach(ip, true);

// Última falha: saída que a operadora não aceita aparece; "ocupado" não é problema da linha.
await ctl('agent', { endpoint: `a_${ana.user.id.replace(/-/g, '')}`, registered: true, mode: 'answer', delayMs: 30 });
const dial = async (mode, number) => {
  await ctl('config', { customer: { mode, delayMs: 40 } });
  await http('PUT', '/api/voice/me/state', { status: 'available' }, ana.accessToken);
  const r = await http('POST', '/api/voice/calls/outbound', { channelId: reg.id, number }, ana.accessToken);
  if (r.status !== 201) console.log('     ligação não iniciada:', JSON.stringify(r.data));
  await until(async () => (await db.query('SELECT "endedAt" FROM voice_calls WHERE id = $1', [r.data.callId])).rows[0]?.endedAt);
};
await dial('invalid', '51 98888-0001');
let line = await lineOf(reg);
check(/número não existe/.test(line.lastFailure?.reason ?? '') && line.lastFailure.to.endsWith('988880001'), `última falha com o motivo em português (${line.lastFailure?.reason})`);
await dial('busy', '51 98888-0002');
line = await lineOf(reg);
check(line.lastFailure?.to.endsWith('988880001'), 'ocupado não substitui a falha da linha');
await dial('fail', '51 98888-0003');
line = await lineOf(reg);
check(line.lastFailure?.reason === 'operadora indisponível', `operadora que nem deixa discar (${line.lastFailure?.reason})`);

// Chamada recebida e recusada pela central (teto da linha)
check(line.lastInboundAt === null, 'sem ligações recebidas ainda');
await ctl('call', { trunk: endpoint(ip.id), from: '5511955554444', exten: '1130000001', name: '' });
await until(async () => (await lineOf(ip)).lastInboundAt);
await ctl('call', { trunk: endpoint(ip.id), from: '5511955553333', exten: '1130000001', name: '' });
const refused = await until(async () => (await lineOf(ip)).lastRefused);
check(!!(await lineOf(ip)).lastInboundAt, 'mostra quando chegou a última ligação');
check(refused?.from === '5511955553333' && /1 ao mesmo tempo/.test(refused.reason), `chamada recusada pelo teto aparece na linha (${refused?.reason})`);

// Outra empresa não enxerga as linhas desta
const other = await http('POST', '/api/auth/signup', { companyName: `Outra ${stamp}`, name: 'Dona', email: `dona-${stamp}@linha.local`, password: 'Outra@123456' });
const theirs = await status(other.data.accessToken);
check(theirs.status === 200 && theirs.data.length === 0, 'outra empresa não vê as linhas nem o histórico');

for (const c of [reg, ip, nopass]) await http('DELETE', `/api/channels/${c.id}`, null, A);
await ctl('config', { metrics: null, customer: {} });
await db.end();
console.log(fails ? `\n${fails} falha(s)` : '\nDiagnóstico das linhas: todos os testes passaram');
process.exit(fails ? 1 : 0);
