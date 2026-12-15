// PABX virtual: canal de voz, URA, filas (ACD), ramais, gravação, transferência e segurança.
// Precisa do Asterisk falso (node mock-ari.mjs) e da API com ARI_URL=http://localhost:4020, ARI_PASSWORD,
// VOIP_CONFIG_DIR e VOIP_SOUNDS_DIR (tests/ci.sh já sobe assim).
import { readFileSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { createRequire } from 'node:module';
import { io } from 'socket.io-client';
const require = createRequire(new URL('../apps/api/package.json', import.meta.url));
const { Client } = require('pg');
const db = new Client({ connectionString: process.env.DATABASE_URL });
await db.connect();

const API = process.env.API_URL ?? 'http://localhost:3001';
const ARI = process.env.MOCK_ARI_URL ?? 'http://localhost:4020';
const CONF_DIR = process.env.VOIP_CONFIG_DIR;
const SOUNDS_DIR = process.env.VOIP_SOUNDS_DIR;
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
  const text = await r.text();
  let data; try { data = JSON.parse(text); } catch { data = text; }
  return { status: r.status, data };
}
const ctl = async (path, body) => (await fetch(ARI + '/control/' + path, { method: body ? 'POST' : 'GET', headers: { 'Content-Type': 'application/json' }, body: body ? JSON.stringify(body) : undefined })).json();
const ep = (userId) => `a_${userId.replace(/-/g, '')}`;
async function until(fn, label, ms = 5000, every = 60) {
  const t0 = Date.now();
  let v;
  while (Date.now() - t0 < ms) { v = await fn(); if (v) return v; await sleep(every); }
  console.log(`     (tempo esgotado esperando: ${label})`);
  return v;
}

function wav({ rate = 8000, channels = 1, bits = 16, seconds = 0.2 } = {}) {
  const data = Buffer.alloc(Math.round(rate * seconds) * channels * (bits / 8));
  const h = Buffer.alloc(44);
  h.write('RIFF', 0); h.writeUInt32LE(36 + data.length, 4); h.write('WAVE', 8); h.write('fmt ', 12);
  h.writeUInt32LE(16, 16); h.writeUInt16LE(1, 20); h.writeUInt16LE(channels, 22); h.writeUInt32LE(rate, 24);
  h.writeUInt32LE(rate * channels * bits / 8, 28); h.writeUInt16LE(channels * bits / 8, 32); h.writeUInt16LE(bits, 34);
  h.write('data', 36); h.writeUInt32LE(data.length, 40);
  return Buffer.concat([h, data]);
}
const upload = (channelId, name, buf, token) => {
  const fd = new FormData();
  fd.append('file', new Blob([buf], { type: 'audio/wav' }), `${name}.wav`);
  return http('POST', `/api/voice/channels/${channelId}/prompts/${name}`, fd, token);
};

// ---------------- Preparação ----------------
const login = async (email) => (await http('POST', '/api/auth/login', { email, password: 'SENHA-REMOVIDA' })).data;
const admin = await login('admin@teste.invalid');
const ana = await login('ana@teste.invalid');
const bruno = await login('bruno@teste.invalid');
const sup = await login('supervisor@teste.invalid');
const A = admin.accessToken;

const meStatus = async (t) => (await http('GET', '/api/voice/me', null, t)).data;
check((await until(async () => (await meStatus(A)).connected, 'API conectar no Asterisk', 20000, 500)) === true, 'API conectada ao Asterisk (ARI) e eleita para receber os eventos');
const depts = (await http('GET', '/api/departments', null, A)).data;
const D = Object.fromEntries(depts.map((d) => [d.name.split(' ')[0], d.id]));

