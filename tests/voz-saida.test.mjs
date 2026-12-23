// Travas da ligação de saída: telefone digitado por atendente não vira "contato", linha de outro setor, países,
// duração máxima e minutos por dia. Precisa do mesmo ambiente dos outros testes de voz (mock-ari.mjs).
import { createRequire } from 'node:module';
import { startMock } from './mock-servers.mjs';
const require = createRequire(new URL('../apps/api/package.json', import.meta.url));
const { Client } = require('pg');
const Redis = require('ioredis');
const db = new Client({ connectionString: process.env.DATABASE_URL });
await db.connect();
const redis = new (Redis.default ?? Redis)(process.env.REDIS_URL ?? 'redis://localhost:6379');
const mock = await startMock(4010);

const API = process.env.API_URL ?? 'http://localhost:3001';
const ARI = process.env.MOCK_ARI_URL ?? 'http://localhost:4020';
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
const login = async (email) => (await http('POST', '/api/auth/login', { email, password: process.env.SEED_PASSWORD })).data;
const admin = await login('admin@teste.invalid');
const ana = await login('ana@teste.invalid');
const sup = await login('supervisor@teste.invalid');
const A = admin.accessToken;
const depts = (await http('GET', '/api/departments', null, A)).data;
const D = Object.fromEntries(depts.map((d) => [d.name.split(' ')[0], d.id]));
const stamp = Date.now().toString(36);
const ep = (id) => `a_${id.replace(/-/g, '')}`;

const voice = (outbound) => ({ ivr: [], ringSeconds: 5, wrapUpSeconds: 0, maxWaitSeconds: 600, record: false, outbound: { enabled: true, ...outbound } });
const ch = await http('POST', '/api/channels', { type: 'voice', name: `Saída ${stamp}`, settings: { trunk: { host: 'sip.saida-teste.com.br', username: 'saida' }, defaultDepartmentId: D.Suporte, voice: voice({}) } }, A);
check(ch.status === 201, 'linha de teste com ligação de saída');
const CH = ch.data.id;
const TRUNK = `t_${CH.replace(/-/g, '')}`;
const patch = (outbound) => http('PATCH', `/api/channels/${CH}`, { settings: { voice: voice(outbound) } }, A);

check((await patch({ international: true })).status === 400, 'internacional sem listar os países é recusado');
check((await patch({ international: true, countryCodes: ['1'] })).status === 200, 'internacional com países liberados');

for (const u of [ana, sup]) await ctl('agent', { endpoint: ep(u.user.id), registered: true, mode: 'answer', delayMs: 30 });
await ctl('config', { customer: { mode: 'answer', delayMs: 60 } });
const state = (u, status) => http('PUT', '/api/voice/me/state', { status }, u.accessToken);
await state(ana, 'paused');
await state(sup, 'paused');

// Um cliente liga: o número dele veio pela operadora.
const from = '5511966665555';
const { chan } = await ctl('call', { trunk: TRUNK, from, exten: '1130000000', name: '' });
const inbound = await until(async () => (await db.query(`SELECT id, "conversationId", "contactId" FROM voice_calls WHERE "channelId" = $1 AND direction = 'in'`, [CH])).rows[0], 'ligação registrada');
await sleep(200);
await ctl('hangup', { chan });
await sleep(400);
let conv = inbound.conversationId;
await state(ana, 'available');

const call = (who, body) => http('POST', '/api/voice/calls/outbound', { channelId: CH, ...body }, who.accessToken);
const row = async (id) => (await db.query(`SELECT status, "toNumber", "answeredAt", "endedAt" FROM voice_calls WHERE id = $1`, [id])).rows[0];
const answered = (id) => until(async () => (await row(id))?.status === 'answered', 'cliente atendeu');
async function hangAll(id) {
  const st = await ctl('state');
  const dial = st.dials.find((d) => d.callId === id);
  if (dial) await ctl('hangup', { chan: dial.id });
  await until(async () => !!(await row(id))?.endedAt, 'ligação encerrada');
  await sleep(200);
}

const ok1 = await call(ana, { conversationId: conv });
check(ok1.status === 201 && ok1.data.number === '+5511966665555', 'atendente liga para o número que veio pela operadora');
await answered(ok1.data.callId);
await hangAll(ok1.data.callId);

