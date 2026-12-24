// Escala: limites que não travam uma empresa grande atrás de um IP só (e continuam segurando ataques), aviso de saída da
// fila uma vez só, e listas do painel atualizadas pelo aviso em tempo real.
import { createHmac, randomUUID } from 'node:crypto';
import { io } from 'socket.io-client';
import { applyConversation } from '../apps/web/src/lib/inbox-lists.ts';

const API = process.env.API_URL ?? 'http://localhost:3001', SENHA = process.env.SEED_PASSWORD;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
let fails = 0;
const check = (cond, label) => { console.log(`${cond ? 'OK  ' : 'FALHA'} ${label}`); if (!cond) fails++; };
async function http(method, path, body, token, ip = '198.51.100.7') {
  const r = await fetch(API + path, { method, headers: { 'Content-Type': 'application/json', 'X-Forwarded-For': ip, ...(token ? { Authorization: `Bearer ${token}` } : {}) }, body: body ? JSON.stringify(body) : undefined });
  const text = await r.text(); let data; try { data = JSON.parse(text); } catch { data = text; }
  return { status: r.status, data };
}
const count = (list, status) => list.filter((r) => r.status === status).length;
const many = (n, fn) => Promise.all(Array.from({ length: n }, (_, i) => fn(i)));

// ---------- Regras das listas ----------
const conv = (id, extra = {}) => ({ id, status: 'open', assignedUser: { id: 'eu' }, lastMessageAt: '2026-01-01T10:00:00Z', queuedAt: null, priority: 0, ...extra });
const vazio = { mine: [], queue: [], all: [] };
const ids = (l) => l.map((c) => c.id).join();
let l = applyConversation({ ...vazio, mine: [conv('a', { lastMessageAt: '2026-01-01T11:00:00Z' }), conv('b')] }, conv('b', { lastMessageAt: '2026-01-01T12:00:00Z' }), 'eu', false);
check(ids(l.mine) === 'b,a', 'lista: mensagem nova sobe a conversa para o topo');
const fila = (id, hora, priority = 0) => conv(id, { status: 'queued', assignedUser: null, queuedAt: `2026-01-01T${hora}:00Z`, priority });
l = [fila('q2', '10:02'), fila('q1', '10:01'), fila('urgente', '10:05', 2)].reduce((acc, c) => applyConversation(acc, c, 'eu', false), vazio);
check(ids(l.queue) === 'urgente,q1,q2' && !l.mine.length && !l.all.length, 'lista: fila por prioridade e depois por espera');
check(ids(applyConversation(l, { id: 'q1', status: 'open', removed: true }, 'eu', false).queue) === 'urgente,q2', 'lista: conversa assumida por colega sai da fila');
let m = applyConversation(l, conv('q1'), 'eu', false);
check(ids(m.queue) === 'urgente,q2' && ids(m.mine) === 'q1', 'lista: conversa que eu assumi vai da fila para as minhas');
check(applyConversation(l, { id: 'outra', status: 'open', removed: true }, 'eu', false) === l, 'lista: aviso de conversa que não está aqui não muda nada');
check(ids(applyConversation(m, conv('q1', { status: 'closed' }), 'eu', false).mine) === '', 'lista: finalizada sai das minhas');
check(applyConversation(m, fila('q1', '10:09'), 'eu', false) === null, 'lista: minha que voltou para uma fila: confere no servidor');
check(applyConversation({ ...vazio, mine: Array.from({ length: 200 }, (_, i) => conv(`c${i}`)) }, conv('c5', { status: 'closed' }), 'eu', false) === null, 'lista: cheia e perdeu uma: confere no servidor');
m = applyConversation(vazio, conv('x', { assignedUser: { id: 'colega' } }), 'eu', true);
check(ids(m.all) === 'x' && !m.mine.length, 'lista: supervisor vê a conversa do colega em Todos');
check(!applyConversation(vazio, conv('x', { assignedUser: { id: 'colega' } }), 'eu', false).all.length, 'lista: atendente não');

// ---------- Limite de entrada: só os erros contam ----------
const logins = [];
for (let i = 0; i < 15; i++) logins.push(await http('POST', '/api/auth/login', { email: i % 2 ? 'ana@teste.invalid' : 'bruno@teste.invalid', password: SENHA }));
check(count(logins, 200) === 15, 'começo do turno: 15 entradas certas seguidas do mesmo IP passam');
const ana = logins[1].data, bruno = logins[0].data;
const errados = await many(30, (i) => http('POST', '/api/auth/login', { email: `pessoa${i}@empresa-de-teste.invalid`, password: 'errada-123456' }, i % 2 ? ana.accessToken : undefined));
check(count(errados, 401) === 10 && count(errados, 429) === 20, `30 senhas erradas ao mesmo tempo, em contas diferentes: só 10 são conferidas (${count(errados, 401)})`);
check((await http('POST', '/api/auth/login', { email: 'ana@teste.invalid', password: SENHA })).status === 429, 'esse IP espera um minuto');
check((await http('POST', '/api/auth/login', { email: 'ana@teste.invalid', password: SENHA }, null, '198.51.100.8')).status === 200, 'outro IP entra normalmente');
const mfa = await many(14, () => http('POST', '/api/auth/2fa/verify', { mfaToken: 'x'.repeat(40), code: '123456' }));
check(count(mfa, 429) === 4 && count(mfa, 401) === 10, `código de 2FA errado: 10 por minuto (${count(mfa, 401)})`);

