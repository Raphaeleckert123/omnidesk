// Ligações do WhatsApp (Calling API): webhook `calls`, toque para os atendentes, atender/recusar/encerrar com a Meta simulada,
// ligação perdida, cliente que desiste, disputa entre atendentes, falha da Meta, chamadas desligadas e isolamento.
// A API precisa rodar com WHATSAPP_GRAPH_URL=http://localhost:4010 WA_CALL_RING_MS=1500 WA_CALL_TICK_MS=300.
import { createRequire } from 'node:module';
import { createHmac } from 'node:crypto';
import { io } from 'socket.io-client';
import { startMock, calls as metaCalls } from './mock-servers.mjs';

const require = createRequire(new URL('../apps/api/package.json', import.meta.url));
const { Client } = require('pg');
const API = process.env.API_URL ?? 'http://localhost:3001';
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
let fails = 0;
const check = (c, l) => { console.log(`${c ? 'OK  ' : 'FALHA'} ${l}`); if (!c) fails++; };
async function http(method, path, body, token, raw) {
  const h = raw?.headers ?? {};
  if (body !== undefined) h['Content-Type'] = 'application/json';
  if (token) h.Authorization = `Bearer ${token}`;
  for (let i = 0; ; i++) {
    const r = await fetch(API + path, { method, headers: h, body: raw ? raw.raw : body !== undefined ? JSON.stringify(body) : undefined });
    if (r.status === 429 && i < 4) { await sleep((Number(r.headers.get('retry-after')) || 15) * 1000 + 250); continue; }
    const t = await r.text(); let data; try { data = JSON.parse(t); } catch { data = t; }
    return { status: r.status, data };
  }
}
const until = async (fn, ms = 8000) => { const end = Date.now() + ms; for (;;) { const v = await fn(); if (v || Date.now() > end) return v; await sleep(150); } };
const login = async (email, password = process.env.SEED_PASSWORD) => (await http('POST', '/api/auth/login', { email, password })).data.accessToken;

const OFFER = 'v=0\r\no=- 4611731400430051336 2 IN IP4 127.0.0.1\r\ns=-\r\nt=0 0\r\nm=audio 9 UDP/TLS/RTP/SAVPF 111\r\nc=IN IP4 0.0.0.0\r\na=rtpmap:111 opus/48000/2\r\n';
const ANSWER = 'v=0\r\no=- 99 2 IN IP4 127.0.0.1\r\ns=-\r\nt=0 0\r\nm=audio 9 UDP/TLS/RTP/SAVPF 111\r\nc=IN IP4 0.0.0.0\r\na=fingerprint:sha-256 AA:BB:CC\r\na=setup:active\r\na=rtpmap:111 opus/48000/2\r\n';

const mock = await startMock(4010);
const db = new Client({ connectionString: process.env.DATABASE_URL });
await db.connect();
const admin = await login('admin@teste.invalid');
const ana = await login('ana@teste.invalid');
const bruno = await login('bruno@teste.invalid');
const depts = (await http('GET', '/api/departments', undefined, admin)).data;
const comercial = depts.find((d) => d.name === 'Comercial');
const su = await http('POST', '/api/auth/signup', { companyName: 'Outra Empresa', name: 'Dona', email: 'dona@chamadas.local', password: 'Outra@123456' });
const outra = su.data.accessToken ?? (await login('dona@chamadas.local', 'Outra@123456'));

