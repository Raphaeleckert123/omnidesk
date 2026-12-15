// Avisos no navegador: regras de quando avisar (iguais às do painel) aplicadas aos eventos reais da API.
import { readFileSync } from 'node:fs';
import { io } from 'socket.io-client';
import { decide, snapshot, DEFAULT_PREFS } from '../apps/web/src/lib/notify-rules.ts';

const API = process.env.API_URL ?? 'http://localhost:3001';
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
let fails = 0;
const check = (cond, label) => { console.log(`${cond ? 'OK  ' : 'FALHA'} ${label}`); if (!cond) fails++; };

async function http(method, path, body, token) {
  for (let i = 0; ; i++) {
    const r = await fetch(API + path, { method, headers: { 'Content-Type': 'application/json', ...(token ? { Authorization: `Bearer ${token}` } : {}) }, body: body ? JSON.stringify(body) : undefined });
    if (r.status === 429 && i < 4) { await sleep((Number(r.headers.get('retry-after')) || 15) * 1000 + 250); continue; }
    const text = await r.text();
    let data; try { data = JSON.parse(text); } catch { data = text; }
    return { status: r.status, data };
  }
}

// ---------- Regras puras ----------
const ME = 'u-me';
const since = Date.parse('2026-01-01T12:00:00Z');
const after = '2026-01-01T12:05:00Z';
const before = '2026-01-01T11:00:00Z';
const base = { id: 'c1', contact: { name: 'Carla' }, department: { name: 'Comercial' }, lastMessagePreview: 'Quero um orçamento' };

let a = decide(undefined, { ...base, status: 'queued', assignedUser: null, queuedAt: after, lastInboundAt: after }, ME, since);
check(a?.kind === 'queue' && a.body === 'Carla · Comercial' && a.tag === 'conv-c1', 'regra: conversa nova na fila avisa');
check(decide(undefined, { ...base, status: 'queued', assignedUser: null, queuedAt: before, lastInboundAt: before }, ME, since) === null, 'regra: fila antiga (antes de abrir o painel) não avisa');
const queuedSnap = snapshot({ ...base, status: 'queued', assignedUser: null, queuedAt: after, lastInboundAt: after });
check(decide(queuedSnap, { ...base, status: 'queued', assignedUser: null, queuedAt: after, lastInboundAt: after }, ME, since) === null, 'regra: mesmo evento repetido não avisa de novo');
a = decide(queuedSnap, { ...base, status: 'open', assignedUser: { id: ME }, queuedAt: after, lastInboundAt: after }, ME, since);
check(a?.kind === 'assigned' && a.body === 'Quero um orçamento', 'regra: conversa atribuída a mim avisa com o texto');
check(decide(queuedSnap, { ...base, status: 'open', assignedUser: { id: ME }, queuedAt: after, lastInboundAt: after }, ME, since, DEFAULT_PREFS, new Set(['c1'])) === null, 'regra: conversa que eu mesmo assumi não me avisa');
check(decide(queuedSnap, { ...base, status: 'open', assignedUser: { id: 'outro' }, queuedAt: after, lastInboundAt: after }, ME, since) === null, 'regra: atribuída a colega não avisa');
const mineSnap = snapshot({ ...base, status: 'open', assignedUser: { id: ME }, queuedAt: after, lastInboundAt: after });
a = decide(mineSnap, { ...base, status: 'open', assignedUser: { id: ME }, queuedAt: after, lastInboundAt: '2026-01-01T12:06:00Z', lastMessagePreview: 'Oi?' }, ME, since);
check(a?.kind === 'message' && a.title === 'Nova mensagem de Carla' && a.body === 'Oi?', 'regra: cliente respondeu na minha conversa');
check(decide(mineSnap, { ...base, status: 'open', assignedUser: { id: ME }, queuedAt: after, lastInboundAt: after, lastMessagePreview: 'resposta do atendente' }, ME, since) === null, 'regra: mensagem do próprio atendente não avisa');
a = decide(mineSnap, { ...base, status: 'open', assignedUser: { id: ME }, lastInboundAt: '2026-01-01T12:07:00Z' }, ME, since, { ...DEFAULT_PREFS, preview: false });
check(a?.kind === 'message' && !a.body.includes('orçamento'), 'regra: sem prévia, o texto do cliente não aparece no aviso');
check(decide(mineSnap, { ...base, status: 'open', assignedUser: { id: ME }, lastInboundAt: '2026-01-01T12:07:00Z' }, ME, since, { ...DEFAULT_PREFS, messages: false }) === null, 'regra: "minhas conversas" desligado não avisa');
check(decide(undefined, { ...base, status: 'queued', assignedUser: null, queuedAt: after }, ME, since, { ...DEFAULT_PREFS, queue: false }) === null, 'regra: "fila" desligada não avisa');
check(decide(queuedSnap, { id: 'c1', status: 'open', removed: true }, ME, since) === null, 'regra: aviso de "saiu da fila" não vira notificação');
check(decide(undefined, { ...base, status: 'open', assignedUser: { id: ME }, queuedAt: before, lastInboundAt: before }, ME, since) === null, 'regra: conversa minha antiga não avisa ao abrir o painel');
a = decide(undefined, { ...base, status: 'open', assignedUser: { id: ME }, lastInboundAt: after, lastMessagePreview: 'x'.repeat(500) }, ME, since);
check(a && a.body.length <= 140, 'regra: texto longo é cortado');