// Canal de voz: validação contra injeção na configuração do Asterisk
const base = { type: 'voice', name: 'Telefone Central' };
check((await http('POST', '/api/channels', { ...base, settings: { trunk: { host: 'sip.op.com\n[evil]' } } }, A)).status === 400, 'servidor SIP com quebra de linha recusado');
check((await http('POST', '/api/channels', { ...base, settings: { trunk: { host: 'sip.op.com', username: 'x;transport=tls' } } }, A)).status === 400, 'usuário SIP com ";" recusado');
check((await http('POST', '/api/channels', { ...base, settings: { trunk: { host: 'sip.op.com' } }, secrets: { sipPassword: 'abc\n[t]' } }, A)).status === 400, 'senha SIP com quebra de linha recusada');
check((await http('POST', '/api/channels', { ...base, settings: { trunk: { host: 'sip.op.com' } }, secrets: { sipPassword: 'abc#comentario' } }, A)).status === 400, 'senha SIP com "#" (comentário no Asterisk) recusada');
check((await http('POST', '/api/channels', { type: 'webchat', name: 'Chat X', settings: { trunk: { host: 'sip.op.com' } } }, A)).status === 400, 'tronco SIP só em canal de voz');
check((await http('POST', '/api/channels', { ...base, settings: { trunk: { host: 'sip.op.com' } } }, ana.accessToken)).status === 403, 'atendente não cria canal de voz');
check((await http('POST', '/api/channels', { ...base, settings: { trunk: { host: 'sip.op.com' }, voice: { ivr: [{ digit: '1', departmentId: D.Comercial }, { digit: '1', departmentId: D.Suporte }] } } }, A)).status === 400, 'URA com tecla repetida recusada');

const reloadsBefore = (await ctl('state')).reloads;
const ch = await http('POST', '/api/channels', {
  ...base,
  settings: {
    trunk: { host: 'sip.operadora-teste.com.br', username: 'vision01', register: true },
    defaultDepartmentId: D.Comercial,
    voice: {
      ivr: [{ digit: '2', departmentId: D.Suporte }, { digit: '3', departmentId: D.Financeiro }, { digit: '4', departmentId: D.Comercial, priority: 5 }],
      ivrTimeoutSeconds: 2, ringSeconds: 5, wrapUpSeconds: 0, maxWaitSeconds: 600, record: true,
    },
  },
  secrets: { sipPassword: 'SenhaDoTronco.Op1' },
}, A);
check(ch.status === 201 && ch.data.type === 'voice', 'canal de voz criado');
check(ch.data.hasSipPassword === true && !JSON.stringify(ch.data).includes('SenhaDoTronco'), 'senha do tronco não volta na API');
const CH = ch.data.id;
const TRUNK = `t_${CH.replace(/-/g, '')}`;
await until(async () => (await ctl('state')).reloads > reloadsBefore, 'recarregar PJSIP');
check((await ctl('state')).reloads > reloadsBefore, 'Asterisk recarregado após criar o canal');
const conf = readFileSync(join(CONF_DIR, 'pjsip_omnidesk.conf'), 'utf8');
check(conf.includes(`[${TRUNK}]`) && conf.includes('match=sip.operadora-teste.com.br') && conf.includes('type=registration'), 'tronco e registro gerados na configuração do Asterisk');
check(conf.includes('password=SenhaDoTronco.Op1'), 'senha do tronco no arquivo do Asterisk');
check((statSync(join(CONF_DIR, 'pjsip_omnidesk.conf')).mode & 0o777) === 0o600, 'arquivo com senhas só legível pelo dono (0600)');
check(conf.includes(`[${ep(ana.user.id)}]`) && conf.includes('webrtc=yes') && conf.includes('context=omnidesk-agentes') && conf.includes('from_domain=localhost'), 'ramal WebRTC de cada atendente gerado (com domínio válido no From)');
check(!/\[evil\]/.test(conf), 'nenhuma seção injetada');
const chTrunkFix = await http('PATCH', `/api/channels/${CH}`, { secrets: { sipPassword: 'SenhaDoTronco-Op1' } }, A);
check(chTrunkFix.status === 200, 'senha do tronco trocada');
await until(async () => readFileSync(join(CONF_DIR, 'pjsip_omnidesk.conf'), 'utf8').includes('password=SenhaDoTronco-Op1'), 'arquivo regravado');
check(readFileSync(join(CONF_DIR, 'pjsip_omnidesk.conf'), 'utf8').includes('password=SenhaDoTronco-Op1'), 'configuração regravada com a senha nova');

