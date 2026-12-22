// Prioridade, SLA por setor, alertas de atendimento parado, reabrir, histórico de movimentações, filtros e pesquisa por protocolo.
// A API precisa rodar com SLA_TICK_MS=500. Roda depois do seed (usuários e setores de demonstração).
import { createRequire } from 'node:module';
import { io } from 'socket.io-client';

const require = createRequire(new URL('../apps/api/package.json', import.meta.url));

const { Client } = require('pg');
const API = process.env.API_URL ?? 'http://localhost:3001';
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
let fails = 0;
const check = (c, l) => { console.log(`${c ? 'OK  ' : 'FALHA'} ${l}`); if (!c) fails++; };
async function http(method, path, body, token) {
  const h = {};
  if (body !== undefined) h['Content-Type'] = 'application/json';
  if (token) h.Authorization = `Bearer ${token}`;
  for (let i = 0; ; i++) {
    const r = await fetch(API + path, { method, headers: h, body: body !== undefined ? JSON.stringify(body) : undefined });
    if (r.status === 429 && i < 4) { await sleep((Number(r.headers.get('retry-after')) || 15) * 1000 + 250); continue; }
    const t = await r.text(); let data; try { data = JSON.parse(t); } catch { data = t; }
    return { status: r.status, data };
  }
}
const until = async (fn, ms = 10000) => { const end = Date.now() + ms; for (;;) { const v = await fn(); if (v || Date.now() > end) return v; await sleep(250); } };
const login = async (email) => (await http('POST', '/api/auth/login', { email, password: process.env.SEED_PASSWORD })).data.accessToken;

const db = new Client({ connectionString: process.env.DATABASE_URL });
await db.connect();
const admin = await login('admin@teste.invalid');
const ana = await login('ana@teste.invalid');
const bruno = await login('bruno@teste.invalid');
const sup = await login('supervisor@teste.invalid');
const KEY = (await http('GET', '/api/channels', undefined, admin)).data.find((c) => c.type === 'webchat').publicKey;
const depts = (await http('GET', '/api/departments', undefined, admin)).data;
const comercial = depts.find((d) => d.name === 'Comercial');

// ---- Metas de SLA por setor
check((await http('PATCH', `/api/departments/${comercial.id}`, { slaFirstResponseMin: 0 }, admin)).status === 400, 'meta inválida (0 min) é recusada');
check((await http('PATCH', `/api/departments/${comercial.id}`, { slaFirstResponseMin: 5 }, ana)).status === 403, 'atendente não altera as metas');
const patched = await http('PATCH', `/api/departments/${comercial.id}`, { slaFirstResponseMin: 5, slaResolutionMin: 60, stalledMin: 2 }, admin);
check(patched.data.slaFirstResponseMin === 5 && patched.data.slaResolutionMin === 60 && patched.data.stalledMin === 2, 'admin define primeira resposta, resolução e atendimento parado');

// ---- Alertas chegam por tempo real
const alerts = { ana: [], sup: [] };
const sockOf = async (token, list) => { const s = io(API + '/agents', { auth: { token }, transports: ['websocket'] }); s.on('alert', (a) => list.push(a)); await new Promise((r) => s.on('connect', r)); return s; };
const anaSock = await sockOf(ana, alerts.ana);
await sleep(300);

async function visitor(name, dept = '1') {
  const sess = (await http('POST', `/api/public/webchat/${KEY}/session`, { name, email: `${name.toLowerCase().replace(/\W/g, '')}@example.com` })).data;
  await http('POST', '/api/public/webchat/messages', { body: 'Oi' }, sess.token);
  await sleep(400);
  await http('POST', '/api/public/webchat/messages', { body: dept }, sess.token);
  await sleep(700);
  return sess.token;
}
const mineOf = async (tk) => (await http('GET', '/api/conversations?view=mine', undefined, tk)).data;

const t1 = await visitor('Cliente SLA');
const conv = (await mineOf(ana))[0];
check(!!conv && conv.priority === 0 && conv.reopenCount === 0, 'atendimento novo: prioridade normal');
check(!!conv.sla?.firstResponseDueAt && !!conv.sla?.resolutionDueAt && conv.sla.breached === false, 'painel mostra os prazos do SLA (ainda dentro)');

// O supervisor só conecta agora: a distribuição prefere quem está online (a Ana)
const supSock = await sockOf(sup, alerts.sup);
await sleep(300);
// Estoura a primeira resposta: recua a abertura em 10 min
await db.query('UPDATE conversations SET "createdAt" = now() - interval \'10 minutes\' WHERE id = $1', [conv.id]);
const slaAlert = await until(() => alerts.ana.find((a) => a.kind === 'sla' && a.conversationId === conv.id));
check(!!slaAlert && slaAlert.firstResponse === true && /^\d{14}$/.test(slaAlert.protocol), 'atendente recebe alerta de SLA estourado');
check(!!(await until(() => alerts.sup.find((a) => a.kind === 'sla' && a.conversationId === conv.id))), 'supervisor também recebe');
const n0 = alerts.ana.length; await sleep(1500);
check(alerts.ana.filter((a) => a.kind === 'sla').length === 1 && alerts.ana.length >= n0, 'o alerta de SLA não se repete');
const breached = (await http('GET', '/api/conversations?view=mine&flag=breached', undefined, ana)).data;
check(breached.length === 1 && breached[0].sla.breached === true, 'filtro "SLA estourado" encontra o atendimento');
check((await http('GET', '/api/conversations?view=mine&flag=unanswered', undefined, ana)).data.length === 1, 'filtro "sem primeira resposta" encontra');