// Atendente troca o telefone do contato: isso não transforma um número qualquer em "número do contato".
// Daqui em diante, pelo atendimento da própria Ana (a ligação que ela fez, com o mesmo contato).
conv = (await db.query(`SELECT "conversationId" FROM voice_calls WHERE id = $1`, [ok1.data.callId])).rows[0].conversationId;
check((await http('PATCH', `/api/conversations/${conv}/contact`, { phone: '11 98888-7777' }, ana.accessToken)).status === 200, 'atendente edita o telefone do contato');
const typed = await call(ana, { conversationId: conv, number: '11 98888-7777' });
check(typed.status === 403, 'número digitado no contato pelo atendente conta como discagem livre');
const back = await call(ana, { conversationId: conv });
check(back.status === 403 && /digitado/.test(back.data.message ?? ''), 'sem informar o número, também não sai para o telefone digitado');
const still = await call(ana, { conversationId: conv, number: from });
check(still.status === 201, 'o número que de fato ligou continua liberado');
await answered(still.data.callId);
await hangAll(still.data.callId);
const log = (await db.query(`SELECT meta FROM audit_logs WHERE action = 'contact.update' AND "entityId" = $1`, [inbound.contactId])).rows[0];
check(log?.meta?.phoneTo === '11 98888-7777', 'a troca do telefone fica na auditoria');

check((await http('PATCH', `/api/conversations/${conv}/contact`, { phone: '11 97777-6666' }, sup.accessToken)).status === 200, 'supervisor confirma outro telefone');
const bySup = await call(ana, { conversationId: conv });
check(bySup.status === 201 && bySup.data.number === '+5511977776666', 'telefone confirmado pelo supervisor vale como o do contato');
await answered(bySup.data.callId);

// Duração máxima: a ligação esquecida aberta cai sozinha.
await patch({ maxMinutesPerCall: 1 });
await sleep(1200);
check((await row(bySup.data.callId)).status === 'answered', 'dentro do tempo, a ligação continua');
await redis.hset(`v:call:${bySup.data.callId}`, 'answered', String(Date.now() - 90_000));
check(!!(await until(async () => (await row(bySup.data.callId))?.endedAt, 'queda por tempo máximo')), 'passou do tempo máximo: a central encerra');

// Minutos em 24 horas.
await patch({ maxMinutesPerDay: 2 });
await db.query(`UPDATE voice_calls SET "talkSeconds" = 200 WHERE id = $1`, [bySup.data.callId]);
await sleep(200);
const over = await call(ana, { conversationId: conv });
check(over.status === 429 && /minutos/.test(over.data.message ?? ''), 'acabaram os minutos do dia: não liga mais');
await patch({ maxMinutesPerDay: 0 });
const free = await call(ana, { conversationId: conv });
check(free.status === 201, '0 = sem limite de minutos');
await answered(free.data.callId);
await hangAll(free.data.callId);

// Linha de outro setor: a Ana é do Suporte e do Comercial, não do Financeiro.
const fin = await http('POST', '/api/channels', { type: 'voice', name: `Financeiro ${stamp}`, settings: { trunk: { host: 'sip.saida-teste.com.br', username: 'fin' }, defaultDepartmentId: D.Financeiro, voice: voice({}) } }, A);
const other = await call(ana, { channelId: fin.data.id, conversationId: conv });
check(other.status === 403 && /outro setor/.test(other.data.message ?? ''), 'atendente não sai pela linha de outro setor');
const bySupFin = await call(sup, { channelId: fin.data.id, conversationId: conv });
check(bySupFin.status !== 403, 'supervisor pode usar qualquer linha');
if (bySupFin.status === 201) { await answered(bySupFin.data.callId); await hangAll(bySupFin.data.callId); }