// Áudios da URA
check((await upload(CH, 'saudacao', Buffer.from('não é wav'), A)).status === 400, 'áudio que não é WAV recusado');
const r44 = await upload(CH, 'saudacao', wav({ rate: 44100, channels: 2 }), A);
check(r44.status === 400 && /8 ?kHz|8000/.test(r44.data.message), 'WAV fora do padrão de telefonia recusado com explicação');
check((await upload(CH, 'saudacao', wav(), ana.accessToken)).status === 403, 'atendente não envia áudio da URA');
check((await upload(CH, '..%2Fetc', wav(), A)).status >= 400, 'nome de áudio inválido recusado');
for (const n of ['saudacao', 'menu', 'espera', 'sem_atendimento']) check((await upload(CH, n, wav(), A)).status === 201, `áudio "${n}" enviado`);
check(statSync(join(SOUNDS_DIR, CH, 'menu.wav')).size > 44, 'áudio gravado na pasta compartilhada com o Asterisk');

// Softphone e estado dos atendentes
const sp = await http('GET', '/api/voice/softphone', null, ana.accessToken);
check(sp.status === 200 && sp.data.username === ep(ana.user.id) && sp.data.password?.length >= 24, 'softphone recebe o ramal e a senha do próprio atendente');
check(conf.includes(`password=${sp.data.password}`), 'senha do ramal confere com o Asterisk');
const notReg = await http('PUT', '/api/voice/me/state', { status: 'available' }, ana.accessToken);
check(notReg.status === 400 && /ramal/i.test(notReg.data.message), 'sem ramal registrado não entra na fila');
for (const u of [ana, bruno, sup, admin]) await ctl('agent', { endpoint: ep(u.user.id), registered: true, mode: 'answer', delayMs: 30 });
check((await http('PUT', '/api/voice/me/state', { status: 'available' }, ana.accessToken)).data.status === 'available', 'Ana disponível no telefone');
await sleep(20);
check((await http('PUT', '/api/voice/me/state', { status: 'available' }, bruno.accessToken)).data.status === 'available', 'Bruno disponível no telefone');

const anaEvents = [];
const anaSock = io(API + '/agents', { auth: { token: ana.accessToken }, transports: ['websocket'] });
anaSock.onAny((ev, p) => anaEvents.push([ev, p]));
const supEvents = [];
const supSock = io(API + '/agents', { auth: { token: sup.accessToken }, transports: ['websocket'] });
supSock.onAny((ev, p) => supEvents.push([ev, p]));
await Promise.all([new Promise((r) => anaSock.on('connect', r)), new Promise((r) => supSock.on('connect', r))]);

// Espera pelo banco (sem gastar o limite de requisições da API); as conferências usam a API.
const lastCall = async () => (await db.query('SELECT * FROM voice_calls ORDER BY "startedAt" DESC LIMIT 1')).rows[0];
const callBy = async (id) => (await db.query('SELECT * FROM voice_calls WHERE id = $1', [id])).rows[0];
const board = async () => (await http('GET', '/api/voice/board', null, sup.accessToken)).data;
const msgs = async (convId) => (await http('GET', `/api/conversations/${convId}/messages`, null, A)).data;
async function ring(from, exten = '1130000000') {
  const { chan } = await ctl('call', { trunk: TRUNK, from, exten, name: '' });
  const call = await until(async () => { const c = await lastCall(); return c?.fromNumber === from && c.startedAt ? c : null; }, `chamada de ${from}`);
  return { chan, call };
}

