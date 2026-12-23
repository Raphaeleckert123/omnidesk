// Número de saída por ramal, ligação para fora pelo teclado do telefone de mesa ou ATA e endereço do aparelho.
// Precisa do mesmo ambiente dos outros testes de voz (mock-ari.mjs) e de VOIP_DEVICE_NETS na API.
import { createRequire } from 'node:module';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { io } from 'socket.io-client';
const require = createRequire(new URL('../apps/api/package.json', import.meta.url));
const { Client } = require('pg');
const db = new Client({ connectionString: process.env.DATABASE_URL });
await db.connect();

const API = process.env.API_URL ?? 'http://localhost:3001';
const ARI = process.env.MOCK_ARI_URL ?? 'http://localhost:4020';
const CONF = process.env.VOIP_CONFIG_DIR;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
let fails = 0;
const check = (cond, label) => { console.log(`${cond ? 'OK  ' : 'FALHA'} ${label}`); if (!cond) fails++; };
async function http(method, path, body, token) {
  const r = await fetch(API + path, {
    method, headers: { ...(body ? { 'Content-Type': 'application/json' } : {}), ...(token ? { Authorization: `Bearer ${token}` } : {}) },
    body: body ? JSON.stringify(body) : undefined,
  });
  const text = await r.text();
  let data; try { data = JSON.parse(text); } catch { data = text; }
  return { status: r.status, data };
}
const ctl = async (path, body) => (await fetch(ARI + '/control/' + path, { method: body ? 'POST' : 'GET', headers: { 'Content-Type': 'application/json' }, body: body ? JSON.stringify(body) : undefined })).json();
async function until(fn, label, ms = 6000, every = 100) {
  const t0 = Date.now();
  let v;
  while (Date.now() - t0 < ms) { v = await fn(); if (v) return v; await sleep(every); }
  console.log(`     (tempo esgotado esperando: ${label})`);
  return v;
}
const login = async (who) => (await http('POST', '/api/auth/login', { email: `${who}@teste.invalid`, password: process.env.SEED_PASSWORD })).data;
const [admin, ana, bruno, sup] = [await login('admin'), await login('ana'), await login('bruno'), await login('supervisor')];
const A = admin.accessToken;
const D = Object.fromEntries((await http('GET', '/api/departments', null, A)).data.map((d) => [d.name.split(' ')[0], d.id]));
const stamp = Date.now().toString(36);
const web = (u) => `a_${u.user.id.replace(/-/g, '')}`;
const mesa = (u) => `d_${u.user.id.replace(/-/g, '')}`;
const trunkOf = (id) => `t_${id.replace(/-/g, '')}`;

// ---- Linhas com números
const voice = (outbound = {}) => ({ ivr: [], ringSeconds: 5, wrapUpSeconds: 0, record: false, outbound: { enabled: true, manualDial: 'everyone', ...outbound } });
const N1 = '5551333300001', N2 = '5551333300002', N3 = '5511444400003';
const trunk = (extra) => ({ host: 'sip.numeros-teste.com.br', username: 'conta', ...extra });
const mk = async (name, t, dept, v = voice()) => http('POST', '/api/channels', { type: 'voice', name: `${name} ${stamp}`, settings: { trunk: t, defaultDepartmentId: dept, voice: v } }, A);
check((await mk('Ruim', trunk({ fromNumbers: [{ number: N1 }, { number: N1 }] }), D.Suporte)).status === 400, 'número repetido na lista da linha é recusado');
check((await mk('Ruim', trunk({ fromNumbers: [{ number: '12;34567890' }] }), D.Suporte)).status === 400, 'número com caractere estranho é recusado');
check((await mk('Ruim', trunk({ fromNumbers: [{ number: N1 }], fromNumber: N2 }), D.Suporte)).status === 400, 'o número padrão precisa estar na lista');
const one = await mk('Matriz', trunk({ fromNumbers: [{ number: N1, label: 'Geral' }, { number: N2, label: 'Cobrança' }], fromNumber: N1 }), D.Suporte);
const two = await mk('Filial', trunk({ fromNumbers: [{ number: N3 }], callerIdMode: 'from' }), D.Financeiro);
const old = await mk('Antiga', trunk({}), D.Suporte);
check([one, two, old].every((r) => r.status === 201), 'linhas com números de saída criadas');
const [L1, L2, L3] = [one, two, old].map((r) => r.data.id);