const SECRET = 'app-secret-chamadas';
const wa = (await http('POST', '/api/channels', {
  type: 'whatsapp', name: 'WhatsApp Voz', settings: { phoneNumberId: '777', wabaId: '778', departmentMenu: false, defaultDepartmentId: comercial.id },
  secrets: { accessToken: 'token-teste', appSecret: SECRET },
}, admin)).data;
const hook = (obj, secret = SECRET) => {
  const raw = JSON.stringify(obj);
  return http('POST', `/api/webhooks/whatsapp/${wa.publicKey}`, undefined, null, { raw, headers: { 'Content-Type': 'application/json', 'X-Hub-Signature-256': 'sha256=' + createHmac('sha256', secret).update(raw).digest('hex') } });
};
const callHook = (call, name = 'Cliente Voz') => hook({ entry: [{ changes: [{ field: 'calls', value: { metadata: { phone_number_id: '777' }, contacts: [{ wa_id: call.from ?? '5551999990001', profile: { name } }], calls: [call] } }] }] });
const connect = (id, from = '5551999990001', extra = {}) => callHook({ id, from, to: '555130000000', event: 'connect', direction: 'USER_INITIATED', session: { sdp_type: 'offer', sdp: OFFER }, ...extra });
const metaFor = (id) => metaCalls.filter((c) => c.path.endsWith('/calls')).map((c) => ({ ...JSON.parse(c.body), path: c.path })).filter((b) => b.call_id === id);
const row = async (id) => (await db.query('SELECT * FROM whatsapp_calls WHERE "callId" = $1', [id])).rows[0];

// Ana online recebe os toques
const events = [];
const sock = io(API + '/agents', { auth: { token: ana }, transports: ['websocket'] });
sock.on('wa_call', (e) => events.push(e));
await new Promise((r) => sock.on('connect', r));
await sleep(300);

// ---- Configuração do número
check((await http('GET', `/api/whatsapp-calls/channels/${wa.id}/calling`, undefined, ana)).status === 403, 'atendente não vê a configuração de chamadas');
const st = await http('GET', `/api/whatsapp-calls/channels/${wa.id}/calling`, undefined, admin);
check(st.status === 200 && st.data.enabled === true && st.data.meta === 'ENABLED', 'administrador vê o estado das chamadas (local e na Meta)');
check((await http('GET', `/api/whatsapp-calls/channels/${wa.id}/calling`, undefined, outra)).status === 404, 'outra empresa não enxerga o canal');

// ---- Segurança do webhook
const bad = await hook({ entry: [{ changes: [{ field: 'calls', value: { metadata: { phone_number_id: '777' }, calls: [{ id: 'wacid.X', from: '5551999990001', event: 'connect', session: { sdp: OFFER } }] } }] }] }, 'segredo-errado');
check(bad.status === 403 && !(await row('wacid.X')), 'assinatura inválida: ligação recusada pelo webhook');
await connect('wacid.sem-audio', '5551999990001', { session: { sdp_type: 'offer', sdp: 'v=0\r\ns=-\r\n' } });
await connect('wacid.id ruim!', '5551999990001');
await sleep(600);
check(!(await row('wacid.sem-audio')) && !(await row('wacid.id ruim!')), 'SDP inválido e id malformado são ignorados');

// ---- Ligação atendida
await connect('wacid.T1');
const ring = await until(() => events.find((e) => e.status === 'ringing'));
check(!!ring && ring.offerSdp === OFFER && /^\d{14}$/.test(ring.protocol) && ring.contactName === 'Cliente Voz', 'atendente recebe o toque com a oferta SDP e o nome do cliente');
const r1 = await row('wacid.T1');
check(r1?.status === 'ringing' && r1.conversationId === ring.conversationId, 'ligação registrada e ligada a um atendimento');
const conv = (await db.query('SELECT status, "departmentId", "assignedUserId" FROM conversations WHERE id = $1', [ring.conversationId])).rows[0];
check(conv.departmentId === comercial.id && ['queued', 'open'].includes(conv.status), 'atendimento criado no setor de chamadas');
await connect('wacid.T1');
check((await db.query('SELECT count(*)::int AS n FROM whatsapp_calls WHERE "callId" = $1', ['wacid.T1'])).rows[0].n === 1, 'evento repetido da Meta não duplica a ligação');
check((await http('GET', '/api/whatsapp-calls/active', undefined, ana)).data.some((c) => c.id === ring.id && c.offerSdp === OFFER), 'após recarregar a página a ligação que toca ainda aparece');

