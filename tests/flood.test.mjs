// Flood de atendimentos: cliente que dispara mensagens demais é contido; canal que recebe conversas novas demais entra em contenção
// (só cliente cadastrado ou com atendimento em andamento passa; os outros recebem um aviso uma vez); o supervisor é avisado e pode liberar.
// A API precisa rodar com: TELEGRAM_API_URL=http://localhost:4010. Roda depois do seed.
import { createRequire } from 'node:module';
import { io } from 'socket.io-client';
import { startMock, TG_TOKEN, tgCalls } from './mock-servers.mjs';

const require = createRequire(new URL('../apps/api/package.json', import.meta.url));
const { Client } = require('pg');
const API = process.env.API_URL ?? 'http://localhost:3001';
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
let fails = 0;
const check = (c, l, extra) => { console.log(`${c ? 'OK  ' : 'FALHA'} ${l}`); if (!c) { fails++; if (extra) console.log('     ' + String(extra).slice(0, 300)); } };
async function http(method, path, body, token, headers = {}) {
  const h = { ...headers };
  if (body !== undefined) h['Content-Type'] = 'application/json';
  if (token) h.Authorization = `Bearer ${token}`;
  for (let i = 0; ; i++) {
    const r = await fetch(API + path, { method, headers: h, body: body !== undefined ? JSON.stringify(body) : undefined });
    if (r.status === 429 && i < 4) { await sleep((Number(r.headers.get('retry-after')) || 15) * 1000 + 250); continue; }
    const t = await r.text(); let data; try { data = JSON.parse(t); } catch { data = t; }
    return { status: r.status, data };
  }
}
async function until(fn, ms = 8000) { const end = Date.now() + ms; for (;;) { const v = await fn(); if (v || Date.now() > end) return v; await sleep(120); } }
const login = async (email) => (await http('POST', '/api/auth/login', { email, password: process.env.SEED_PASSWORD })).data.accessToken;

await startMock(4010);
const db = new Client({ connectionString: process.env.DATABASE_URL });
await db.connect();
const admin = await login('admin@teste.invalid');
const sup = await login('supervisor@teste.invalid');
const ana = await login('ana@teste.invalid');
const comercial = (await http('GET', '/api/departments', undefined, admin)).data.find((d) => d.name === 'Comercial');
const tg = await http('POST', '/api/channels', { type: 'telegram', name: 'Telegram Flood', settings: { departmentMenu: false, defaultDepartmentId: comercial.id }, secrets: { botToken: TG_TOKEN } }, admin);
const SECRET = tgCalls.find((c) => c.method === 'setWebhook').fields.secret_token;
let seq = 1000;
const send = (chat, text) => http('POST', `/api/webhooks/telegram/${tg.data.publicKey}`, {
  update_id: ++seq, message: { message_id: seq, chat: { id: chat, type: 'private', first_name: `Cli${chat}` }, from: { id: chat, first_name: `Cli${chat}` }, date: 1, text },
}, null, { 'X-Telegram-Bot-Api-Secret-Token': SECRET });
const convsOf = async (chat) => (await db.query(`SELECT c.id FROM conversations c JOIN contacts ct ON ct.id = c."contactId" WHERE ct."externalId" = $1 AND c."channelId" = $2`, [String(chat), tg.data.id])).rows;
const storedBy = async (chat) => (await db.query(`SELECT count(*)::int n FROM messages m JOIN conversations c ON c.id = m."conversationId" JOIN contacts ct ON ct.id = c."contactId" WHERE ct."externalId" = $1 AND m."senderType" = 'contact'`, [String(chat)])).rows[0].n;
const notices = (chat, text) => tgCalls.filter((c) => c.method === 'sendMessage' && String(c.fields.chat_id) === String(chat) && c.fields.text === text);
const put = (patch, tk = admin) => http('PUT', '/api/settings/flood', { enabled: true, perContactPerMin: 30, newPerMin: 60, containMin: 10, notice: '', ...patch }, tk);

// Alertas em tempo real para o supervisor
const alerts = [];
const sock = io(API + '/agents', { auth: { token: sup }, transports: ['websocket'] });
sock.on('flood_alert', (a) => alerts.push(a));
await new Promise((r) => sock.on('connect', r));

// ---- Configuração e permissões
const def = (await http('GET', '/api/settings/flood', undefined, sup)).data;
check(def.enabled === true && def.perContactPerMin === 30 && def.newPerMin === 60 && def.containments.length === 0, 'padrões: ligado, 30 mensagens por minuto por cliente, contenção com 60 atendimentos novos por minuto');
check((await http('GET', '/api/settings/flood', undefined, ana)).status === 403 && (await put({}, ana)).status === 403, 'atendente não vê nem altera');
check((await put({ perContactPerMin: -1 })).status === 400 && (await put({ containMin: 0 })).status === 400, 'valores inválidos recusados');

// ---- Um cliente inundando
await put({ perContactPerMin: 5, newPerMin: 0 });
await Promise.all(Array.from({ length: 12 }, (_, i) => send(9001, `mensagem ${i}`)));
await sleep(1200);
check((await storedBy(9001)) === 5, 'cliente que passa de 5 mensagens por minuto: o excesso é descartado', await storedBy(9001));
check((await convsOf(9001)).length === 1, 'e continua com um único atendimento (não vira dezenas)');
check((await send(9002, 'oi')).status === 200 && !!(await until(async () => (await storedBy(9002)) === 1)), 'outro cliente não é afetado');