for (const u of [ana, bruno, sup]) await ctl('agent', { endpoint: web(u), registered: true, mode: 'answer', delayMs: 20 });
await ctl('config', { customer: { mode: 'answer', delayMs: 40 } });
const state = (u, status) => http('PUT', '/api/voice/me/state', { status }, u.accessToken);
const me = async (u) => (await http('GET', '/api/voice/me', null, u.accessToken)).data;
for (const u of [ana, bruno, sup]) await state(u, 'paused');

const row = async (id) => (await db.query('SELECT * FROM voice_calls WHERE id = $1', [id])).rows[0];
const lastOf = async (u) => (await db.query(`SELECT * FROM voice_calls WHERE "agentUserId" = $1 AND direction = 'out' ORDER BY "startedAt" DESC LIMIT 1`, [u.user.id])).rows[0];
const dialsOf = async (id) => (await ctl('state')).dials.filter((d) => d.callId === id);
async function hang(id) {
  for (const d of await dialsOf(id)) await ctl('hangup', { chan: d.id });
  await until(async () => (await row(id))?.endedAt, 'ligação encerrada');
}
/** Liga, espera o cliente atender e devolve o que foi para a operadora. */
async function out(u, body) {
  const r = await http('POST', '/api/voice/calls/outbound', { number: '51 99999-1234', ...body }, u.accessToken);
  if (r.status !== 201) return { status: r.status, message: r.data.message };
  await until(async () => (await row(r.data.callId))?.status === 'answered', 'cliente atendeu');
  const [d] = await dialsOf(r.data.callId);
  const view = (await me(u)).call;
  await hang(r.data.callId);
  await until(async () => (await me(u)).status !== 'oncall', 'atendente liberado');
  const pai = d.variables?.['PJSIP_HEADER(add,P-Asserted-Identity)'];
  return { status: 201, trunk: d.trunk, callerId: d.callerId, pai, from: (await row(r.data.callId)).fromNumber, shown: view?.shown };
}
const PAI = (n) => `<sip:${n}@sip.numeros-teste.com.br>`;

// ---- Quem define: só o administrador
const list = await http('GET', '/api/voice/numbers', null, A);
check(list.status === 200 && list.data.extensions.length >= 4 && list.data.lines.find((l) => l.channelId === L1)?.numbers.map((n) => n.label).join() === 'Geral,Cobrança', 'o administrador vê ramais, linhas e números');
check(!JSON.stringify(list.data).includes('deskKey'), 'a lista não traz segredo do aparelho');
for (const u of [ana, sup]) {
  check((await http('GET', '/api/voice/numbers', null, u.accessToken)).status === 403 && (await http('PUT', '/api/voice/numbers', { userIds: [u.user.id], channelId: L1, number: N2 }, u.accessToken)).status === 403, `${u.user.name}: não escolhe o próprio número`);
}
const assign = (users, channelId, number) => http('PUT', '/api/voice/numbers', { userIds: users.map((u) => u.user.id), channelId, number }, A);
check((await assign([ana], L1, N3)).status === 400, 'número de outra linha é recusado');
check((await assign([ana], null, N1)).status === 400, 'número sem linha é recusado');
check((await http('PUT', '/api/voice/numbers', { userIds: ['00000000-0000-4000-8000-000000000000'], channelId: L1, number: N1 }, A)).status === 404, 'ramal que não existe é recusado');