// Linha reserva: a operadora da linha falha e a ligação sai por outra.
const spare = await http('POST', '/api/channels', { type: 'voice', name: `Reserva ${stamp}`, settings: { trunk: { host: 'sip.reserva-teste.com.br', username: 'reserva' }, defaultDepartmentId: D.Suporte, voice: { ...voice({}), outbound: { enabled: false } } } }, A);
const SPARE_TRUNK = `t_${spare.data.id.replace(/-/g, '')}`;
check((await patch({ maxMinutesPerDay: 0, backupChannelId: spare.data.id })).status === 200, 'linha reserva escolhida');
const operators = (byTrunk, all = 'answer') => ctl('config', { customer: { mode: all, delayMs: 60, trunks: byTrunk } });
const dialled = async (id) => (await ctl('state')).dials.filter((d) => d.callId === id).map((d) => d.trunk);
const notes = async (id) => (await db.query(`SELECT count(*)::int AS n FROM messages WHERE meta->>'event' = 'backup' AND meta->>'callId' = $1`, [id])).rows[0].n;
const ended = async (id) => { await until(async () => (await row(id))?.endedAt, 'ligação encerrada'); return (await db.query('SELECT status, "hangupCause" FROM voice_calls WHERE id = $1', [id])).rows[0]; };
for (const [mode, what] of [['congestion', 'operadora congestionada'], ['fail', 'tronco fora do ar']]) {
  await operators({ [TRUNK]: { mode, delayMs: 60 } });
  const r = await call(ana, { conversationId: conv });
  await answered(r.data.callId);
  check((await row(r.data.callId)).status === 'answered' && (await dialled(r.data.callId)).join() === [TRUNK, SPARE_TRUNK].join(), `${what}: sai pela linha reserva e o cliente atende`);
  check((await notes(r.data.callId)) === 1, `${what}: o atendimento registra que usou a reserva`);
  await hangAll(r.data.callId);
}
await operators({ [TRUNK]: { mode: 'busy', delayMs: 60 } });
const busy = await call(ana, { conversationId: conv });
check((await ended(busy.data.callId)).hangupCause === 'ocupado' && (await dialled(busy.data.callId)).length === 1, 'número ocupado não é defeito da operadora: não usa a reserva');
await operators({}, 'congestion');
const both = await call(ana, { conversationId: conv });
check((await ended(both.data.callId)).hangupCause === 'operadora indisponível' && (await dialled(both.data.callId)).length === 2, 'as duas falham: tenta cada uma uma vez e encerra');
await patch({ maxMinutesPerDay: 0, backupChannelId: null });
const none = await call(ana, { conversationId: conv });
check((await ended(none.data.callId)).hangupCause === 'operadora indisponível' && (await dialled(none.data.callId)).length === 1, 'sem linha reserva, encerra como antes');
await ctl('config', { customer: { mode: 'answer', delayMs: 60 } });

// Número digitado pela metade: a linha completa o DDD local e o código da operadora de longa distância.
const { parseNumber, dialString, numberVariants, outboundRules } = await import('../apps/api/dist/voice/outbound.js');
const linha = outboundRules({ localDdd: '51', csp: '15', countryCodes: ['1', '351'] });
const lê = (n, r = linha) => { try { return parseNumber(n, r).e164; } catch (e) { return e.message; } };
for (const [digitado, esperado, o_que] of [
  ['99999-8888', '+5551999998888', 'celular sem DDD ganha o DDD local'],
  ['3333 4444', '+555133334444', 'fixo sem DDD também'],
  ['+55 99999-8888', '+5551999998888', '+55 sem DDD também'],
  ['0 99999-8888', '+5551999998888', '0 para pegar a linha, antes do celular local'],
  ['0 3333 4444', '+555133334444', 'e antes do fixo local'],
  ['0800 123 4567', '+558001234567', '0800 continua sendo 0800'],
  ['(11) 98888-7777', '+5511988887777', 'quem digita o DDD continua mandando'],
  ['00 55 11 98888-7777', '+5511988887777', '00 55 é o Brasil'],
  ['00 351 912 345 678', '+351912345678', '00 vale como +'],
  ['0015 351 912 345 678', '+351912345678', 'operadora digitada no meio é entendida'],
  ['00 1 512 555 0100', '+15125550100', 'EUA com código de área 512 não é confundido com a operadora 15'],
  ['00 15 1 212 555 0100', '+12125550100', 'operadora 15 + EUA'],
  ['\u202a+55 51 99999\u20118888\u202c', '+5551999998888', 'número colado do WhatsApp, com marcas invisíveis'],
]) check(lê(digitado) === esperado, `${o_que} (${lê(digitado)})`);
check(/inclua o DDD/.test(lê('99999-8888', outboundRules({}))), 'sem DDD local na linha, continua pedindo o DDD');
check(/EUA/.test(lê('+1 212 555 01000')), 'número dos EUA com dígito a mais é recusado (não liga para outro)');
const sai = (n, extra) => { const r = outboundRules({ localDdd: '51', csp: '15', countryCodes: ['351'], ...extra }); return dialString(parseNumber(n, r), r); };
for (const [digitado, extra, esperado, o_que] of [
  ['99999-8888', {}, '51999998888', 'ligação local vai sem código de operadora'],
  ['11 98888-7777', {}, '01511988887777', 'outro DDD: 0 + operadora + DDD + número'],
  ['+351 912 345 678', {}, '0015351912345678', 'internacional: 00 + operadora + DDI + número'],
  ['99999-8888', { dialFormat: 'zero_ddd' }, '051999998888', 'linha que pede 0 + DDD continua assim na local'],
  ['0800 123 4567', {}, '08001234567', '0800 não leva operadora'],
  ['11 98888-7777', { dialFormat: 'e164' }, '+5511988887777', 'formato +55 não leva operadora'],
  ['51 99999-8888', { dialFormat: 'csp', localDdd: '' }, '01551999998888', 'linha antiga no formato com operadora, sem DDD local: como antes'],
  ['11 98888-7777', { csp: '' }, '11988887777', 'sem operadora configurada, nada muda'],
]) check(sai(digitado, extra) === esperado, `${o_que} (${sai(digitado, extra)})`);
check(numberVariants(parseNumber('5133334444'), '51').includes('33334444') && !numberVariants(parseNumber('1133334444'), '51').includes('33334444'), 'contato salvo sem DDD só é o mesmo número no DDD local');