// Ana responde: deixa de contar como sem resposta
await http('POST', `/api/conversations/${conv.id}/messages`, { body: 'Olá!' }, ana);
check((await http('GET', '/api/conversations?view=mine&flag=unanswered', undefined, ana)).data.length === 0, 'após responder, sai de "sem primeira resposta"');

// ---- Atendimento parado: cliente fala e ninguém responde
await http('POST', '/api/public/webchat/messages', { body: 'Alguém aí?' }, t1);
await sleep(500);
check((await http('GET', '/api/conversations?view=mine&flag=stalled', undefined, ana)).data.length === 0, 'cliente acabou de falar: ainda não está parado');
await db.query('UPDATE conversations SET "lastInboundAt" = now() - interval \'5 minutes\', "lastMessageAt" = now() - interval \'5 minutes\' WHERE id = $1', [conv.id]);
const stalledAlert = await until(() => alerts.ana.find((a) => a.kind === 'stalled' && a.conversationId === conv.id));
check(!!stalledAlert && stalledAlert.minutes === 2, 'alerta de atendimento parado (limite do setor: 2 min)');
check((await http('GET', '/api/conversations?view=mine&flag=stalled', undefined, ana)).data.length === 1, 'filtro "parados" encontra');

// ---- Prioridade
check((await http('PATCH', `/api/conversations/${conv.id}/priority`, { priority: 5 }, ana)).status === 400, 'prioridade inválida recusada');
check((await http('PATCH', `/api/conversations/${conv.id}/priority`, { priority: 2 }, bruno)).status === 404, 'outro setor não altera a prioridade');
const pr = await http('PATCH', `/api/conversations/${conv.id}/priority`, { priority: 2 }, ana);
check(pr.status === 200 && pr.data.priority === 2, 'atendente marca como urgente');
check((await http('GET', '/api/conversations?view=mine&priority=2', undefined, ana)).data.length === 1, 'filtro por prioridade');
check((await http('GET', '/api/conversations?view=mine&channelId=' + conv.channel.id + '&departmentId=' + comercial.id, undefined, ana)).data.length === 1, 'filtro por canal e setor');
check((await http('GET', '/api/conversations?view=mine&from=2999-01-01T00:00:00Z', undefined, ana)).data.length === 0, 'filtro por período');

// ---- Pesquisa por protocolo
const byProto = (await http('GET', `/api/conversations?view=mine&search=${conv.protocol}`, undefined, ana)).data;
check(byProto.length === 1 && byProto[0].id === conv.id, 'pesquisa pelo número do protocolo');
check((await http('GET', '/api/conversations?view=mine&search=20000101999999', undefined, ana)).data.length === 0, 'protocolo inexistente não retorna nada');

// ---- Fila ordenada por prioridade (distribuição manual para as conversas ficarem na fila)
await http('PATCH', `/api/departments/${comercial.id}`, { distribution: 'manual' }, admin);
await visitor('Cliente Fila A');
await visitor('Cliente Fila B');
const queue = (await http('GET', '/api/conversations?view=queue', undefined, sup)).data;
const a = queue.find((c) => c.contact.name === 'Cliente Fila A'); const b = queue.find((c) => c.contact.name === 'Cliente Fila B');
check(!!a && !!b && queue.indexOf(a) < queue.indexOf(b), 'fila: o mais antigo primeiro quando têm a mesma prioridade');
await http('PATCH', `/api/conversations/${b.id}/priority`, { priority: 2 }, sup);
const queue2 = (await http('GET', '/api/conversations?view=queue', undefined, sup)).data;
check(queue2.findIndex((c) => c.id === b.id) < queue2.findIndex((c) => c.id === a.id), 'fila: urgente passa na frente');

// ---- Reabrir
check((await http('POST', `/api/conversations/${conv.id}/reopen`, {}, ana)).status === 400, 'não reabre atendimento em andamento');
await http('POST', `/api/conversations/${conv.id}/close`, {}, ana);
check((await http('PATCH', `/api/conversations/${conv.id}/priority`, { priority: 1 }, ana)).status === 400, 'não muda prioridade de atendimento finalizado');
check((await http('POST', `/api/conversations/${conv.id}/reopen`, {}, bruno)).status === 404, 'quem não é do atendimento não reabre');
const re = await http('POST', `/api/conversations/${conv.id}/reopen`, {}, ana);
check(re.status === 201 || re.status === 200, 'Ana reabre o atendimento');
// O teste recuou createdAt (de onde sai a data do protocolo): perto da meia-noite o dia muda, o número não.
check(re.data.status === 'open' && re.data.assignedUser?.name === 'Ana Atendente' && re.data.protocol.slice(-6) === conv.protocol.slice(-6) && re.data.reopenCount === 1, 'volta para a Ana, mesmo protocolo, contador de reaberturas = 1');
check(re.data.closedAt == null, 'data de encerramento é limpa');

// ---- Histórico de movimentações
const ev = (await http('GET', `/api/conversations/${conv.id}/events`, undefined, ana)).data;
const types = ev.map((e) => e.type);
check(['sla_breached', 'stalled', 'priority', 'closed', 'reopened'].every((t) => types.includes(t)), `histórico registra as movimentações (${types.join(', ')})`);
check(ev.find((e) => e.type === 'priority').userName === 'Ana Atendente' && ev.find((e) => e.type === 'sla_breached').userId === null, 'registra quem fez (ou o sistema)');
check((await http('GET', `/api/conversations/${conv.id}/events`, undefined, bruno)).status === 404, 'histórico segue o isolamento de acesso');

anaSock.close(); supSock.close(); await db.end();
if (fails) { console.error(`\n${fails} verificação(ões) falharam`); process.exit(1); }
console.log('\nTodos os testes de atendimento passaram');