// ---------------- 1. URA → fila do Suporte → atendente → gravação ----------------
const c1 = await ring('5511988887777');
check(!!c1.call, 'chamada recebida virou registro de chamada');
check((await db.query(`SELECT "channelType", phone FROM contacts WHERE id = $1`, [c1.call.contactId])).rows[0]?.phone === '5511988887777', 'contato criado pelo número de quem ligou');
let st = await ctl('state');
check(st.plays.some((p) => p.chan === c1.chan && p.media === `sound:omnidesk/${CH}/saudacao`), 'saudação tocada');
await until(async () => (await ctl('state')).plays.some((p) => p.chan === c1.chan && p.media.endsWith('/menu')), 'menu');
check((await ctl('state')).plays.some((p) => p.chan === c1.chan && p.media.endsWith('/menu')), 'menu da URA tocado');
await ctl('dtmf', { chan: c1.chan, digit: '2' });
const ans1 = await until(async () => { const c = await callBy(c1.call.id); return c?.status === 'answered' ? c : null; }, 'atendida');
check(ans1?.departmentId === D.Suporte, 'tecla 2 levou para a fila do Suporte');
check([ana.user.id, bruno.user.id].includes(ans1?.agentUserId), 'atendida por um atendente do Suporte');
st = await ctl('state');
const br1 = st.bridges.find((b) => b.channels.includes(c1.chan));
check(br1?.channels.length === 2 && !!br1.recording, 'cliente e atendente na mesma ponte, com gravação');
const agent1 = ans1.agentUserId === ana.user.id ? ana : bruno;
const conv1 = (await http('GET', `/api/conversations/${ans1.conversationId}`, null, A)).data;
check(conv1.status === 'open' && conv1.assignedUser?.id === agent1.user.id, 'conversa aberta e atribuída ao atendente');
check((await http('POST', `/api/conversations/${ans1.conversationId}/messages`, { body: 'oi' }, agent1.accessToken)).status === 400, 'não dá para mandar texto numa conversa de telefone');
if (agent1 === ana) check(anaEvents.some(([e]) => e === 'voice_ring') && anaEvents.some(([e, p]) => e === 'voice_state' && p.status === 'oncall'), 'painel da Ana recebeu o toque e o estado "em chamada"');
const agentChan = st.channels.find((c) => c.kind === 'a' && c.bridge === br1.id)?.id;
check((await http('POST', `/api/voice/calls/${ans1.id}/hangup`, {}, (agent1 === ana ? bruno : ana).accessToken)).status === 403, 'outro atendente não desliga a chamada');

// Espera (hold) com o áudio de espera
check((await http('POST', `/api/voice/calls/${ans1.id}/hold`, { on: true }, agent1.accessToken)).data.held === true, 'chamada em espera');
st = await ctl('state');
check(st.mutes.filter((m) => m.on).length >= 2 && st.plays.some((p) => p.chan === c1.chan && p.media.endsWith('/espera')), 'em espera: áudio cortado nos dois sentidos e cliente ouvindo o áudio de espera');
check((await http('POST', `/api/voice/calls/${ans1.id}/hold`, { on: false }, agent1.accessToken)).data.held === false, 'chamada retomada');

await sleep(1100);
await ctl('hangup', { chan: c1.chan });
const end1 = await until(async () => { const c = await callBy(c1.call.id); return c?.status === 'completed' && c.recordingMediaId ? c : null; }, 'encerrada com gravação');
check(end1?.status === 'completed' && end1.talkSeconds >= 1, 'chamada encerrada com duração registrada');
check(!!end1?.recordingMediaId, 'gravação salva (cifrada) e ligada à chamada');
st = await ctl('state');
check(!st.channels.some((c) => c.id === agentChan) && st.bridges.length === 0, 'perna do atendente e ponte encerradas');
check(st.stored.length === 0, 'gravação apagada do Asterisk depois de copiada');
const m1 = await msgs(ans1.conversationId);
check(m1.some((m) => m.type === 'call' && /Chamada recebida/.test(m.body)) && m1.some((m) => m.type === 'call' && /Chamada encerrada/.test(m.body)), 'linha do tempo da conversa com início e fim da chamada');
check(m1.some((m) => m.type === 'audio' && m.internal && m.mediaId), 'gravação anexada como nota interna');
const convEnd = (await http('GET', `/api/conversations/${ans1.conversationId}`, null, A)).data;
check(convEnd.status === 'closed', 'conversa encerrada no fim da chamada');
check((await http('GET', '/api/voice/me', null, agent1.accessToken)).data.status === 'available', 'atendente volta a ficar disponível (pós-atendimento 0 s)');