check((await patch({ localDdd: '20' })).status === 400, 'DDD local que não existe é recusado');
check((await patch({ localDdd: '51', csp: '15' })).status === 200, 'linha com DDD local e operadora de longa distância');
const sent = async (id) => (await ctl('state')).dials.find((d) => d.callId === id)?.number;
for (const [digitado, numero, discado, o_que] of [
  ['99999-8888', '+5551999998888', '51999998888', 'atendente digita só o número: sai para o DDD local'],
  ['11 98888-7777', '+5511988887777', '01511988887777', 'outro DDD: a operadora entra sozinha'],
]) {
  const r = await call(sup, { number: digitado });
  await answered(r.data.callId);
  check(r.status === 201 && r.data.number === numero && (await sent(r.data.callId)) === discado, `${o_que} (${r.data.number} → ${await sent(r.data.callId)})`);
  await hangAll(r.data.callId);
}
// Operadora que identifica ligação local sem o DDD.
const curta = await ctl('call', { trunk: TRUNK, from: '33334444', exten: '1130000000', name: '' });
const dela = await until(async () => (await db.query(`SELECT "conversationId", "contactId" FROM voice_calls WHERE "fromNumber" = '33334444'`)).rows[0], 'ligação sem DDD registrada');
await sleep(200);
await ctl('hangup', { chan: curta.chan });
await sleep(400);
check((await db.query('SELECT phone FROM contacts WHERE id = $1', [dela.contactId])).rows[0].phone === '5133334444', 'quem liga sem o DDD fica com o telefone completo no contato');
const retorno = await call(sup, { conversationId: dela.conversationId });
check(retorno.status === 201 && retorno.data.number === '+555133334444', `e dá para retornar da conversa (${retorno.data.number ?? retorno.data.message})`);
if (retorno.status === 201) { await answered(retorno.data.callId); await hangAll(retorno.data.callId); }

// Gravação que sobrou no Asterisk (falhou ao salvar): a central recolhe, guarda cifrada e apaga de lá, uma vez só.
const leftover = `omni_${ok1.data.callId.replace(/-/g, '')}_9`;
const audios = async () => (await db.query(`SELECT count(*)::int AS n FROM messages WHERE "conversationId" = (SELECT "conversationId" FROM voice_calls WHERE id = $1) AND meta->>'recordingName' = $2`, [ok1.data.callId, leftover])).rows[0].n;
await ctl('stored', { name: leftover });
check(!!(await until(async () => !(await ctl('state')).stored.includes(leftover), 'gravação esquecida recolhida', 15_000, 500)), 'gravação esquecida no Asterisk é recolhida e apagada de lá');
check((await audios()) === 1, 'e fica guardada na conversa');
await ctl('stored', { name: leftover });
await until(async () => !(await ctl('state')).stored.includes(leftover), 'cópia repetida apagada', 15_000, 500);
check((await audios()) === 1, 'a mesma gravação não é guardada duas vezes');

// Deixa tudo como estava para os testes seguintes.
for (const id of [CH, fin.data.id, spare.data.id]) await http('PATCH', `/api/channels/${id}`, { active: false }, A);
await state(ana, 'paused');
await ctl('config', { customer: {} });
mock.close?.(); redis.disconnect(); await db.end();
if (fails) { console.error(`\n${fails} verificação(ões) falharam`); process.exit(1); }
console.log('\nTodos os testes das travas de saída passaram');
process.exit(0);