// O service worker só trata cliques: não intercepta requisições nem guarda cache de dados.
const sw = readFileSync(new URL('../apps/web/public/sw.js', import.meta.url), 'utf8');
check(sw.includes("'notificationclick'") && !/addEventListener\(\s*'fetch'/.test(sw) && !/caches\./.test(sw), 'service worker: só cliques, sem cache de dados');

// ---------- Eventos reais da API ----------
const login = async (email) => (await http('POST', '/api/auth/login', { email, password: process.env.SEED_PASSWORD })).data;
const admin = await login('admin@teste.invalid');
const KEY = (await http('GET', '/api/channels', null, admin.accessToken)).data.find((c) => c.type === 'webchat').publicKey;
const ana = await login('ana@teste.invalid');
const bruno = await login('bruno@teste.invalid');

function watcher(session) {
  const known = new Map();
  const alerts = [];
  const selfAssigned = new Set(); // o painel marca as conversas que o atendente assume com o botão
  const start = Date.now() - 1000;
  const sock = io(API + '/agents', { auth: { token: session.accessToken }, transports: ['websocket'] });
  sock.on('conversation', (ev) => {
    const prev = known.get(ev.id);
    known.set(ev.id, snapshot(ev, prev));
    const al = decide(prev, ev, session.user.id, start, DEFAULT_PREFS, selfAssigned);
    if (al) alerts.push(al);
  });
  return { sock, alerts, selfAssigned, ready: new Promise((r) => sock.on('connect', r)) };
}

// Ana fica em pausa para a conversa esperar na fila; Bruno (outro setor) também observa.
await http('PATCH', '/api/users/me/status', { status: 'paused' }, ana.accessToken);
const anaW = watcher(ana);
const brunoW = watcher(bruno);
await Promise.all([anaW.ready, brunoW.ready]);
await sleep(300);

const sess = (await http('POST', `/api/public/webchat/${KEY}/session`, { name: 'Nina Notificação', email: 'nina@example.com' })).data;
await http('POST', '/api/public/webchat/messages', { body: 'Olá' }, sess.token);
await sleep(400);
await http('POST', '/api/public/webchat/messages', { body: '1' }, sess.token);
await sleep(800);
const queueAlert = anaW.alerts.find((x) => x.kind === 'queue');
check(!!queueAlert && queueAlert.body.startsWith('Nina Notificação'), 'API: Ana é avisada da conversa nova na fila do Comercial');
check(!brunoW.alerts.length, 'API: Bruno (outro setor) não recebe aviso nenhum');
check(!anaW.alerts.some((x) => x.kind === 'message'), 'API: cliente falando com o bot/fila não gera aviso de mensagem');

// Ana assume a conversa
const convId = queueAlert?.conversationId;
anaW.selfAssigned.add(convId);
const acc = await http('POST', `/api/conversations/${convId}/accept`, null, ana.accessToken);
await sleep(500);
check(acc.status < 300, 'API: Ana assume a conversa da fila');
check(!anaW.alerts.some((x) => x.kind === 'assigned'), 'API: quem assumiu sozinho não recebe aviso de "atribuída"');

// Ana responde (sem aviso para ela) e o cliente escreve de volta (com aviso)
const before1 = anaW.alerts.length;
await http('POST', `/api/conversations/${convId}/messages`, { body: 'Oi Nina, tudo bem?' }, ana.accessToken);
await http('POST', `/api/conversations/${convId}/messages`, { body: 'nota interna', internal: true }, ana.accessToken);
await sleep(500);
check(anaW.alerts.length === before1, 'API: resposta e nota interna da própria Ana não geram aviso');
await http('POST', '/api/public/webchat/messages', { body: 'Tudo ótimo, e o preço?' }, sess.token);
await sleep(600);
const msgAlert = anaW.alerts.find((x) => x.kind === 'message');
check(msgAlert?.title === 'Nova mensagem de Nina Notificação' && msgAlert.body.includes('preço'), 'API: Ana é avisada quando o cliente responde');
check(!brunoW.alerts.length, 'API: Bruno continua sem avisos de conversa alheia');

// Transferência para Bruno: ele é avisado de que a conversa é dele agora
const brunoId = (await http('GET', '/api/users', null, ana.accessToken)).data.find((u) => u.name.startsWith('Bruno')).id;
const depts = (await http('GET', '/api/departments', null, ana.accessToken)).data;
const suporte = depts.find((d) => d.name.startsWith('Suporte'));
await http('POST', `/api/conversations/${convId}/transfer`, { departmentId: suporte.id, userId: brunoId }, ana.accessToken);
await sleep(600);
check(brunoW.alerts.some((x) => x.kind === 'assigned' && x.conversationId === convId), 'API: Bruno é avisado da conversa transferida para ele');

anaW.sock.close();
brunoW.sock.close();
await http('PATCH', '/api/users/me/status', { status: 'available' }, ana.accessToken);
console.log(fails ? `\n${fails} verificação(ões) falharam.` : '\nAvisos no navegador: tudo certo.');
process.exit(fails ? 1 : 0);