// ---------------- 2. URA sem tecla → setor padrão; atendente desliga ----------------
await http('PUT', '/api/voice/me/state', { status: 'paused' }, bruno.accessToken);
const c2 = await ring('5511977776666');
const ans2 = await until(async () => { const c = await callBy(c2.call.id); return c?.status === 'answered' ? c : null; }, 'URA sem tecla', 8000);
check(ans2?.departmentId === D.Comercial && ans2.agentUserId === ana.user.id, 'sem tecla: foi para o setor padrão (Comercial) e para a Ana');
st = await ctl('state');
await ctl('hangup', { chan: st.channels.find((c) => c.kind === 'a')?.id });
const end2 = await until(async () => { const c = await callBy(c2.call.id); return c?.status === 'completed' ? c : null; }, 'atendente desligou');
check(end2?.hangupCause?.startsWith('atendente desligou'), 'atendente desligou: chamada encerrada');
check(!(await ctl('state')).channels.some((c) => c.id === c2.chan), 'cliente desligado junto');

// ---------------- 3. Não atendeu → pausa e vai para o próximo ----------------
await http('PUT', '/api/voice/me/state', { status: 'paused' }, ana.accessToken);
await ctl('agent', { endpoint: ep(ana.user.id), mode: 'noanswer', noAnswerMs: 300 });
await http('PUT', '/api/voice/me/state', { status: 'available' }, ana.accessToken);
await sleep(30);
await http('PUT', '/api/voice/me/state', { status: 'available' }, bruno.accessToken);
const c3 = await ring('5511966665555');
await ctl('dtmf', { chan: c3.chan, digit: '2' });
const ans3 = await until(async () => { const c = await callBy(c3.call.id); return c?.status === 'answered' ? c : null; }, 'próximo atendente', 8000);
check(ans3?.agentUserId === bruno.user.id && ans3.missedOffers === 1, 'Ana (livre há mais tempo) não atendeu: chamada foi para o Bruno');
const anaMe = (await http('GET', '/api/voice/me', null, ana.accessToken)).data;
check(anaMe.status === 'paused' && anaMe.reason === 'Não atendeu', 'quem não atende sai da fila em pausa ("Não atendeu")');

// ---------------- 4. Transferência para outro setor ----------------
await ctl('agent', { endpoint: ep(ana.user.id), mode: 'answer' });
await http('PUT', '/api/voice/me/state', { status: 'available' }, ana.accessToken);
const tr = await http('POST', `/api/voice/calls/${ans3.id}/transfer`, { departmentId: D.Comercial }, bruno.accessToken);
check(tr.status === 201, 'Bruno transferiu a chamada para o Comercial');
const ans4 = await until(async () => { const c = await callBy(c3.call.id); return c?.status === 'answered' && c.agentUserId === ana.user.id ? c : null; }, 'transferida');
check(ans4?.transfers === 1 && ans4.departmentId === D.Comercial, 'chamada transferida atendida pela Ana no Comercial');
check((await http('GET', '/api/voice/me', null, bruno.accessToken)).data.status === 'available', 'Bruno liberado depois de transferir');
await ctl('hangup', { chan: c3.chan });
await until(async () => (await callBy(c3.call.id))?.status === 'completed', 'fim');
await until(async () => (await db.query(`SELECT count(*)::int AS n FROM messages WHERE "conversationId" = $1 AND type = 'audio'`, [ans4.conversationId])).rows[0].n === 2, 'duas gravações');
check((await msgs(ans4.conversationId)).filter((m) => m.type === 'audio').length === 2, 'uma gravação para cada trecho da chamada transferida');
check((await msgs(ans4.conversationId)).some((m) => /transferiu a chamada/.test(m.body)), 'transferência registrada na conversa');

// ---------------- 5. Recusou → pausa "Recusou chamada" ----------------
await ctl('agent', { endpoint: ep(bruno.user.id), mode: 'reject' });
await http('PUT', '/api/voice/me/state', { status: 'paused' }, ana.accessToken);
const c5 = await ring('5511955554444');
await ctl('dtmf', { chan: c5.chan, digit: '2' });
await until(async () => (await meStatus(bruno.accessToken)).status === 'paused', 'recusa', 5000, 300);
check((await http('GET', '/api/voice/me', null, bruno.accessToken)).data.reason === 'Recusou chamada', 'recusou: atendente em pausa "Recusou chamada"');
check((await callBy(c5.call.id))?.status === 'queued', 'chamada recusada volta para a fila');