// ---- O que vai para a operadora
let r = await out(ana, { channelId: L3 });
check(r.status === 201 && r.callerId === null && !r.pai && r.from === 'conta', `linha sem número: disca exatamente como antes (${JSON.stringify(r)})`);
r = await out(ana, { channelId: L1 });
check(r.pai === PAI(N1) && r.from === N1, 'ramal sem número próprio: vai o padrão da linha');
const both = await assign([ana, bruno], L1, N2);
check(both.status === 200 && both.data.extensions.filter((e) => e.outboundNumber === N2).length === 2, 'o mesmo número serve a dois ramais');
r = await out(ana);
check(r.trunk === trunkOf(L1) && r.pai === PAI(N2) && r.from === N2 && r.shown === N2, 'Ana liga com o número do ramal dela, e o painel mostra qual');
r = await out(bruno);
check(r.pai === PAI(N2) && r.from === N2, 'Bruno liga com o mesmo número');
r = await out(ana, { channelId: L3 });
check(r.trunk === trunkOf(L3) && !r.pai && r.from === 'conta', 'escolhendo outra linha, o número do ramal não vai junto');
await assign([ana], L2, N3);
r = await out(ana);
check(r.trunk === trunkOf(L2) && r.callerId === N3 && !r.pai && r.from === N3, 'número de linha de outro setor dado pelo administrador vale, e vai no From');
await assign([ana], L2, null);
r = await out(ana);
check(r.trunk === trunkOf(L2) && r.callerId === 'conta' && r.from === 'conta', 'linha que manda no From, sem padrão: vai a conta, como antes');
// Número tirado da linha.
await assign([ana], L1, N2);
await http('PATCH', `/api/channels/${L1}`, { settings: { trunk: trunk({ fromNumbers: [{ number: N1 }], fromNumber: N1 }) } }, A);
r = await out(ana);
check(r.pai === PAI(N1) && r.from === N1, 'número tirado da linha: o ramal passa a usar o padrão');
// Linha do ramal desligada.
await http('PATCH', `/api/channels/${L1}`, { active: false }, A);
r = await out(ana);
check(r.status === 201 && r.trunk !== trunkOf(L1), 'linha do ramal desligada: volta à escolha de sempre');
await http('PATCH', `/api/channels/${L1}`, { active: true, settings: { trunk: trunk({ fromNumbers: [{ number: N1 }, { number: N2 }], fromNumber: N1 }), voice: voice({ backupChannelId: L2 }) } }, A);
// Linha reserva: vai um número da operadora da reserva.
await http('PATCH', `/api/channels/${L2}`, { settings: { trunk: trunk({ fromNumbers: [{ number: N3 }], fromNumber: N3, callerIdMode: 'from' }) } }, A);
await ctl('config', { customer: { mode: 'answer', delayMs: 40, trunks: { [trunkOf(L1)]: { mode: 'congestion', delayMs: 40 } } } });
const viaB = await http('POST', '/api/voice/calls/outbound', { number: '51 99999-1234' }, ana.accessToken);
await until(async () => (await row(viaB.data.callId))?.status === 'answered', 'cliente atendeu pela reserva');
const dd = await dialsOf(viaB.data.callId);
check(dd.length === 2 && dd[0].variables?.['PJSIP_HEADER(add,P-Asserted-Identity)'] === PAI(N2) && dd[1].callerId === N3 && !dd[1].variables && (await row(viaB.data.callId)).fromNumber === N3, 'pela linha reserva vai o número dela, e o histórico mostra esse');
await hang(viaB.data.callId);
await ctl('config', { customer: { mode: 'answer', delayMs: 40 } });