check((await http('POST', `/api/whatsapp-calls/${ring.id}/accept`, { sdp: 'oi' }, ana)).status === 400, 'resposta SDP inválida é recusada');
check((await http('POST', `/api/whatsapp-calls/${ring.id}/accept`, { sdp: ANSWER }, outra)).status === 404, 'outra empresa não atende');
const [a, b] = await Promise.all([
  http('POST', `/api/whatsapp-calls/${ring.id}/accept`, { sdp: ANSWER }, ana),
  http('POST', `/api/whatsapp-calls/${ring.id}/accept`, { sdp: ANSWER }, bruno),
]);
const winner = [a, b].filter((x) => x.status === 200);
check(winner.length === 1 && [a, b].every((x) => x.status < 500), 'disputa: só um atendente consegue atender e ninguém recebe erro 5xx');
const anaWon = a.status === 200;
const seq = metaFor('wacid.T1').map((x) => x.action);
check(seq.join() === 'pre_accept,accept', 'a Meta recebeu pre_accept e depois accept');
check(metaFor('wacid.T1').every((x) => x.session?.sdp_type === 'answer' && x.session.sdp === ANSWER && /\/calls$/.test(x.path)), 'resposta SDP enviada à Meta no formato certo');
const r2 = await row('wacid.T1');
check(r2.status === 'answered' && r2.agentUserId && r2.offerSdp === null, 'ligação em conversa e oferta SDP apagada');
const convAfter = (await db.query('SELECT status, "assignedUserId" FROM conversations WHERE id = $1', [ring.conversationId])).rows[0];
check(convAfter.status === 'open' && convAfter.assignedUserId === r2.agentUserId, 'quem atendeu passa a ser o responsável pelo atendimento');
const token = anaWon ? ana : bruno, other = anaWon ? bruno : ana;
check((await http('POST', `/api/whatsapp-calls/${ring.id}/terminate`, undefined, other)).status === 403, 'outro atendente não encerra a ligação');
// A Meta avisa que o cliente desligou depois de 42 s
await callHook({ id: 'wacid.T1', event: 'terminate', status: 'COMPLETED', duration: 42 });
const done = await until(async () => (await row('wacid.T1')).status === 'completed');
const r3 = await row('wacid.T1');
check(done && r3.talkSeconds === 42, 'cliente desliga: ligação encerrada com a duração informada pela Meta');
const notes = ((await http('GET', `/api/conversations/${ring.conversationId}/messages`, undefined, admin)).data ?? []).filter((m) => m.type === 'call').map((m) => m.body);
check(notes.length >= 2 && notes.some((n) => /recebida/.test(n)) && notes.some((n) => /encerrada \(0:42\)/.test(n)), 'linha do tempo do atendimento registra a ligação e a duração');
await callHook({ id: 'wacid.T1', event: 'terminate', duration: 99 });
await sleep(300);
check((await row('wacid.T1')).talkSeconds === 42, 'segundo aviso de término não altera a ligação');
check((await http('POST', `/api/whatsapp-calls/${ring.id}/terminate`, undefined, token)).status === 409, 'encerrar de novo uma ligação que já acabou dá conflito');
await http('POST', `/api/conversations/${ring.conversationId}/close`, {}, token);

// ---- Encerrar pelo atendente
await connect('wacid.T2', '5551999990002');
const ring2 = await until(() => events.find((e) => e.status === 'ringing' && e.phone === '5551999990002'));
const acc2 = await http('POST', `/api/whatsapp-calls/${ring2.id}/accept`, { sdp: ANSWER }, ana);
check(acc2.status === 200, 'atendente atende a segunda ligação');
await sleep(1100);
const end2 = await http('POST', `/api/whatsapp-calls/${ring2.id}/terminate`, undefined, ana);
check(end2.status === 200 && end2.data.status === 'completed' && end2.data.talkSeconds >= 1, 'atendente encerra: duração calculada');
check(metaFor('wacid.T2').map((x) => x.action).join() === 'pre_accept,accept,terminate', 'a Meta recebeu terminate');
await http('POST', `/api/conversations/${ring2.conversationId}/close`, {}, ana);