// ---------------- 6. Abandono na fila ----------------
await ctl('hangup', { chan: c5.chan });
const end5 = await until(async () => { const c = await callBy(c5.call.id); return c?.status === 'abandoned' ? c : null; }, 'abandono');
check(end5?.status === 'abandoned' && end5.waitSeconds !== null, 'cliente desligou na fila: abandono com tempo de espera');

// ---------------- 7. Prioridade e habilidade ----------------
await ctl('agent', { endpoint: ep(bruno.user.id), mode: 'answer' });
const c7a = await ring('5511944443333');                 // Comercial, prioridade 0 (sem tecla)
await until(async () => (await callBy(c7a.call.id))?.status === 'queued', 'fila', 8000);
const c7b = await ring('5511933332222');
await ctl('dtmf', { chan: c7b.chan, digit: '4' });        // Comercial, prioridade 5, chegou depois
await until(async () => (await callBy(c7b.call.id))?.status === 'queued', 'fila');
const b7 = await board();
check(b7.queues.find((q) => q.departmentId === D.Comercial)?.waiting === 2, 'painel: 2 chamadas esperando no Comercial');
await http('PUT', '/api/voice/me/state', { status: 'available' }, ana.accessToken);
const first = await until(async () => { const [a, b] = [await callBy(c7a.call.id), await callBy(c7b.call.id)]; return a.status === 'answered' ? 'a' : b.status === 'answered' ? 'b' : null; }, 'prioridade');
check(first === 'b', 'chamada de prioridade maior atendida antes, mesmo tendo chegado depois');
await ctl('hangup', { chan: c7b.chan });
check((await until(async () => (await callBy(c7a.call.id))?.status === 'answered', 'segunda')) === true, 'atendente que desligou recebe na hora a próxima chamada da fila');
await ctl('hangup', { chan: c7a.chan });
await until(async () => (await callBy(c7a.call.id))?.status === 'completed', 'fim');

// Habilidade: Bruno 9, Ana 2 no Suporte → Bruno atende mesmo a Ana estando livre há mais tempo
check((await http('PUT', `/api/voice/departments/${D.Suporte}/skills`, { userId: bruno.user.id, skill: 9 }, A)).status === 200, 'habilidade do Bruno no Suporte: 9');
check((await http('PUT', `/api/voice/departments/${D.Suporte}/skills`, { userId: ana.user.id, skill: 2 }, A)).status === 200, 'habilidade da Ana no Suporte: 2');
check((await http('PUT', `/api/voice/departments/${D.Financeiro}/skills`, { userId: ana.user.id, skill: 5 }, A)).status === 404, 'habilidade só para quem é do setor');
await http('PUT', '/api/voice/me/state', { status: 'paused' }, bruno.accessToken);
await http('PUT', '/api/voice/me/state', { status: 'available' }, bruno.accessToken);
const c8 = await ring('5511922221111');
await ctl('dtmf', { chan: c8.chan, digit: '2' });
const ans8 = await until(async () => { const c = await callBy(c8.call.id); return c?.status === 'answered' ? c : null; }, 'habilidade');
check(ans8?.agentUserId === bruno.user.id, 'maior habilidade na fila atende primeiro');
await ctl('hangup', { chan: c8.chan });
await until(async () => (await callBy(c8.call.id))?.status === 'completed', 'fim');