// ---- Telefone de mesa
const creds = await http('POST', '/api/voice/device', undefined, ana.accessToken);
check(creds.status === 201, `aparelho da Ana criado (${creds.status})`);
const conf = () => readFileSync(`${CONF}/pjsip_omnidesk.conf`, 'utf8');
const plan = () => readFileSync(`${CONF}/extensions_omnidesk.conf`, 'utf8');
const block = (name) => conf().split('\n[').find((b) => b.startsWith(`${name}]`) && b.includes('type=endpoint')) ?? '';
if (CONF) {
  check(/context=omnidesk-mesa-/.test(block(mesa(ana))) && /context=omnidesk-ramais-/.test(block(web(ana))), 'só o telefone de mesa entra no plano que liga para fora; o do navegador, não');
  check(/\[omnidesk-mesa-\w+\]\ninclude => omnidesk-ramais-\w+\nexten => _\[0-9\+\]XXXXXX\.,1,Stasis\(omnidesk,ext,\$\{FILTER\(0-9\+,\$\{EXTEN\}\)\}\)/.test(plan()), 'número de fora discado no aparelho vai para a central, nunca direto para a operadora');
  check(/from_user=conta/.test(block(trunkOf(L1))) && !/from_user/.test(block(trunkOf(L2))) && /contact_user=conta/.test(block(trunkOf(L2))), 'linha que manda o número no From deixa a conta só no Contact');
}
await state(ana, 'offline');
const desk = (u, exten) => ctl('dial-extension', { endpoint: mesa(u), exten });
const before = (await lastOf(ana)).id;
const d1 = await desk(ana, '51999991234');
let c = await until(async () => { const x = await lastOf(ana); return x.id !== before && x.status === 'answered' ? x : null; }, 'ligação do aparelho atendida');
let st = await ctl('state');
let dial = st.dials.find((d) => d.callId === c?.id);
check(!!c && c.toNumber === '+5551999991234' && dial?.variables?.['PJSIP_HEADER(add,P-Asserted-Identity)'] === PAI(N2) && c.fromNumber === N2, 'discou no aparelho: sai com o número do ramal, registrada como as outras');
check(st.answered.includes(d1.chan) && !st.originates.some((o) => o.callId === c?.id) && st.channels.find((x) => x.id === d1.chan)?.bridge === st.channels.find((x) => x.id === dial?.id)?.bridge, 'usa a ligação que o aparelho já abriu (não toca o ramal) e junta os dois lados');
check((await me(ana)).status === 'oncall' && (await me(ana)).call?.id === c?.id, 'o painel mostra a ligação em curso');
const second = await desk(ana, '51999990000');
await sleep(300);
check(!(await ctl('state')).channels.some((x) => x.id === second.chan), 'segunda ligação ao mesmo tempo é recusada');
await ctl('hangup', { chan: d1.chan });
c = await until(async () => { const x = await row(c.id); return x.endedAt ? x : null; }, 'aparelho desligou');
check(c.status === 'completed' && (await me(ana)).status === 'offline', 'desligou: quem estava fora do PABX continua fora');
await state(ana, 'paused');
await ctl('config', { customer: { mode: 'busy', delayMs: 30 } });
await desk(ana, '51999991234');
c = await until(async () => { const x = await lastOf(ana); return x.id !== c.id && x.endedAt ? x : null; }, 'ocupado');
check(c?.hangupCause === 'ocupado' && (await me(ana)).status === 'paused', 'cliente ocupado: a pausa volta como estava');
await ctl('config', { customer: { mode: 'answer', delayMs: 40 } });

