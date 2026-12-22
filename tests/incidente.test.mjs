// Modo incidente: com uma falha em massa aberta, quem escreve recebe o aviso com a previsão de normalização, sem abrir atendimento;
// pode pedir para ser avisado (1) ou falar com um atendente mesmo assim (2). Ao encerrar, só quem pediu é avisado.
// Também abre e encerra sozinho pelo tamanho da fila. A API precisa rodar com: TELEGRAM_API_URL=http://localhost:4010 INCIDENT_TICK_MS=300.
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
const tg = await http('POST', '/api/channels', { type: 'telegram', name: 'Telegram Incidente', settings: { departmentMenu: false, defaultDepartmentId: comercial.id }, secrets: { botToken: TG_TOKEN } }, admin);
const SECRET = tgCalls.find((c) => c.method === 'setWebhook').fields.secret_token;
let seq = 5000;
const send = (chat, text) => http('POST', `/api/webhooks/telegram/${tg.data.publicKey}`, {
  update_id: ++seq, message: { message_id: seq, chat: { id: chat, type: 'private', first_name: `Cli${chat}` }, from: { id: chat, first_name: `Cli${chat}` }, date: 1, text },
}, null, { 'X-Telegram-Bot-Api-Secret-Token': SECRET });
const convsOf = async (chat) => (await db.query(`SELECT c.id FROM conversations c JOIN contacts ct ON ct.id = c."contactId" WHERE ct."externalId" = $1 AND c."channelId" = $2`, [String(chat), tg.data.id])).rows;
const texts = (chat) => tgCalls.filter((c) => c.method === 'sendMessage' && String(c.fields.chat_id) === String(chat)).map((c) => c.fields.text);
const incs = () => http('GET', '/api/incidents', undefined, sup);

const events = [];
const sock = io(API + '/agents', { auth: { token: ana }, transports: ['websocket'] });
sock.on('incident', (e) => events.push(e));
await new Promise((r) => sock.on('connect', r));

// ---- Permissões
check((await incs()).data.active === null, 'sem incidente: nada ativo');
check((await http('POST', '/api/incidents', { title: 'Falha' }, ana)).status === 403, 'atendente não abre incidente');
check((await http('PUT', '/api/incidents/config', { autoQueueAbove: 0, recoverBelow: 0, cooldownMin: 10, defaultMessage: '', resolutionMessage: '' }, sup)).status === 403, 'só o administrador altera a configuração');
check((await http('POST', '/api/incidents', { title: '' }, sup)).status === 400, 'título obrigatório');

// ---- Antes do incidente o atendimento é normal
await send(7001, 'oi');
check(!!(await until(async () => (await convsOf(7001)).length === 1)), 'sem incidente, o cliente abre atendimento normalmente');

// ---- Abrindo o incidente
const eta = new Date(Date.now() + 3 * 3600_000).toISOString();
const open = await http('POST', '/api/incidents', { title: 'Rompimento de fibra', message: 'Rompimento de fibra na região central.', expectedAt: eta }, sup);
check(open.status === 200 && open.data.active?.title === 'Rompimento de fibra', 'supervisor abre o incidente');
check(!!(await until(() => events.find((e) => e.active === true && e.title === 'Rompimento de fibra'))), 'todos os atendentes recebem o aviso em tempo real');
await sleep(3300); // cache de 3 s do estado ativo

await send(7002, 'estou sem internet');
check(!!(await until(() => texts(7002).length >= 1)), 'cliente novo recebe o aviso');
const notice = texts(7002)[0];
check(notice.includes('Rompimento de fibra na região central.') && notice.includes('Previsão de normalização:') && notice.includes('*1*') && notice.includes('*2*'), 'o aviso traz a mensagem, a previsão e as opções', notice);
check((await convsOf(7002)).length === 0, 'e nenhum atendimento é aberto (não entra na fila)');
await send(7002, 'alguém?'); await sleep(700);
check(texts(7002).length === 1 && (await convsOf(7002)).length === 0, 'o aviso não se repete a cada mensagem');
await send(7001, 'continuo aqui');
check(!!(await until(async () => (await db.query(`SELECT count(*)::int n FROM messages m JOIN conversations c ON c.id = m."conversationId" JOIN contacts ct ON ct.id = c."contactId" WHERE ct."externalId" = '7001' AND m."senderType" = 'contact'`)).rows[0].n === 2)), 'quem já tinha atendimento em andamento continua normalmente');

// ---- Pedir para ser avisado
await send(7002, '1');
check(!!(await until(() => texts(7002).some((t) => t.includes('Avisaremos você')))), 'responder 1 confirma o aviso futuro');
await send(7002, '1'); await sleep(500);
check((await db.query(`SELECT count(*)::int n FROM incident_subscribers`)).rows[0].n === 1, 'sem duplicar o pedido');
await send(7003, 'oi'); await until(() => texts(7003).length >= 1);