// ---------------- 8. Segurança e casos de borda ----------------
const before = (await http('GET', '/api/voice/calls?limit=500', null, A)).data.length;
await ctl('hangup-h', { trunk: TRUNK });
const { chan: strange } = await ctl('call', { trunk: 't_00000000000000000000000000000000', from: '5511900000000', exten: '1' });
await sleep(400);
check((await http('GET', '/api/voice/calls?limit=500', null, A)).data.length === before, 'extensão "h" e tronco desconhecido não viram chamada');
check(!(await ctl('state')).channels.some((c) => c.id === strange), 'chamada de tronco desconhecido derrubada');
check((await http('GET', '/api/voice/board', null, ana.accessToken)).status === 403, 'atendente não abre o painel do supervisor');
const anaHist = (await http('GET', '/api/voice/calls', null, ana.accessToken)).data;
check(anaHist.length > 0 && anaHist.every((c) => c.agentUserId === ana.user.id), 'atendente vê só o histórico das próprias chamadas');
check((await http('PUT', `/api/voice/agents/${ana.user.id}/state`, { status: 'paused' }, sup.accessToken)).status === 200, 'supervisor pausa um atendente');
check((await http('GET', '/api/voice/me', null, ana.accessToken)).data.reason?.startsWith('Pausado por'), 'motivo da pausa mostra quem pausou');
check((await ctl('state')).unauthorized === 0, 'API sempre autenticada no Asterisk');

// Eventos perdidos (API sem conexão com o Asterisk): ao reconectar, a central confere e encerra o que caiu.
await http('PUT', '/api/voice/me/state', { status: 'available' }, ana.accessToken);
const c9 = await ring('5511911110000');
await ctl('dtmf', { chan: c9.chan, digit: '4' });
await until(async () => (await callBy(c9.call.id))?.status === 'answered', 'atendida');
await ctl('drop-socket', {});
await ctl('hangup', { chan: c9.chan });
const end9 = await until(async () => { const c = await callBy(c9.call.id); return c?.status === 'completed' ? c : null; }, 'reconciliação', 10000);
check(end9?.hangupCause === 'canal encerrado enquanto a central estava fora', 'reconectou ao Asterisk e encerrou a chamada que caiu sem aviso');
check((await until(async () => (await meStatus(ana.accessToken)).status === 'available', 'Ana livre', 5000, 300)) === true, 'atendente liberado depois da reconciliação');

// Painel do supervisor
const fb = await board();
check(fb.today.received >= 8 && fb.today.answered >= 6 && fb.today.abandoned >= 1, `painel: ${fb.today.received} recebidas, ${fb.today.answered} atendidas, ${fb.today.abandoned} abandonadas`);
check(typeof fb.today.serviceLevel === 'number' && fb.agents.length >= 2, `painel: nível de serviço ${fb.today.serviceLevel}% e atendentes listados`);
check(supEvents.some(([e]) => e === 'voice_board'), 'supervisor recebe o painel ao vivo pelo socket');

// ---------------- 9. Espera máxima → transbordo ----------------
await http('PATCH', `/api/channels/${CH}`, { settings: { voice: { ivr: [{ digit: '2', departmentId: D.Suporte }], ivrTimeoutSeconds: 2, ringSeconds: 5, wrapUpSeconds: 0, maxWaitSeconds: 15, overflowDepartmentId: D.Financeiro, record: false } } }, A);
await http('PUT', '/api/voice/me/state', { status: 'paused' }, ana.accessToken);
await http('PUT', '/api/voice/me/state', { status: 'available' }, bruno.accessToken); // Bruno é do Financeiro e do Suporte
await http('PUT', '/api/voice/me/state', { status: 'paused' }, bruno.accessToken);
const c10 = await ring('5511900001111');
await until(async () => (await callBy(c10.call.id))?.status === 'queued', 'fila');
await http('PUT', '/api/voice/me/state', { status: 'available' }, bruno.accessToken);
await sleep(300);
check((await callBy(c10.call.id))?.status === 'queued', 'Bruno não é do Comercial: chamada segue esperando');
const ans10 = await until(async () => { const c = await callBy(c10.call.id); return c?.status === 'answered' ? c : null; }, 'transbordo', 22000);
check(ans10?.departmentId === D.Financeiro && ans10.agentUserId === bruno.user.id, 'espera máxima: transbordo para o Financeiro e atendida');
await ctl('hangup', { chan: c10.chan });
await until(async () => (await callBy(c10.call.id))?.status === 'completed', 'fim');
check(!(await callBy(c10.call.id))?.recordingMediaId, 'gravação desligada no canal: chamada sem gravação');

anaSock.close();
supSock.close();
await db.end();
console.log(fails ? `\n${fails} FALHA(S)` : '\nPABX: todos os testes passaram.');
process.exit(fails ? 1 : 0);