// ---- Silenciar quem insiste (200+ descartes em 10 minutos)
await put({ perContactPerMin: 2, newPerMin: 0 });
for (let i = 0; i < 6; i++) await Promise.all(Array.from({ length: 50 }, (_, j) => send(9200, `spam ${i}-${j}`)));
await sleep(1500);
check((await storedBy(9200)) <= 2, 'insistente: só o limite entra', await storedBy(9200));
check(!!(await until(async () => (await db.query(`SELECT 1 FROM audit_logs WHERE action = 'flood.mute'`)).rows.length)), 'insistente: silenciado e registrado na auditoria');
check(!!(await until(() => alerts.find((a) => a.kind === 'muted'))), 'o supervisor recebe o alerta em tempo real');
const before9200 = await storedBy(9200);
await send(9200, 'ainda aqui'); await sleep(500);
check((await storedBy(9200)) === before9200, 'silenciado: nada passa até acabar o período');

// ---- Canal inundado de conversas novas → contenção
await put({ perContactPerMin: 30, newPerMin: 4, containMin: 10 });
for (let i = 0; i < 7; i++) await send(9300 + i, 'preciso de ajuda');
check(!!(await until(async () => (await http('GET', '/api/settings/flood', undefined, sup)).data.containments.length === 1)), 'passou de 4 atendimentos novos por minuto: o canal entra em contenção');
const st = (await http('GET', '/api/settings/flood', undefined, sup)).data;
check(st.containments[0].channel === 'Telegram Flood' && st.containments[0].ttl > 500, 'o painel mostra qual canal e por quanto tempo');
check(!!(await until(() => alerts.find((a) => a.kind === 'containment' && a.channel === 'Telegram Flood'))), 'o supervisor é avisado da contenção em tempo real');
check((await db.query(`SELECT 1 FROM audit_logs WHERE action = 'flood.contain'`)).rows.length === 1, 'contenção registrada na auditoria');

// ---- Durante a contenção
const NOTICE = 'Estamos com um volume muito alto de atendimentos agora e não conseguimos abrir o seu neste momento. Tente novamente em alguns minutos, por favor.';
await send(9400, 'oi, alguém?'); await sleep(900);
check((await convsOf(9400)).length === 0 && (await storedBy(9400)) === 0, 'desconhecido durante a contenção: não abre atendimento');
check(notices(9400, NOTICE).length === 1, 'e recebe o aviso no canal');
await send(9400, 'alô?'); await sleep(600);
check(notices(9400, NOTICE).length === 1 && (await convsOf(9400)).length === 0, 'o aviso vai uma vez só por cliente');
await send(9300, 'mais uma coisa'); // já tinha atendimento em andamento
check(!!(await until(async () => (await storedBy(9300)) === 2)), 'quem já tinha atendimento em andamento continua falando normalmente');
const cust = await http('POST', '/api/customers', { name: 'Cliente Cadastrado' }, admin);
await send(9500, 'sou cliente'); await sleep(700);
await db.query(`UPDATE contacts SET "customerId" = $1 WHERE "externalId" = '9500'`, [cust.data.id]);
await send(9500, 'sou cliente de verdade');
check(!!(await until(async () => (await convsOf(9500)).length === 1)), 'cliente cadastrado passa pela contenção e abre atendimento');

// ---- Liberar e voltar ao normal
check((await http('POST', '/api/settings/flood/release', { channelId: tg.data.id }, ana)).status === 403, 'atendente não libera');
const rel = await http('POST', '/api/settings/flood/release', { channelId: tg.data.id }, sup);
check(rel.status === 200 && rel.data.containments.length === 0, 'supervisor libera o canal');
check(!!(await until(() => alerts.find((a) => a.kind === 'released'))), 'a liberação também vai em tempo real');
await put({ newPerMin: 100 });
await send(9600, 'agora sim');
check(!!(await until(async () => (await convsOf(9600)).length === 1)), 'depois de liberar, desconhecidos abrem atendimento de novo');
check((await db.query(`SELECT 1 FROM audit_logs WHERE action = 'flood.release'`)).rows.length === 1, 'liberação registrada na auditoria');

// ---- Desligado
await put({ enabled: false, perContactPerMin: 1, newPerMin: 1 });
await Promise.all(Array.from({ length: 6 }, (_, i) => send(9700, `livre ${i}`)));
check(!!(await until(async () => (await storedBy(9700)) === 6)), 'com a proteção desligada, nada é limitado');

// Limite de anexos baixados: acima de 20 por minuto por cliente, o arquivo nem é baixado (a mensagem é registrada sem ele).
await put({ enabled: true, perContactPerMin: 0, newPerMin: 0 });
const photo = (chat, i) => http('POST', `/api/webhooks/telegram/${tg.data.publicKey}`, {
  update_id: ++seq, message: { message_id: seq, chat: { id: chat, type: 'private', first_name: `Cli${chat}` }, from: { id: chat, first_name: `Cli${chat}` }, date: 1, photo: [{ file_id: `dl-${chat}-${i}`, file_unique_id: `u${i}`, width: 1, height: 1 }] },
}, null, { 'X-Telegram-Bot-Api-Secret-Token': SECRET });
const before = tgCalls.filter((c) => c.method === 'getFile').length;
for (let i = 0; i < 28; i++) await photo(9800, i);
await until(async () => (await storedBy(9800)) >= 28);
const baixados = tgCalls.filter((c) => c.method === 'getFile').length - before;
check(baixados > 0 && baixados <= 20, `anexos baixados por minuto ficam limitados a 20 (baixou ${baixados} de 28)`);
check((await storedBy(9800)) >= 28, 'as mensagens acima do limite continuam registradas, só sem o arquivo');

sock.close();
await db.end();
console.log(fails ? `\n${fails} falha(s)` : '\nTodos os testes de flood passaram.');
process.exit(fails ? 1 : 0);