// ---- Falar com atendente mesmo assim
await send(7004, 'sem sinal'); await until(() => texts(7004).length >= 1);
await send(7004, '2');
check(!!(await until(async () => (await convsOf(7004)).length === 1)), 'responder 2 abre atendimento normal');

// ---- Atualizar a previsão
const eta2 = new Date(Date.now() + 6 * 3600_000).toISOString();
check((await http('PATCH', '/api/incidents', { expectedAt: eta2 }, ana)).status === 403, 'atendente não altera a previsão');
const upd = await http('PATCH', '/api/incidents', { expectedAt: eta2, message: 'Rompimento de fibra: equipe no local.' }, sup);
check(upd.status === 200 && new Date(upd.data.active.expectedAt).getTime() === new Date(eta2).getTime(), 'supervisor atualiza a previsão');
await sleep(3300);
await send(7005, 'oi'); await until(() => texts(7005).length >= 1);
check(texts(7005)[0].includes('equipe no local'), 'novos clientes já recebem o texto atualizado');

// ---- Encerrar
const tgBefore = tgCalls.length;
check((await http('POST', '/api/incidents/resolve', {}, ana)).status === 403, 'atendente não encerra');
const res = await http('POST', '/api/incidents/resolve', { message: 'Tudo resolvido, pode voltar a usar!' }, sup);
check(res.status === 200 && res.data.active === null && res.data.history[0].notified === 1, 'encerrar avisa quem pediu e registra o histórico', JSON.stringify(res.data.history?.[0]));
check(texts(7002).some((t) => t.includes('Tudo resolvido')), 'o cliente que pediu recebeu o aviso de normalização');
check(!texts(7003).some((t) => t.includes('Tudo resolvido')) && !texts(7005).some((t) => t.includes('Tudo resolvido')), 'quem não pediu não recebe');
check(tgCalls.slice(tgBefore).filter((c) => c.method === 'sendMessage').length === 1, 'só uma mensagem saiu no encerramento');
check(!!(await until(() => events.find((e) => e.active === false))), 'o fim chega em tempo real');
check((await http('POST', '/api/incidents/resolve', {}, sup)).status === 404, 'sem incidente ativo, encerrar dá 404');
await sleep(3300);
await send(7006, 'oi de novo');
check(!!(await until(async () => (await convsOf(7006)).length === 1)), 'depois de encerrado, o atendimento volta ao normal');
for (const a of ['incident.start', 'incident.update', 'incident.resolve']) check((await db.query(`SELECT 1 FROM audit_logs WHERE action = $1`, [a])).rows.length >= 1, `auditoria registra ${a}`);

// ---- Automático pelo tamanho da fila
const cfg = await http('PUT', '/api/incidents/config', { autoQueueAbove: 3, recoverBelow: 1, cooldownMin: 1, defaultMessage: 'Alta demanda: já vamos atender.', resolutionMessage: 'Normalizado.' }, admin);
check(cfg.status === 200 && cfg.data.config.autoQueueAbove === 3, 'administrador configura o gatilho pela fila');
await db.query(`UPDATE conversations SET status = 'queued' WHERE "channelId" = $1 AND status IN ('bot','open')`, [tg.data.id]);
for (const c of [7010, 7011, 7012]) { await send(c, 'preciso de ajuda'); await sleep(250); }
await db.query(`UPDATE conversations SET status = 'queued' WHERE "channelId" = $1 AND status IN ('bot','open')`, [tg.data.id]);
const auto = await until(async () => (await incs()).data.active);
check(!!auto && auto.source === 'queue' && auto.message.includes('Alta demanda'), 'fila grande abre o incidente sozinho', JSON.stringify(auto));
await db.query(`UPDATE conversations SET status = 'closed', "closedAt" = now() WHERE "channelId" = $1 AND status = 'queued'`, [tg.data.id]);
await until(async () => (await db.query(`SELECT "calmSince" FROM incidents WHERE status = 'active'`)).rows[0]?.calmSince);
await db.query(`UPDATE incidents SET "calmSince" = now() - interval '5 minutes' WHERE status = 'active'`);
check(!!(await until(async () => (await incs()).data.active === null)), 'fila normalizada: encerra sozinho depois do período de calma');
// a auditoria é gravada depois de o incidente sair de ativo e de os inscritos serem avisados: espera o registro
check(!!(await until(async () => (await db.query(`SELECT 1 FROM audit_logs WHERE action = 'incident.resolve' AND meta->>'why' = 'auto'`)).rows.length === 1)), 'encerramento automático registrado');

sock.close();
await db.end();
console.log(fails ? `\n${fails} falha(s)` : '\nTodos os testes de incidente passaram.');
process.exit(fails ? 1 : 0);