// ---- Ligação perdida (ninguém atende a tempo)
await connect('wacid.T3', '5551999990003');
const missed = await until(async () => (await row('wacid.T3'))?.status === 'missed', 8000);
check(!!missed && metaFor('wacid.T3').map((x) => x.action).join() === 'reject', 'ninguém atendeu: recusada na Meta e marcada como perdida');
const t3 = await row('wacid.T3');
check(((await http('GET', `/api/conversations/${t3.conversationId}/messages`, undefined, admin)).data ?? []).some((m) => m.type === 'call' && /perdida/.test(m.body)), 'ligação perdida aparece no atendimento');
const missedState = await until(() => events.find((e) => e.status === 'missed' && e.phone === '5551999990003'));
check(!!missedState && missedState.offerSdp === null, 'os atendentes recebem o fim do toque (sem SDP)');
check((await http('POST', `/api/whatsapp-calls/${missedState.id}/accept`, { sdp: ANSWER }, ana)).status === 409, 'não dá para atender uma ligação já perdida');

// ---- Cliente desiste enquanto toca
await connect('wacid.T4', '5551999990004');
const ring4 = await until(() => events.find((e) => e.status === 'ringing' && e.phone === '5551999990004'));
await callHook({ id: 'wacid.T4', event: 'terminate', status: 'CANCELED' });
const gaveUp = await until(async () => (await row('wacid.T4')).status === 'missed');
check(!!gaveUp && metaFor('wacid.T4').length === 0, 'cliente desistiu: marcada como perdida sem chamar a Meta');
check(!!ring4, 'o toque tinha chegado ao atendente');

// ---- Atendente recusa
await connect('wacid.T5', '5551999990005');
const ring5 = await until(() => events.find((e) => e.status === 'ringing' && e.phone === '5551999990005'));
const rej = await http('POST', `/api/whatsapp-calls/${ring5.id}/reject`, undefined, ana);
check(rej.status === 200 && rej.data.status === 'rejected' && metaFor('wacid.T5').map((x) => x.action).join() === 'reject', 'atendente recusa: Meta recebe reject');

// ---- A Meta falha ao aceitar
await connect('wacid.falha-meta', '5551999990006');
const ring6 = await until(() => events.find((e) => e.status === 'ringing' && e.phone === '5551999990006'));
const fail = await http('POST', `/api/whatsapp-calls/${ring6.id}/accept`, { sdp: ANSWER }, ana);
check(fail.status === 400 && (await row('wacid.falha-meta')).status === 'failed', 'erro da Meta ao aceitar: ligação marcada como falha e atendente avisado');

// ---- Chamadas desligadas no canal
check((await http('PUT', `/api/whatsapp-calls/channels/${wa.id}/calling`, { enabled: false }, ana)).status === 403, 'atendente não liga/desliga chamadas');
check((await http('PUT', `/api/whatsapp-calls/channels/${wa.id}/calling`, { enabled: false }, admin)).data.enabled === false, 'administrador desliga as chamadas');
await connect('wacid.T7', '5551999990007');
await sleep(800);
check(!(await row('wacid.T7')) && metaFor('wacid.T7').map((x) => x.action).join() === 'reject', 'chamadas desligadas: ligação recusada na hora, sem tocar');
await http('PUT', `/api/whatsapp-calls/channels/${wa.id}/calling`, { enabled: true }, admin);

// O registro das ligações ("recebida", "perdida"...) é da equipe: nada disso vira mensagem para o cliente.
check(!metaCalls.some((c) => /\/messages$/.test(c.path) && /Liga[çc]|Liga\\u00e7/.test(c.body)), 'registro de ligação não é enviado ao cliente pelo WhatsApp');

// ---- Auditoria e limpeza
const acts = (await db.query(`SELECT action FROM audit_logs WHERE action LIKE 'wa_call.%'`)).rows.map((r) => r.action);
check(['wa_call.accept', 'wa_call.settings'].every((x) => acts.includes(x)), 'atendimento da ligação e mudança de configuração ficam na auditoria');
sock.close(); await db.end(); mock.close?.();
if (fails) { console.error(`\n${fails} verificação(ões) falharam`); process.exit(1); }
console.log('\nTodos os testes de ligações do WhatsApp passaram');
process.exit(0);