// ---- As mesmas travas do botão Ligar
const notices = [];
const sock = io(`${API}/agents`, { auth: { token: ana.accessToken }, transports: ['websocket'] });
sock.on('voice_notice', (n) => notices.push(n.text));
await until(() => sock.connected, 'tempo real');
const refused = async (exten, why, label) => {
  const n = (await ctl('state')).dials.length;
  const { chan } = await desk(ana, exten);
  const told = await until(() => notices.find((t) => why.test(t)), `aviso: ${label}`);
  const s = await ctl('state');
  check(!!told && s.dials.length === n && !s.channels.some((x) => x.id === chan) && s.hangups[chan] === '21', `${label} (${told ?? 'sem aviso'})`);
  notices.length = 0;
};
await refused('00351912345678', /internacion/i, 'internacional continua bloqueado no aparelho');
await refused('09001234567', /0900/, '0900 também');
await http('PATCH', `/api/channels/${L1}`, { settings: { voice: voice({ manualDial: 'supervisors' }) } }, A);
await refused('51999991234', /discagem livre/, 'discagem livre só para supervisores vale no aparelho');
check((await db.query(`SELECT count(*)::int AS n FROM audit_logs WHERE action = 'voice.desk_refused' AND "userId" = $1`, [ana.user.id])).rows[0].n >= 4, 'as recusas ficam na auditoria');
await http('PATCH', `/api/channels/${L1}`, { settings: { voice: voice() } }, A);
const his = (await lastOf(bruno)).id;
const intruder = await ctl('dial-extension', { endpoint: web(bruno), exten: '51999991234' });
await sleep(300);
check(!(await ctl('state')).channels.some((x) => x.id === intruder.chan) && (await lastOf(bruno)).id === his, 'ramal do navegador não disca para fora por esse caminho');
sock.close();

// ---- Endereço do aparelho: a central descobre sozinha
const watch = (await ctl('state')).watch;
check(watch.filter?.allowed?.[0]?.type === 'ContactStatusChange' && watch.sources.includes('endpoint:PJSIP'), 'a central ouve só o registro dos aparelhos');
const deskOf = async (u) => (await http('GET', '/api/voice/numbers', null, A)).data.extensions.find((e) => e.userId === u.user.id).desk;
const contact = (u, ip, status) => ctl('contact', { endpoint: mesa(u), ip, status });
const at = (u, ip) => until(async () => { const d = await deskOf(u); return d?.ip === ip ? d : null; }, `endereço ${ip}`);
const moved = async () => (await http('GET', '/api/voice/devices/moved', null, A)).data;
await contact(ana, '192.168.0.50');
let dk = await at(ana, '192.168.0.50');
check(dk && !dk.moved && dk.usualIp === '192.168.0.50' && !!dk.seenAt, 'primeiro registro: o endereço aparece sem ninguém digitar');
check((await moved()).length === 0, 'e não gera aviso');
await contact(ana, '192.168.0.77', 'Unreachable');
await sleep(200);
check((await deskOf(ana)).ip === '192.168.0.50', 'aparelho que sumiu não conta como endereço novo');
await contact(ana, '192.168.0.77');
dk = await at(ana, '192.168.0.77');
check(dk?.moved && dk.usualIp === '192.168.0.50', 'apareceu de outro endereço: o administrador é avisado');
const mv = await moved();
check(mv.length === 1 && mv[0].from === '192.168.0.50' && mv[0].to === '192.168.0.77', 'o aviso diz de onde para onde');
check((await http('GET', '/api/voice/devices/moved', null, sup.accessToken)).status === 403, 'só o administrador vê o aviso');
check((await db.query(`SELECT meta FROM audit_logs WHERE action = 'voice.device.moved' AND "entityId" = $1`, [ana.user.id])).rows[0]?.meta?.to === '192.168.0.77', 'e fica na auditoria');
await contact(ana, '192.168.0.50');
await at(ana, '192.168.0.50');
check((await moved()).length === 0, 'voltou ao lugar de sempre: o aviso some sozinho');
// Pela ligação, para quem já estava registrado quando a central reiniciou.
await ctl('config', { addrs: { [mesa(ana)]: '192.168.0.88' } });
const viaCall = await desk(ana, '51999991234');
check((await at(ana, '192.168.0.88'))?.moved === true, 'o endereço também é visto quando o aparelho faz uma ligação');
await sleep(300);
await ctl('hangup', { chan: viaCall.chan });
await ctl('config', { addrs: {} });