// ---------- Limite geral: por usuário ----------
const cheio = await many(130, () => http('GET', '/api/tags', null, ana.accessToken));
check(count(cheio, 200) === 120 && count(cheio, 429) === 10, `um usuário: 120 por minuto (${count(cheio, 200)})`);
check((await http('GET', '/api/tags', null, bruno.accessToken)).status === 200, 'colega no mesmo IP continua trabalhando');
check((await http('GET', '/api/tags', null, ana.accessToken, '198.51.100.9')).status === 429, 'trocar de IP não zera o limite do usuário');
const [h, p] = bruno.accessToken.split('.');
const falsos = await many(130, (i) => http('GET', '/api/tags', null, `${h}.${p}.${String(i).padStart(43, 'A')}`, '198.51.100.10'));
check(count(falsos, 401) === 120 && count(falsos, 429) === 10, `tokens falsos, um diferente por vez: contam pelo IP (${count(falsos, 401)})`);

// Quem entrou junto no começo do turno tem o acesso vencendo junto, 15 minutos depois. O painel só renova com um 401.
const b64 = (o) => Buffer.from(JSON.stringify(o)).toString('base64url'), agora = Math.floor(Date.now() / 1000);
const vencido = (sub) => { const t = `${b64({ alg: 'HS256', typ: 'JWT' })}.${b64({ sub, typ: 'access', iat: agora - 960, exp: agora - 60 })}`; return `${t}.${createHmac('sha256', process.env.JWT_ACCESS_SECRET).update(t).digest('base64url')}`; };
const turno = await many(200, () => http('GET', '/api/departments', null, vencido(randomUUID()), '198.51.100.12'));
check(count(turno, 401) === 200, `200 pessoas do mesmo escritório com o acesso vencido no mesmo minuto: todas podem renovar (${count(turno, 401)} de 200)`);
const [, vp] = ana.accessToken.split('.'), anaVencida = vencido(JSON.parse(Buffer.from(vp, 'base64url')).sub);
const insiste = await many(130, () => http('GET', '/api/departments', null, anaVencida, '198.51.100.12'));
check(count(insiste, 401) === 120 && count(insiste, 429) === 10, `insistir com o mesmo acesso vencido tem limite (${count(insiste, 401)})`);
check((await http('GET', '/api/departments', null, ana.accessToken, '198.51.100.12')).status === 200, 'e não gasta o limite de quem já renovou');

// ---------- Aviso de saída da fila ----------
const admin = (await http('POST', '/api/auth/login', { email: 'admin@teste.invalid', password: SENHA }, null, '198.51.100.11')).data;
const users = (await http('GET', '/api/users', null, admin.accessToken)).data, uid = (n) => users.find((u) => u.email.startsWith(n));
const comercial = uid('ana').departmentIds[0];
const antes = uid('bruno').departmentIds;
await http('PATCH', `/api/users/${uid('bruno').id}`, { departmentIds: [...antes, comercial] }, admin.accessToken);
for (const t of [ana, bruno]) await http('PATCH', '/api/users/me/status', { status: 'paused' }, t.accessToken);
const ouvir = async (s) => { const evs = []; const k = io(`${API}/agents`, { auth: { token: s.accessToken }, transports: ['websocket'] }); k.on('conversation', (e) => evs.push(e)); await new Promise((r) => k.on('connect', r)); return { evs, k }; };
const A = await ouvir(ana), B = await ouvir(bruno);
const canal = (await http('GET', '/api/channels', null, admin.accessToken)).data.find((c) => c.type === 'webchat').publicKey;
const s = (await http('POST', `/api/public/webchat/${canal}/session`, { name: 'Cliente Escala' })).data;
const fala = (body) => http('POST', '/api/public/webchat/messages', { body }, s.token);
await fala('Olá'); await sleep(300);
await fala('1'); await sleep(700);
const id = A.evs.find((e) => e.status === 'queued')?.id;
check(!!id && B.evs.some((e) => e.id === id && e.status === 'queued' && e.contact), 'conversa na fila: o setor inteiro recebe');
await http('POST', `/api/conversations/${id}/accept`, null, ana.accessToken); await sleep(500);
const saidas = () => B.evs.filter((e) => e.id === id && e.removed);
check(saidas().length === 1 && !saidas()[0].contact, 'Ana assume: colega é avisado uma vez, sem o conteúdo');
const vistos = B.evs.length, daAna = A.evs.length;
for (let i = 0; i < 5; i++) { await fala(`mensagem ${i}`); await http('POST', `/api/conversations/${id}/messages`, { body: `resposta ${i}` }, ana.accessToken); }
await sleep(500);
check(B.evs.length === vistos && A.evs.length >= daAna + 10, 'as mensagens seguintes só chegam a quem atende');
const colega = uid('bruno').id;
await http('POST', `/api/conversations/${id}/transfer`, { departmentId: antes[0], userId: colega }, ana.accessToken); await sleep(400);
check(B.evs.at(-1)?.assignedUser?.id === colega, 'transferida: o colega recebe a conversa completa');
await http('POST', `/api/conversations/${id}/close`, {}, bruno.accessToken);

A.k.close(); B.k.close();
await http('PATCH', `/api/users/${colega}`, { departmentIds: antes }, admin.accessToken);
console.log(fails ? `\n${fails} FALHA(S)` : '\nEscala: todos os testes passaram.');
process.exit(fails ? 1 : 0);
