// PABX virtual: canal de voz, URA, filas (ACD), ramais, gravação, transferência e segurança.
// Precisa do Asterisk falso (node mock-ari.mjs) e da API com ARI_URL=http://localhost:4020, ARI_PASSWORD,
// VOIP_CONFIG_DIR e VOIP_SOUNDS_DIR (tests/ci.sh já sobe assim).
import { readFileSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { createRequire } from 'node:module';
import { io } from 'socket.io-client';
import { startMock } from './mock-servers.mjs';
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
const login = async (email) => (await http('POST', '/api/auth/login', { email, password: process.env.SEED_PASSWORD })).data;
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
check(conf.includes(`[${ep(ana.user.id)}]`) && conf.includes('webrtc=yes') && /context=omnidesk-ramais-[0-9a-f]{32}/.test(conf) && conf.includes('from_domain=localhost'), 'ramal WebRTC de cada atendente gerado (com domínio válido no From)');
check(!/\[evil\]/.test(conf), 'nenhuma seção injetada');
const chTrunkFix = await http('PATCH', `/api/channels/${CH}`, { secrets: { sipPassword: 'SenhaDoTronco-Op1' } }, A);
check(chTrunkFix.status === 200, 'senha do tronco trocada');
await until(async () => readFileSync(join(CONF_DIR, 'pjsip_omnidesk.conf'), 'utf8').includes('password=SenhaDoTronco-Op1'), 'arquivo regravado');
check(readFileSync(join(CONF_DIR, 'pjsip_omnidesk.conf'), 'utf8').includes('password=SenhaDoTronco-Op1'), 'configuração regravada com a senha nova');

// Áudios da URA
check((await upload(CH, 'saudacao', Buffer.from('não é wav'), A)).status === 400, 'áudio que não é WAV recusado');
const r44 = await upload(CH, 'saudacao', wav({ rate: 44100, channels: 2 }), A);
const saved44 = readFileSync(join(SOUNDS_DIR, CH, 'saudacao.wav'));
check(r44.status === 201 && saved44.readUInt32LE(24) === 8000 && saved44.readUInt16LE(22) === 1, 'WAV de estúdio (44,1 kHz estéreo) aceito e convertido para telefonia (8 kHz mono)');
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

// IA (Claude simulado) e transcrição (Whisper simulado na porta 4010): a gravação vira texto, resumo e avaliação.
const aiMock = await startMock(4010);
await http('PUT', '/api/settings/ai', {
  enabled: true, provider: 'anthropic', model: 'claude-opus-5-5', assistantName: 'Lia', instructions: '', autoClassify: false, autoSummary: true,
  maskSensitive: true, monthlyTokenLimit: 0, autoReview: true, apiKey: 'sk-ant-teste',
}, A);
await http('PUT', '/api/settings/transcription', {
  enabled: true, provider: 'local', model: 'whisper-large-v3', baseUrl: 'http://localhost:4010/openai/v1', language: 'pt', autoAudio: true, autoCalls: true, monthlyMinutes: 0,
}, A);

// ---------------- 1. URA → fila do Suporte → atendente → gravação ----------------
const c1 = await ring('5511988887777');
check(!!c1.call, 'chamada recebida virou registro de chamada');
check((await db.query(`SELECT "channelType", phone FROM contacts WHERE id = $1`, [c1.call.contactId])).rows[0]?.phone === '5511988887777', 'contato criado pelo número de quem ligou');
let st = await ctl('state');
check(st.plays.some((p) => p.chan === c1.chan && p.media === `sound:omnidesk/${CH}/saudacao`), 'saudação tocada');
await until(async () => (await ctl('state')).plays.some((p) => p.chan === c1.chan && p.media.endsWith('/menu')), 'menu');
check((await ctl('state')).plays.some((p) => p.chan === c1.chan && p.media.endsWith('/menu')), 'menu da URA tocado');
const heard = (await ctl('state')).plays.filter((p) => p.chan === c1.chan).map((p) => p.media.split('/').slice(-2).join('/'));
check(heard.join(' ') === `${CH}/saudacao _padrao/gravacao ${CH}/menu`, `linha que grava: saudação, aviso de gravação e menu (${heard.join(' ')})`);
const std = readFileSync(join(SOUNDS_DIR, '_padrao', 'gravacao.wav'));
check(std.readUInt32LE(24) === 8000 && std.readUInt16LE(22) === 1 && std.length > 16000, 'aviso padrão instalado em 8 kHz mono na pasta do Asterisk');
await ctl('dtmf', { chan: c1.chan, digit: '2' });
const ans1 = await until(async () => { const c = await callBy(c1.call.id); return c?.status === 'answered' ? c : null; }, 'atendida');
check(ans1?.departmentId === D.Suporte, 'tecla 2 levou para a fila do Suporte');
check([ana.user.id, bruno.user.id].includes(ans1?.agentUserId), 'atendida por um atendente do Suporte');
st = await ctl('state');
const br1 = st.bridges.find((b) => b.channels.includes(c1.chan));
check(br1?.channels.length === 2 && !!br1.recording, 'cliente e atendente na mesma ponte, com gravação');
// Ponte que já nasce em mixagem: a troca de modo no meio da chamada deixava ligações mudas (ver asterisk.test).
check(br1?.type === 'mixing,video_sfu', `ponte da conversa fixa no modo de mixagem (${br1?.type})`);
const agent1 = ans1.agentUserId === ana.user.id ? ana : bruno;
const conv1 = (await http('GET', `/api/conversations/${ans1.conversationId}`, null, A)).data;
check(conv1.status === 'open' && conv1.assignedUser?.id === agent1.user.id, 'conversa aberta e atribuída ao atendente');
check((await http('POST', `/api/conversations/${ans1.conversationId}/messages`, { body: 'oi' }, agent1.accessToken)).status === 400, 'não dá para mandar texto numa conversa de telefone');
if (agent1 === ana) {
  // O evento pelo socket pode chegar alguns milissegundos depois da chamada ser marcada como atendida.
  const got = () => anaEvents.some(([e]) => e === 'voice_ring') && anaEvents.some(([e, p]) => e === 'voice_state' && p.status === 'oncall');
  await until(async () => got() || null, 'eventos da Ana', 3000, 50);
  check(got(), 'painel da Ana recebeu o toque e o estado "em chamada"');
}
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
// Só sai do Asterisk depois que a gravação e a mensagem estão salvas: pode levar um instante a mais.
check(!!(await until(async () => (await ctl('state')).stored.length === 0, 'gravação apagada')), 'gravação apagada do Asterisk depois de copiada');
const m1 = await msgs(ans1.conversationId);
check(m1.some((m) => m.type === 'call' && /Chamada recebida/.test(m.body)) && m1.some((m) => m.type === 'call' && /Chamada encerrada/.test(m.body)), 'linha do tempo da conversa com início e fim da chamada');
check(m1.some((m) => m.type === 'audio' && m.internal && m.mediaId), 'gravação anexada como nota interna');
const recTr = await until(async () => (await msgs(ans1.conversationId)).find((m) => m.type === 'audio' && m.media?.transcript?.status === 'done') ?? null, 'transcrição da gravação', 8000, 200);
check(!!recTr && /Áudio de teste com \d+ bytes/.test(recTr.media.transcript.text), 'gravação da ligação transcrita automaticamente');
const recMedia = recTr?.media;
check(recMedia?.mimeType === 'audio/ogg' && /^gravacao-.+\.ogg$/.test(recMedia.fileName) && recMedia.size < 1644 / 4, `gravação guardada compactada (${recMedia?.size} bytes; o original tinha 1644)`);
check(Number(/com (\d+) bytes/.exec(recTr?.media.transcript.text ?? '')?.[1]) > 3000, 'servidor de transcrição local recebe o áudio aberto em WAV');
const recSum = await until(async () => (await http('GET', `/api/conversations/${ans1.conversationId}`, null, A)).data?.aiInsights?.summary ?? null, 'resumo da ligação', 8000, 400);
check(!!recSum, 'ligação resumida pela IA a partir da transcrição');
const recRev = await until(async () => (await db.query('SELECT score FROM conversation_reviews WHERE "conversationId" = $1', [ans1.conversationId])).rows[0] ?? null, 'avaliação da ligação', 8000, 200);
check(!!recRev, 'atendente avaliado pela IA a partir da ligação transcrita');
const S3 = process.env.MEDIA_S3_ENDPOINT;
if (S3) {
  const rec1 = (await db.query('SELECT "storageKey" FROM media WHERE id = $1', [end1.recordingMediaId])).rows[0];
  const objs = (await (await fetch(`${S3}/_control/objects`)).json());
  const obj1 = objs.objects.find((o) => rec1 && `/${process.env.MEDIA_S3_BUCKET}/omnidesk/${rec1.storageKey.slice(3)}` === o.key);
  check(rec1?.storageKey.startsWith('s3:') && !!obj1 && objs.rejected === 0, 'gravação guardada no armazenamento externo (S3), com assinatura válida');
  check(obj1?.head !== 'RIFF', 'no armazenamento externo o áudio fica cifrado (ilegível sem a chave)');
  const recMsg = m1.find((m) => m.type === 'audio' && m.mediaId);
  const url = recMsg?.media?.url;
  const dl = url ? await fetch(API + url) : null;
  const dlBuf = dl ? Buffer.from(await dl.arrayBuffer()) : Buffer.alloc(0);
  check(dl?.status === 200 && dlBuf.subarray(0, 4).toString('latin1') === 'OggS', 'gravação toca no painel (baixada do S3 e decifrada)');
  // O tocador pede trechos para pular no áudio (e o Safari só toca assim).
  const parte = async (range) => { const r = await fetch(API + url, { headers: { Range: range } }); return { status: r.status, faixa: r.headers.get('content-range'), corpo: Buffer.from(await r.arrayBuffer()) }; };
  const n = dlBuf.length, meio = await parte('bytes=10-49'), fim = await parte('bytes=-20'), resto = await parte('bytes=100-');
  check(dl.headers.get('accept-ranges') === 'bytes' && meio.status === 206 && meio.faixa === `bytes 10-49/${n}` && meio.corpo.equals(dlBuf.subarray(10, 50)), 'dá para pedir só um trecho da gravação');
  check(fim.status === 206 && fim.corpo.equals(dlBuf.subarray(n - 20)) && resto.status === 206 && resto.corpo.equals(dlBuf.subarray(100)), 'o final e "daqui em diante" também');
  check((await parte(`bytes=${n}-`)).status === 416 && (await parte('bytes=abc')).status === 200, 'trecho fora do arquivo é recusado; pedido sem sentido recebe o arquivo inteiro');
}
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

// ---------------- 10. Ligação de saída (clicar para ligar) e proteção contra fraude ----------------
const conv10 = c10.call.conversationId;
const raw = async (method, path, body, token) => {
  // Sem repetir em 429: aqui o 429 é a resposta esperada (limite de ligações).
  const r = await fetch(API + path, { method, headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` }, body: body ? JSON.stringify(body) : undefined });
  return { status: r.status, data: await r.json().catch(() => null) };
};
const off = await raw('POST', '/api/voice/calls/outbound', { conversationId: conv10 }, bruno.accessToken);
check(off.status === 403 && /desligadas/.test(off.data?.message ?? ''), 'ligação de saída desligada por padrão');
const voice10 = { ivr: [{ digit: '2', departmentId: D.Suporte }], ivrTimeoutSeconds: 2, ringSeconds: 5, wrapUpSeconds: 0, maxWaitSeconds: 600, record: true, slaSeconds: 30 };
check((await http('PATCH', `/api/channels/${CH}`, { settings: { voice: { ...voice10, outbound: { enabled: true, dialFormat: 'csp' } } } }, A)).status === 400, 'formato com operadora (CSP) exige o código da operadora');
check((await http('PATCH', `/api/channels/${CH}`, { settings: { voice: { ...voice10, outbound: { enabled: true, maxPerAgentHour: 3 } } } }, A)).status === 200, 'ligações de saída liberadas no canal');
const chAfter = (await http('GET', `/api/channels`, null, A)).data.find((c) => c.id === CH);
check(chAfter?.settings?.trunk?.host === 'sip.operadora-teste.com.br' && chAfter.settings.voice?.ivr?.length === 1, 'salvar só parte das configurações não apaga a operadora nem a URA');
check((await http('PATCH', `/api/channels/${CH}`, { settings: { voice: { outbound: { enabled: true, maxPerAgentHour: 3 } } } }, A)).status === 200 && (await http('GET', `/api/channels`, null, A)).data.find((c) => c.id === CH)?.settings?.voice?.ivr?.length === 1, 'salvar só as regras de saída mantém a URA');
await ctl('config', { customer: { mode: 'answer', delayMs: 60 } });

const o1 = await raw('POST', '/api/voice/calls/outbound', { conversationId: conv10 }, bruno.accessToken);
if (o1.status !== 201) console.log('     ', o1.status, JSON.stringify(o1.data));
check(o1.status === 201 && o1.data?.number === '+5511900001111', 'atendente liga para o contato da conversa com um clique');
const ans11 = await until(async () => { const c = await callBy(o1.data?.callId); return c?.status === 'answered' ? c : null; }, 'cliente atendeu');
check(ans11?.direction === 'out' && ans11.agentUserId === bruno.user.id && ans11.toNumber === '+5511900001111', 'ligação registrada como saída do Bruno');
let st10 = await ctl('state');
const dial1 = st10.dials.find((d) => d.callId === o1.data?.callId);
check(dial1?.number === '11900001111' && dial1.trunk === TRUNK, 'discado pelo tronco da operadora no formato DDD + número');
const agentLeg = st10.originates.find((o) => o.callId === o1.data?.callId);
check(agentLeg?.endpoint === ep(bruno.user.id), 'primeiro toca o ramal do próprio atendente');
const br11 = st10.bridges.find((b) => b.channels.includes(dial1?.id));
check(br11?.channels.length === 2 && !!br11.recording, 'atendente e cliente na mesma ponte, com gravação');
check(st10.plays.some((p) => p.bridge === br11?.id && p.media === 'sound:omnidesk/_padrao/gravacao'), 'ligação de saída: quem atende ouve o aviso de gravação');
check((await meStatus(bruno.accessToken)).status === 'oncall', 'atendente em ligação');
check((await raw('POST', '/api/voice/calls/outbound', { conversationId: conv10 }, bruno.accessToken)).status === 409, 'não liga de novo no meio de uma ligação');

// Limite de linhas do tronco: com 1 linha ocupada, a chamada recebida é recusada (não entra na central).
check((await http('PATCH', `/api/channels/${CH}`, { settings: { trunk: { host: 'sip.operadora-teste.com.br', username: 'vision01', register: true, maxCalls: 1 } } }, A)).status === 200, 'limite de 1 linha no tronco');
const beforeMax = (await db.query('SELECT count(*)::int AS n FROM voice_calls')).rows[0].n;
const { chan: over } = await ctl('call', { trunk: TRUNK, from: '5511977776666', exten: '1130000000', name: '' });
await sleep(400);
check((await db.query('SELECT count(*)::int AS n FROM voice_calls')).rows[0].n === beforeMax && !(await ctl('state')).channels.some((c) => c.id === over), 'tronco no limite: chamada excedente recusada');
await http('PATCH', `/api/channels/${CH}`, { settings: { trunk: { host: 'sip.operadora-teste.com.br', username: 'vision01', register: true } } }, A);

await ctl('hangup', { chan: dial1.id });
const end11 = await until(async () => { const c = await callBy(o1.data?.callId); return c?.status === 'completed' && c.recordingMediaId ? c : null; }, 'fim com gravação', 6000);
check(!!end11?.recordingMediaId && end11.talkSeconds !== null, 'ligação encerrada, com duração e gravação na conversa');
const m11 = await msgs(ans11.conversationId);
check(m11.some((m) => /Ligação para \+5511900001111/.test(m.body ?? '')) && m11.some((m) => /Ligação encerrada/.test(m.body ?? '')), 'histórico da ligação na conversa');
check((await until(async () => (await meStatus(bruno.accessToken)).status === 'available', 'Bruno livre')) === true, 'atendente volta a ficar livre');

// Cliente ocupado: ligação não completada, atendente volta para onde estava.
await ctl('config', { customer: { mode: 'busy', delayMs: 40 } });
const o2 = await raw('POST', '/api/voice/calls/outbound', { conversationId: conv10 }, bruno.accessToken);
const f2 = await until(async () => { const c = await callBy(o2.data?.callId); return c?.status === 'failed' ? c : null; }, 'ocupado');
check(f2?.hangupCause === 'ocupado', 'cliente ocupado: ligação não completada com o motivo');
check((await until(async () => (await meStatus(bruno.accessToken)).status === 'available', 'Bruno livre')) === true, 'atendente volta a ficar livre depois de ligação não completada');
await ctl('config', { customer: {} }); // o simulador é o mesmo para os testes seguintes

// Atendente recusa no próprio ramal.
await ctl('agent', { endpoint: ep(bruno.user.id), registered: true, mode: 'reject', delayMs: 30 });
const o3 = await raw('POST', '/api/voice/calls/outbound', { conversationId: conv10 }, bruno.accessToken);
const f3 = await until(async () => { const c = await callBy(o3.data?.callId); return c?.status === 'failed' ? c : null; }, 'recusou');
check(f3?.hangupCause === 'atendente recusou', 'atendente recusou no ramal: ligação cancelada');
await ctl('agent', { endpoint: ep(bruno.user.id), registered: true, mode: 'answer', delayMs: 30 });
await until(async () => (await meStatus(bruno.accessToken)).status === 'available', 'Bruno livre');

// Limites e regras contra fraude
const lim = await raw('POST', '/api/voice/calls/outbound', { conversationId: conv10 }, bruno.accessToken);
check(lim.status === 429 && /3 ligações por hora/.test(lim.data?.message ?? ''), 'limite de ligações por hora do atendente');
check((await raw('POST', '/api/voice/calls/outbound', { number: '11 98888-7777' }, ana.accessToken)).status === 403, 'atendente não digita número livre (só supervisor, por padrão)');
const intl = await raw('POST', '/api/voice/calls/outbound', { number: '+1 212 555 0100' }, sup.accessToken);
check(intl.status === 403 && /internacionais/i.test(intl.data?.message ?? ''), 'ligação internacional bloqueada por padrão');
check((await raw('POST', '/api/voice/calls/outbound', { number: '0900 123 4567' }, sup.accessToken)).status >= 400, 'número 0900 (tarifado) bloqueado');
check((await raw('POST', '/api/voice/calls/outbound', { number: '123' }, sup.accessToken)).status === 400, 'número curto recusado');
const blockedAudit = (await db.query(`SELECT count(*)::int AS n FROM audit_logs WHERE action = 'voice.outbound_blocked'`)).rows[0].n;
check(blockedAudit >= 2, 'tentativas bloqueadas ficam na auditoria');

// Relatório de telefonia
const today = new Intl.DateTimeFormat('en-CA', { timeZone: 'America/Sao_Paulo' }).format(new Date());
const rep = await http('GET', `/api/voice/reports?from=${today}&to=${today}`, null, sup.accessToken);
check(rep.status === 200 && rep.data.total.received >= 8 && rep.data.total.outbound >= 3 && rep.data.total.outboundConnected >= 1, `relatório do dia: ${rep.data.total?.received} recebidas, ${rep.data.total?.outbound} de saída`);
check(rep.data.slaSeconds === 30 && typeof rep.data.total.serviceLevel === 'number' && rep.data.byAgent.some((a) => a.userId === bruno.user.id) && rep.data.byHour.length >= 1, 'relatório com nível de serviço no prazo do canal, por atendente e por hora');
check((await http('GET', `/api/voice/reports?from=${today}&to=${today}`, null, ana.accessToken)).status === 403, 'atendente não abre o relatório');
check((await http('GET', `/api/voice/reports?from=2026-01-01&to=2028-01-01`, null, sup.accessToken)).status === 400, 'período maior que 1 ano recusado');
const csv = await fetch(`${API}/api/voice/reports.csv?from=${today}&to=${today}`, { headers: { Authorization: `Bearer ${sup.accessToken}` } });
const csvText = await csv.text();
check(csv.status === 200 && /text\/csv/.test(csv.headers.get('content-type') ?? '') && csvText.includes('recebidas,atendidas') && csvText.includes('atendente,'), 'relatório em planilha (CSV)');
check((await board()).today.outbound >= 3, 'painel mostra as ligações de saída do dia');

// ---------------- 11. Prazo de guarda das gravações ----------------
check((await http('PATCH', `/api/channels/${CH}`, { settings: { voice: { recordingRetentionDays: 1 } } }, A)).status === 200, 'prazo de guarda de 1 dia');
const recOld = (await db.query('SELECT "recordingMediaId" FROM voice_calls WHERE id = $1', [c1.call.id])).rows[0].recordingMediaId;
const keyOld = (await db.query('SELECT "storageKey" FROM media WHERE id = $1', [recOld])).rows[0]?.storageKey;
await db.query(`UPDATE voice_calls SET "startedAt" = now() - interval '3 days' WHERE id = $1`, [c1.call.id]);
const purged = await until(async () => !(await callBy(c1.call.id)).recordingMediaId, 'apagar gravação antiga', 8000, 300);
check(purged === true, 'gravação mais antiga que o prazo apagada');
check((await db.query('SELECT count(*)::int AS n FROM media WHERE id = $1', [recOld])).rows[0].n === 0, 'arquivo da gravação removido');
if (S3 && keyOld) {
  const left = (await (await fetch(`${S3}/_control/objects`)).json()).objects;
  check(!left.some((o) => o.key.endsWith(keyOld.slice(3))), 'apagada também do armazenamento externo');
}
const mPurged = await msgs(c1.call.conversationId);
check(mPurged.some((m) => /Gravação apagada: prazo de guarda/.test(m.body ?? '')) && !mPurged.some((m) => m.type === 'audio' && m.mediaId), 'conversa mostra que a gravação foi apagada pelo prazo');
check(!!(await callBy(o1.data?.callId)).recordingMediaId, 'gravações dentro do prazo continuam');
check((await callBy(c1.call.id)).status === 'completed', 'registro da chamada continua (só o áudio sai)');

// ---------------- 12. Ligação entre ramais (gravada e arquivada) ----------------
const exts = (await http('GET', '/api/voice/extensions', null, ana.accessToken)).data;
const extBruno = exts.find((e) => e.userId === bruno.user.id)?.number;
const dialplan = readFileSync(join(CONF_DIR, 'extensions_omnidesk.conf'), 'utf8');
check(!!extBruno && dialplan.includes(`exten => ${extBruno},1,Stasis(omnidesk,int,${extBruno})`) && !/Dial\(/.test(dialplan), 'ramal → ramal passa pela central (não disca direto)');
check(conf.includes('allow=g722,alaw,ulaw') && !conf.includes('allow=opus'), 'ramais com áudio em banda larga (G.722); Opus só com o módulo carregado');
check((await ctl('state')).variables.some((v) => v.variable === 'JITTERBUFFER(adaptive)'), 'buffer de variação (jitter) ligado nas chamadas');
await until(async () => (await meStatus(bruno.accessToken)).status === 'available', 'Bruno livre');
const d1 = await ctl('dial-extension', { endpoint: ep(ana.user.id), exten: extBruno });
const intList = async (t) => (await http('GET', '/api/voice/internal-calls', null, t)).data;
const ic = await until(async () => (await intList(ana.accessToken)).find((x) => x.toUserId === bruno.user.id && x.status === 'answered') ?? null, 'ligação interna atendida');
check(!!ic?.fromName && !!ic?.toName && ic.toExt === extBruno, 'ligação interna atendida e registrada com os nomes');
const stInt = await ctl('state');
check(stInt.bridges.some((b) => b.channels.length === 2 && b.recording?.startsWith('omni_i_')), 'ligação interna sendo gravada (ponte com os dois ramais)');
check((await meStatus(bruno.accessToken)).status === 'paused', 'quem está em ligação interna não recebe cliente da fila');
await ctl('dial-extension', { endpoint: ep(sup.user.id), exten: extBruno });
const busyRow = await until(async () => (await db.query(`SELECT status FROM voice_internal_calls WHERE "fromUserId" = $1 AND status = 'busy'`, [sup.user.id])).rows[0] ?? null, 'ocupado');
check(busyRow?.status === 'busy', 'ramal em ligação interna dá ocupado para um terceiro');
await sleep(300);
await ctl('config', { noRecordingEvent: true });
await ctl('hangup', { chan: d1.chan });
const icDone = await until(async () => (await intList(bruno.accessToken)).find((x) => x.id === ic?.id && x.status === 'completed' && x.recording) ?? null, 'gravação arquivada', 2000, 100);
check(!!icDone && icDone.talkSeconds !== null, 'ligação interna encerrada e arquivada no histórico de quem recebeu, mesmo sem o aviso do Asterisk');
await ctl('config', { noRecordingEvent: false });
const recRes = icDone ? await fetch(API + icDone.recording.url) : null;
const recBuf = recRes ? Buffer.from(await recRes.arrayBuffer()) : Buffer.alloc(0);
check(recRes?.status === 200 && recBuf.subarray(0, 4).toString() === 'OggS', 'gravação da ligação interna pode ser ouvida (link assinado), também compactada');
const recKey = icDone ? (await db.query('SELECT "storageKey" FROM media WHERE id = (SELECT "recordingMediaId" FROM voice_internal_calls WHERE id = $1)', [icDone.id])).rows[0]?.storageKey : null;
check(!!recKey, 'gravação guardada como anexo cifrado');
check((await until(async () => (await meStatus(bruno.accessToken)).status === 'available', 'Bruno volta')) === true, 'depois da ligação interna o atendente volta para a fila');
check((await intList(sup.accessToken)).some((x) => x.id === icDone?.id), 'supervisor vê as ligações internas');
const d3 = await ctl('dial-extension', { endpoint: ep(ana.user.id), exten: '9999' });
check((await until(async () => ((await ctl('state')).channels.some((c) => c.id === d3.chan) ? null : true), 'número inexistente')) === true, 'ramal inexistente: chamada recusada');

// ---------------- Identificação do cliente na URA (CPF/CNPJ pelo teclado) ----------------
check((await upload(CH, 'documento', wav(), A)).status === 201, 'áudio "documento" enviado');
check((await http('PATCH', `/api/channels/${CH}`, { settings: { voice: { identifyDocument: true } } }, A)).status === 200, 'URA passa a pedir o documento');
const cli = (await http('POST', '/api/customers', { name: 'Cliente da URA', document: '529.982.247-25', phone: '11 97654-3210' }, A)).data;
const notesOf = async (convId) => (await msgs(convId)).filter((m) => m.senderType === 'system').map((m) => m.body);
const pid = await ring('5521912340000');
await until(async () => (await ctl('state')).plays.some((p) => p.chan === pid.chan && p.media.endsWith('/documento')), 'pedido do documento');
check((await ctl('state')).plays.some((p) => p.chan === pid.chan && p.media.endsWith('/documento')), 'número desconhecido: URA pede o documento');
check(!(await ctl('state')).plays.some((p) => p.chan === pid.chan && p.media.endsWith('/menu')), 'menu só depois do documento');
for (const d of '52998224725#') await ctl('dtmf', { chan: pid.chan, digit: d });
await until(async () => (await ctl('state')).plays.some((p) => p.chan === pid.chan && p.media.endsWith('/menu')), 'menu após documento');
check((await ctl('state')).plays.some((p) => p.chan === pid.chan && p.media.endsWith('/menu')), 'depois do documento segue para o menu');
const linked = (await db.query('SELECT "customerId" FROM contacts WHERE id = $1', [pid.call.contactId])).rows[0]?.customerId;
check(linked === null, 'documento digitado não vincula sozinho (saber o CPF não prova quem ligou)');
check((await notesOf(pid.call.conversationId)).some((b) => b.includes('é do cadastro de Cliente da URA')), 'o atendente recebe a sugestão para confirmar');
await ctl('hangup', { chan: pid.chan });

const pid2 = await ring('5521912340001');
await until(async () => (await ctl('state')).plays.some((p) => p.chan === pid2.chan && p.media.endsWith('/documento')), 'pedido do documento 2');
for (const d of '11144477735#') await ctl('dtmf', { chan: pid2.chan, digit: d });
await until(async () => (await notesOf(pid2.call.conversationId)).some((b) => b.includes('sem cadastro')), 'documento sem cadastro');
check((await notesOf(pid2.call.conversationId)).some((b) => b.includes('Documento informado na URA sem cadastro: •••.•••.777-35')), 'documento sem cadastro: nota com o documento mascarado');
await ctl('hangup', { chan: pid2.chan });

const pid3 = await ring('5511976543210');
await until(async () => (await notesOf(pid3.call.conversationId)).some((b) => b.includes('reconhecido pelo telefone')), 'reconhecido pelo telefone');
check((await notesOf(pid3.call.conversationId)).some((b) => b.includes('Cliente reconhecido pelo telefone: Cliente da URA')), 'cliente que liga do número cadastrado é reconhecido sem digitar nada');
await sleep(300);
check(!(await ctl('state')).plays.some((p) => p.chan === pid3.chan && p.media.endsWith('/documento')), 'cliente reconhecido não precisa informar o documento');
await ctl('hangup', { chan: pid3.chan });

const pid4 = await ring('5521912340002');
await until(async () => (await ctl('state')).plays.some((p) => p.chan === pid4.chan && p.media.endsWith('/documento')), 'pedido do documento 4');
await until(async () => (await notesOf(pid4.call.conversationId)).some((b) => b.includes('não informou o documento')), 'sem documento', 20000, 300);
check((await notesOf(pid4.call.conversationId)).some((b) => b.includes('não informou o documento')), 'sem digitar nada: segue depois do prazo');
await ctl('hangup', { chan: pid4.chan });
await http('PATCH', `/api/channels/${CH}`, { settings: { voice: { identifyDocument: false } } }, A);

// ---------------- Aviso de gravação obrigatório ----------------
// Uma linha que grava não entrega a chamada a ninguém antes de o cliente ouvir que vai ser gravado.
const noticePlays = async (chan) => (await ctl('state')).plays.filter((p) => p.chan === chan && p.media.endsWith('/gravacao'));
await http('PATCH', `/api/channels/${CH}`, { settings: { voice: { ivr: [{ digit: '2', departmentId: D.Suporte }], ivrTimeoutSeconds: 5, maxWaitSeconds: 600, record: true } } }, A);
await http('PUT', '/api/voice/me/state', { status: 'paused' }, ana.accessToken);
await http('PUT', '/api/voice/me/state', { status: 'available' }, bruno.accessToken);
check((await upload(CH, 'gravacao', wav(), A)).status === 201, 'administrador envia o próprio aviso de gravação');
await ctl('config', { noticeMs: 2500 });
const av1 = await ring('5511955550001');
await until(async () => (await noticePlays(av1.chan)).length, 'aviso tocando');
check((await noticePlays(av1.chan))[0]?.media === `sound:omnidesk/${CH}/gravacao`, 'o aviso enviado pelo administrador vale no lugar do padrão');
await ctl('dtmf', { chan: av1.chan, digit: '2' }); // tecla no meio do aviso
await sleep(900);
check((await callBy(av1.call.id)).status === 'queued', 'durante o aviso a chamada entra na fila mas não toca em ninguém (a tecla não corta o aviso)');
check(!(await ctl('state')).originates.some((o) => o.callId === av1.call.id), 'nenhum ramal chamado antes do fim do aviso');
const av1ans = await until(async () => { const c = await callBy(av1.call.id); return c?.status === 'answered' ? c : null; }, 'atendida depois do aviso', 8000);
check(!!av1ans, 'fim do aviso: a chamada toca e é atendida');
check((await ctl('state')).bridges.some((b) => b.channels.includes(av1.chan) && !!b.recording), 'quem ouviu o aviso é gravado');
await ctl('hangup', { chan: av1.chan });
await until(async () => (await callBy(av1.call.id))?.status === 'completed', 'fim av1');

// O Asterisk não conseguiu tocar o aviso: atende, mas não grava.
await ctl('config', { noticeMs: 30, failPlay: '/gravacao' });
const av2 = await ring('5511955550002');
await ctl('dtmf', { chan: av2.chan, digit: '2' });
await until(async () => (await callBy(av2.call.id))?.status === 'answered', 'atendida sem aviso');
check((await ctl('state')).bridges.some((b) => b.channels.includes(av2.chan) && !b.recording), 'aviso que não tocou: a chamada segue, mas sem gravação');
await ctl('hangup', { chan: av2.chan });
await until(async () => (await callBy(av2.call.id))?.status === 'completed', 'fim av2');
await ctl('config', { noticeMs: null, failPlay: null });

check((await http('DELETE', `/api/voice/channels/${CH}/prompts/gravacao`, null, A)).status === 200, 'aviso próprio removido');
await http('PATCH', `/api/channels/${CH}`, { settings: { voice: { record: false } } }, A);
const av3 = await ring('5511955550003');
await ctl('dtmf', { chan: av3.chan, digit: '2' });
await until(async () => (await callBy(av3.call.id))?.status === 'answered', 'atendida av3');
check((await noticePlays(av3.chan)).length === 0, 'linha que não grava não toca o aviso');
await ctl('hangup', { chan: av3.chan });
await until(async () => (await callBy(av3.call.id))?.status === 'completed', 'fim av3');

// Ligação feita e depois transferida: quem já ouviu o aviso continua sendo gravado no trecho seguinte.
await http('PATCH', `/api/channels/${CH}`, { settings: { voice: { record: true, outbound: { enabled: true, maxPerAgentHour: 30 } } } }, A);
await ctl('config', { customer: { mode: 'answer', delayMs: 60 } });
await http('PUT', '/api/voice/me/state', { status: 'paused' }, ana.accessToken);
await http('PUT', '/api/voice/me/state', { status: 'available' }, bruno.accessToken);
const oT = await raw('POST', '/api/voice/calls/outbound', { conversationId: conv10 }, bruno.accessToken);
await until(async () => (await callBy(oT.data?.callId))?.status === 'answered', 'saída atendida');
await http('PUT', '/api/voice/me/state', { status: 'available' }, ana.accessToken);
check((await http('POST', `/api/voice/calls/${oT.data?.callId}/transfer`, { departmentId: D.Comercial }, bruno.accessToken)).status === 201, 'ligação feita é transferida');
await until(async () => { const c = await callBy(oT.data?.callId); return c?.status === 'answered' && c.agentUserId === ana.user.id; }, 'saída transferida atendida');
const stT = await ctl('state');
const custT = stT.dials.find((d) => d.callId === oT.data?.callId)?.id;
check(stT.bridges.some((b) => b.channels.includes(custT) && !!b.recording), 'depois da transferência a ligação feita continua gravada');
await ctl('hangup', { chan: custT });
await until(async () => (await callBy(oT.data?.callId))?.status === 'completed', 'fim oT');
await ctl('config', { customer: {} });

// ---------------- A gravação não depende do aviso do Asterisk ----------------
// Ligação no ar não pode ser salva pela varredura (ficaria pela metade). Encerrada, é salva mesmo sem o aviso de "pronta".
await http('PUT', '/api/voice/me/state', { status: 'paused' }, ana.accessToken);
await http('PUT', '/api/voice/me/state', { status: 'available' }, bruno.accessToken);
const lg = await ring('5511955550004');
await ctl('dtmf', { chan: lg.chan, digit: '2' });
await until(async () => (await callBy(lg.call.id))?.status === 'answered', 'atendida (longa)');
const lgRec = `omni_${lg.call.id.replaceAll('-', '')}_0`;
const lgAudios = async () => (await msgs((await callBy(lg.call.id)).conversationId)).filter((m) => m.type === 'audio').length;
await sleep(6000); // mais que a idade de "gravação esquecida" somada a duas varreduras
check((await ctl('state')).recordings.includes(lgRec) && !(await callBy(lg.call.id)).recordingMediaId, 'a varredura não salva a gravação de uma ligação em andamento');
await ctl('config', { noRecordingEvent: true });
await ctl('hangup', { chan: lg.chan });
check(!!(await until(async () => (await callBy(lg.call.id)).recordingMediaId, 'gravação buscada no fim', 2000)), 'sem o aviso do Asterisk, a gravação é buscada no fim da ligação');
await sleep(500);
check((await lgAudios()) === 1, 'gravação salva uma vez só');
await ctl('config', { noRecordingEvent: false });

anaSock.close();
supSock.close();
await db.end();
console.log(fails ? `\n${fails} FALHA(S)` : '\nPABX: todos os testes passaram.');
aiMock.close();
process.exit(fails ? 1 : 0);