const act = (u, action, ip, who = admin) => http('PUT', `/api/voice/devices/${u.user.id}`, { action, ...(ip ? { ip } : {}) }, who.accessToken);
check((await act(ana, 'accept', '192.168.0.50')).status === 409, 'mudou enquanto o administrador olhava: pede para conferir de novo');
check((await act(ana, 'lock', '192.168.0.88', ana)).status === 403, 'o atendente não trava nem destrava');
const painel = io(`${API}/agents`, { auth: { token: A }, transports: ['websocket'] });
let avisos = 0;
painel.on('desk_phones', () => avisos++);
await new Promise((ok) => painel.once('connect', ok));
await sleep(300);
check((await act(ana, 'accept', '192.168.0.88')).status === 200 && (await moved()).length === 0, '"Está certo": o endereço novo vira o habitual');
check(!!(await until(() => avisos > 0, 'telas avisadas')), 'e o aviso some das telas abertas sem recarregar');
painel.close();
if (CONF) check(readFileSync(join(CONF, '..', 'allow', 'operadoras.txt'), 'utf8').split('\n').includes('192.168.0.0/24'), 'aparelho que insiste com senha antiga não é bloqueado pelo firewall');
if (CONF) check(!/permit=|deny=/.test(block(mesa(ana))), 'sem trava, o ramal aceita qualquer endereço da rede liberada');
check((await act(ana, 'lock', '192.168.0.88')).status === 200 && (await deskOf(ana)).locked, 'travar neste aparelho');
if (CONF) check(!!(await until(() => /deny=0\.0\.0\.0\/0\.0\.0\.0\ndeny=::\/0\npermit=192\.168\.0\.88\n/.test(block(mesa(ana))), 'trava na configuração')), 'a trava vai para a central');
await http('POST', '/api/voice/device', undefined, ana.accessToken);
check((await deskOf(ana)).locked && (await http('GET', '/api/voice/device', null, ana.accessToken)).data.lockedTo === '192.168.0.88', 'gerar outra senha não tira a trava, e o atendente vê o motivo');
check((await act(ana, 'unlock')).status === 200 && !(await deskOf(ana)).locked, 'destravar');
if (CONF) check(!!(await until(() => !/permit=/.test(block(mesa(ana))), 'trava retirada')), 'a trava sai da central');
await http('POST', '/api/voice/device', undefined, ana.accessToken);
check((await deskOf(ana)).ip === null, 'acesso novo, sem trava: o endereço é aprendido de novo');
check((await act(bruno, 'lock', '192.168.0.1')).status === 400, 'não dá para travar um aparelho que nunca registrou');

// Outra empresa não alcança os ramais daqui.
const other = await http('POST', '/api/auth/signup', { companyName: `Outra ${stamp}`, name: 'Outra', email: `outra-${stamp}@teste.invalid`, password: process.env.SEED_PASSWORD });
if (other.data?.accessToken) {
  const o = { accessToken: other.data.accessToken };
  check((await act(ana, 'unlock', undefined, o)).status === 404 && (await http('PUT', '/api/voice/numbers', { userIds: [ana.user.id], channelId: null }, o.accessToken)).status === 404, 'outra empresa não mexe nos ramais daqui');
}

// Deixa tudo como estava para os testes seguintes.
await http('DELETE', '/api/voice/device', undefined, ana.accessToken);
await assign([ana, bruno], null, null);
for (const id of [L1, L2, L3]) await http('PATCH', `/api/channels/${id}`, { active: false }, A);
for (const u of [ana, bruno, sup]) await state(u, 'paused');
await ctl('config', { customer: {} });
await db.end();
if (fails) { console.error(`\n${fails} verificação(ões) falharam`); process.exit(1); }
console.log('\nTodos os testes do número de saída passaram');
process.exit(0);
