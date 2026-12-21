// Call center: filas extras, estratégias de toque, reservas, transbordo (com proteção contra laço), retorno,
// anúncio de posição, prioridade, atendente preferencial e transferência entre filas.
// Precisa do Asterisk falso (mock-ari.mjs) e da API com ARI_URL, ARI_PASSWORD, VOIP_CONFIG_DIR, VOIP_SOUNDS_DIR e
// VOIP_CALLBACK_RETRY_MS=1500 (tests/ci.sh já sobe assim).
import { createRequire } from 'node:module';
const require = createRequire(new URL('../apps/api/package.json', import.meta.url));
const { Client } = require('pg');
const db = new Client({ connectionString: process.env.DATABASE_URL });
await db.connect();

const API = process.env.API_URL ?? 'http://localhost:3001';
const ARI = process.env.MOCK_ARI_URL ?? 'http://localhost:4020';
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
async function until(fn, label, ms = 6000, every = 80) {
  const t0 = Date.now();
  let v;
  while (Date.now() - t0 < ms) { v = await fn(); if (v) return v; await sleep(every); }
  console.log(`     (tempo esgotado esperando: ${label})`);
  return v;
}
const wav = () => {
  const data = Buffer.alloc(1600);
  const h = Buffer.alloc(44);
  h.write('RIFF', 0); h.writeUInt32LE(36 + data.length, 4); h.write('WAVE', 8); h.write('fmt ', 12);
  h.writeUInt32LE(16, 16); h.writeUInt16LE(1, 20); h.writeUInt16LE(1, 22); h.writeUInt32LE(8000, 24);
  h.writeUInt32LE(16000, 28); h.writeUInt16LE(2, 32); h.writeUInt16LE(16, 34); h.write('data', 36); h.writeUInt32LE(data.length, 40);
  return Buffer.concat([h, data]);
};

const login = async (email) => (await http('POST', '/api/auth/login', { email, password: process.env.SEED_PASSWORD })).data;
const admin = await login('admin@teste.invalid');
const ana = await login('ana@teste.invalid');
const bruno = await login('bruno@teste.invalid');
const sup = await login('supervisor@teste.invalid');
const A = admin.accessToken;
await until(async () => (await http('GET', '/api/voice/me', null, A)).data.connected, 'ARI', 20000, 500);

const depts = (await http('GET', '/api/departments', null, A)).data;
const D = Object.fromEntries(depts.map((d) => [d.name.split(' ')[0], d.id]));

const ch = await http('POST', '/api/channels', {
  type: 'voice', name: 'Central',
  settings: {
    trunk: { host: 'sip.operadora-teste.com.br', username: 'central', register: true }, defaultDepartmentId: D.Comercial,
    voice: { ivr: [{ digit: '2', departmentId: D.Suporte }], ivrTimeoutSeconds: 2, ringSeconds: 5, wrapUpSeconds: 0, maxWaitSeconds: 600, record: false, outbound: { enabled: true } },
  },
  secrets: { sipPassword: 'SenhaDoTronco-Op1' },
}, A);
check(ch.status === 201, 'canal de voz com ligação de saída liberada');
const CH = ch.data.id;
const TRUNK = `t_${CH.replace(/-/g, '')}`;
for (const n of ['menu', 'posicao_1', 'oferta_retorno', 'retorno_ok', 'sem_atendimento', 'fora_horario']) {
  const fd = new FormData();
  fd.append('file', new Blob([wav()], { type: 'audio/wav' }), `${n}.wav`);
  check((await http('POST', `/api/voice/channels/${CH}/prompts/${n}`, fd, A)).status === 201, `áudio "${n}" enviado`);
}

// ---------------- Cadastro das filas ----------------
const listQ = async (t = A) => (await http('GET', '/api/voice/queues', null, t)).data;
let queues = await listQ();
check(queues.length === depts.length && queues.every((q) => q.main && q.id === q.departmentId), 'cada setor já tem a sua fila principal (mesmo id)');
check((await http('POST', '/api/voice/queues', { name: 'X', departmentId: D.Suporte }, ana.accessToken)).status === 403, 'atendente não cria fila');
check((await http('POST', '/api/voice/queues', { name: 'Sem setor', departmentId: '00000000-0000-4000-8000-000000000000' }, A)).status === 400, 'fila em setor inexistente recusada');
const vip = await http('POST', '/api/voice/queues', { name: 'Suporte VIP', departmentId: D.Suporte, tierDelaySeconds: 3 }, A);
check(vip.status === 201 && vip.data.id !== D.Suporte, 'fila extra criada no setor');
const V = vip.data.id;
check((await http('POST', '/api/voice/queues', { name: 'suporte vip', departmentId: D.Suporte }, A)).status === 409, 'nome de fila repetido recusado');
check((await http('PATCH', `/api/voice/queues/${V}`, { overflow: { timeout: { type: 'queue', queueId: V } } }, A)).status === 400, 'fila não transborda para ela mesma');
check((await http('PATCH', `/api/voice/queues/${V}`, { overflow: { timeout: { type: 'queue', queueId: '00000000-0000-4000-8000-000000000000' } } }, A)).status === 400, 'transbordo para fila inexistente recusado');
check((await http('PATCH', `/api/voice/queues/${V}`, { hours: { enabled: true, timezone: 'America/Sao_Paulo', days: { 1: [{ start: '18:00', end: '08:00' }] } } }, A)).status === 400, 'horário de fila inválido recusado');
check((await http('DELETE', `/api/voice/queues/${D.Suporte}`, null, A)).status === 400, 'fila principal não pode ser excluída');
check((await http('PATCH', `/api/voice/queues/${D.Suporte}`, { name: 'Outro nome' }, A)).status === 400, 'fila principal não muda de nome (usa o do setor)');
const setM = (id, members) => http('PUT', `/api/voice/queues/${id}/members`, { members }, A);
check((await setM(V, [{ userId: ana.user.id, level: 1 }, { userId: bruno.user.id, level: 2 }])).status === 200, 'membros próprios da fila: Ana titular, Bruno reserva');
queues = await listQ();
check(queues.find((q) => q.id === V)?.members.length === 2 && queues.find((q) => q.id === V)?.membership === 'custom', 'lista mostra os membros e que são próprios');
check((await http('PATCH', `/api/channels/${CH}`, { settings: { voice: { ivr: [{ digit: '2', departmentId: D.Suporte }, { digit: '5', departmentId: D.Suporte, queueId: V }] } } }, A)).status === 200, 'URA: tecla 5 leva à fila VIP');
check((await http('PATCH', `/api/channels/${CH}`, { settings: { voice: { defaultQueueId: '00000000-0000-4000-8000-000000000000' } } }, A)).status === 400, 'fila padrão inexistente recusada');

// ---------------- Atendentes e chamadas ----------------
for (const u of [ana, bruno, sup, admin]) await ctl('agent', { endpoint: ep(u.user.id), registered: true, mode: 'answer', delayMs: 30 });
const setState = (u, status) => http('PUT', '/api/voice/me/state', { status }, u.accessToken);
const myState = async (u) => (await http('GET', '/api/voice/me', null, u.accessToken)).data;
const callBy = async (id) => (await db.query('SELECT * FROM voice_calls WHERE id = $1', [id])).rows[0];
async function ring(from, digit) {
  const t0 = new Date(Date.now() - 50);
  const { chan } = await ctl('call', { trunk: TRUNK, from, exten: '1130000000', name: '' });
  const call = await until(async () => (await db.query('SELECT * FROM voice_calls WHERE "fromNumber" = $1 AND direction = \'in\' AND "startedAt" >= $2 ORDER BY "startedAt" DESC LIMIT 1', [from, t0])).rows[0], `chamada ${from}`);
  if (digit) { await until(async () => (await ctl('state')).plays.some((p) => p.chan === chan && p.media.endsWith('/menu')), 'menu'); await ctl('dtmf', { chan, digit }); }
  return { chan, id: call.id };
}
const answered = (id, ms) => until(async () => { const c = await callBy(id); return c?.status === 'answered' ? c : null; }, 'atendida', ms);
const hang = async (c) => { await ctl('hangup', { chan: c.chan }); await until(async () => { const r = await callBy(c.id); return r && ['completed', 'abandoned', 'unanswered', 'closed_hours', 'callback'].includes(r.status) ? r : null; }, 'encerrada'); };
const allIdle = async () => { for (const u of [ana, bruno, sup, admin]) await setState(u, 'offline'); };

// Titular primeiro; reserva só depois da espera
await setState(ana, 'available'); await setState(bruno, 'available');
const c1 = await ring('5511911110001', '5');
const a1 = await answered(c1.id);
check(a1?.queueId === V && a1.agentUserId === ana.user.id && a1.departmentId === D.Suporte, 'fila VIP: a titular atende, na fila certa e no setor dela');
const c2 = await ring('5511911110002', '5');
await sleep(1200);
check((await callBy(c2.id))?.status === 'queued', 'com a titular ocupada, a reserva não entra antes do tempo');
const a2 = await answered(c2.id, 9000);
check(a2?.agentUserId === bruno.user.id && a2.waitSeconds >= 2, 'depois do tempo de reserva o Bruno (nível 2) atende');
await hang(c1); await hang(c2);

// Sem titular no telefone, a reserva entra na hora
await setState(ana, 'offline');
const c3 = await ring('5511911110003', '5');
const a3 = await answered(c3.id, 2500);
check(a3?.agentUserId === bruno.user.id && a3.waitSeconds < 2, 'sem titular no telefone: reserva atende na hora');
await hang(c3);

// Toque em todos ao mesmo tempo
await allIdle();
check((await setM(V, [{ userId: ana.user.id }, { userId: bruno.user.id }])).status === 200 && (await http('PATCH', `/api/voice/queues/${V}`, { strategy: 'ring_all' }, A)).status === 200, 'fila VIP: tocar em todos');
await ctl('agent', { endpoint: ep(ana.user.id), delayMs: 700 });
await setState(ana, 'available'); await setState(bruno, 'available');
const before = (await ctl('state')).originates.length;
const c4 = await ring('5511911110004', '5');
const a4 = await answered(c4.id);
const rang = (await ctl('state')).originates.slice(before).filter((o) => o.callId === c4.id).map((o) => o.endpoint).sort();
check(rang.length === 2 && rang.join() === [ep(ana.user.id), ep(bruno.user.id)].sort().join(), 'os dois ramais tocaram juntos');
check(a4?.agentUserId === bruno.user.id, 'quem atendeu primeiro ficou com a chamada');
await until(async () => (await myState(ana)).status === 'available', 'Ana livre');
check((await myState(ana)).status === 'available', 'a outra volta a ficar livre (sem pausa)');
check(!(await ctl('state')).channels.some((c) => c.endpoint === ep(ana.user.id)), 'e o ramal dela para de tocar');
await hang(c4);
await ctl('agent', { endpoint: ep(ana.user.id), delayMs: 30, mode: 'noanswer', noAnswerMs: 400 });
await ctl('agent', { endpoint: ep(bruno.user.id), mode: 'noanswer', noAnswerMs: 400 });
const c5 = await ring('5511911110005', '5');
await until(async () => (await callBy(c5.id))?.missedOffers >= 1, 'ninguém atendeu');
check((await myState(ana)).status !== 'paused' && (await myState(bruno)).status !== 'paused', 'tocar em todos sem resposta não pausa ninguém');
await ctl('agent', { endpoint: ep(bruno.user.id), mode: 'answer' });
const a5 = await answered(c5.id, 8000);
check(a5?.agentUserId === bruno.user.id, 'no próximo toque alguém atende');
await hang(c5);
await ctl('agent', { endpoint: ep(ana.user.id), mode: 'answer' });

// Rodízio e menos chamadas
await allIdle();
await http('PATCH', `/api/voice/queues/${V}`, { strategy: 'round_robin' }, A);
await setState(ana, 'available'); await setState(bruno, 'available');
const order = [];
for (let i = 0; i < 3; i++) {
  const c = await ring(`551191111001${i}`, '5');
  order.push((await answered(c.id))?.agentUserId);
  await hang(c);
  await until(async () => (await myState(ana)).status === 'available' && (await myState(bruno)).status === 'available', 'livres');
}
check(order[0] !== order[1] && order[0] === order[2], `rodízio alterna entre os atendentes`);
await http('PATCH', `/api/voice/queues/${V}`, { strategy: 'fewest_calls' }, A);
const c6 = await ring('5511911110020', '5');
const a6 = await answered(c6.id);
// A Ana atendeu menos hoje (1, 2, 3 = quem atendeu duas do rodízio perde).
const count = async (u) => (await db.query(`SELECT count(*)::int AS n FROM voice_calls WHERE "agentUserId" = $1 AND "answeredAt" IS NOT NULL AND id <> $2`, [u.user.id, c6.id])).rows[0].n;
const [na, nb] = [await count(ana), await count(bruno)];
check(a6?.agentUserId === (na < nb ? ana.user.id : bruno.user.id) || na === nb, 'menos chamadas: vai para quem atendeu menos hoje');
await hang(c6);

// ---------------- Transbordo ----------------
await allIdle();
await http('PATCH', `/api/voice/queues/${V}`, { strategy: 'skill', membership: 'custom', maxWaiting: 1, overflow: { full: { type: 'queue', queueId: D.Financeiro } } }, A);
await setState(sup, 'available');
await setState(sup, 'paused'); // no telefone (em pausa), então a fila não está "vazia"
await setM(V, [{ userId: ana.user.id }]);
await setState(ana, 'available'); await setState(ana, 'paused');
const f1 = await ring('5511911110030', '5');
await until(async () => (await callBy(f1.id))?.status === 'queued', 'na fila');
const f2 = await ring('5511911110031', '5');
const r2 = await until(async () => { const c = await callBy(f2.id); return c?.queueId === D.Financeiro ? c : null; }, 'transbordo por fila cheia');
check(r2?.queueId === D.Financeiro && r2.departmentId === D.Financeiro && r2.overflows === 1, 'fila cheia: transborda para o Financeiro');
// Laço: Financeiro cheia manda de volta para a VIP, que já foi visitada → aviso e fim
await http('PATCH', `/api/voice/queues/${D.Financeiro}`, { maxWaiting: 1, overflow: { full: { type: 'queue', queueId: V } } }, A);
const f3 = await ring('5511911110032', '5');
const r3 = await until(async () => { const c = await callBy(f3.id); return c?.status === 'unanswered' ? c : null; }, 'laço', 8000);
check(r3?.status === 'unanswered' && r3.overflows === 1, 'as duas cheias: não entra em laço, avisa e encerra');
check((await ctl('state')).plays.some((p) => p.chan === f3.chan && p.media.endsWith('/sem_atendimento')), 'com o aviso de ninguém disponível');
await hang(f1); await hang(f2);
await http('PATCH', `/api/voice/queues/${D.Financeiro}`, { maxWaiting: null, overflow: {} }, A);
await http('PATCH', `/api/voice/queues/${V}`, { maxWaiting: null, overflow: { empty: { type: 'queue', queueId: D.Financeiro } } }, A);
await allIdle();
const e1 = await ring('5511911110040', '5');
const re = await until(async () => { const c = await callBy(e1.id); return c?.queueId === D.Financeiro ? c : null; }, 'vazia');
check(re?.queueId === D.Financeiro && re.status === 'queued', 'ninguém logado na fila VIP: vai para o Financeiro (que, sem regra, espera)');
await hang(e1);
await http('PATCH', `/api/voice/queues/${V}`, { overflow: {}, hours: { enabled: true, timezone: 'America/Sao_Paulo', days: {} } }, A);
const h1 = await ring('5511911110050', '5');
const rh = await until(async () => { const c = await callBy(h1.id); return c?.status === 'closed_hours' ? c : null; }, 'fora do horário da fila');
check(rh?.status === 'closed_hours', 'fora do horário da fila: aviso e encerra');
await http('PATCH', `/api/voice/queues/${V}`, { hours: null }, A);

// Espera máxima com transbordo (15 s é o mínimo)
await http('PATCH', `/api/voice/queues/${V}`, { maxWaitSeconds: 15, overflow: { timeout: { type: 'queue', queueId: D.Financeiro } } }, A);
await setState(ana, 'available'); await setState(ana, 'paused');
const w1 = await ring('5511911110060', '5');
const rw = await until(async () => { const c = await callBy(w1.id); return c?.queueId === D.Financeiro ? c : null; }, 'espera máxima', 25000, 500);
check(rw?.queueId === D.Financeiro, 'tempo máximo esgotado: transborda para a outra fila');
await hang(w1);
await http('PATCH', `/api/voice/queues/${V}`, { maxWaitSeconds: null, overflow: {} }, A);

// ---------------- Anúncio de posição e retorno ----------------
await ctl('config', { customer: {} }); // o cliente do simulador atende (outro teste pode ter mudado)
await http('PATCH', `/api/voice/queues/${V}`, { announceSeconds: 1, callback: true }, A);
const p1 = await ring('5511911110070', '5');
await until(async () => (await ctl('state')).plays.some((p) => p.chan === p1.chan && p.media.includes('posicao_1')), 'anúncio', 6000);
const ann = (await ctl('state')).plays.find((p) => p.chan === p1.chan && p.media.includes('posicao_1'));
check(ann?.media.endsWith('/oferta_retorno') && ann.media.includes('/posicao_1,'), 'anuncia a posição (frase gravada) e oferece o retorno');
await ctl('dtmf', { chan: p1.chan, digit: '1' });
const rc = await until(async () => { const c = await callBy(p1.id); return c?.status === 'callback' ? c : null; }, 'pediu retorno');
check(rc?.status === 'callback' && !!rc.callbackId, 'tecla 1: a chamada vira pedido de retorno');
check((await ctl('state')).plays.some((p) => p.chan === p1.chan && p.media.endsWith('/retorno_ok')), 'confirma o retorno e desliga');
await until(async () => !(await ctl('state')).channels.some((c) => c.id === p1.chan), 'cliente desligado');
const cbs = async () => (await http('GET', '/api/voice/callbacks', null, sup.accessToken)).data;
let cb = (await cbs()).find((x) => x.id === rc.callbackId);
check(cb?.status === 'pending' && cb.number === '+5511911110070', 'retorno pendente para o número que ligou');
check((await http('GET', '/api/voice/callbacks', null, ana.accessToken)).status === 403, 'atendente não vê a lista de retornos');
await setState(ana, 'available');
const done = await until(async () => { const x = (await cbs()).find((y) => y.id === cb.id); return x?.status === 'calling' || x?.status === 'done' ? x : null; }, 'retorno ligando', 8000, 200);
check(!!done, 'atendente livre: o retorno é oferecido e a central liga para o cliente');
const outCall = await until(async () => (await db.query(`SELECT * FROM voice_calls WHERE "callbackId" = $1 AND direction = 'out' AND status = 'answered'`, [cb.id])).rows[0], 'cliente atendeu', 8000);
check(outCall?.agentUserId === ana.user.id && outCall.toNumber === '+5511911110070', 'ligação de saída atendida pelo cliente, com a Ana');
check((await ctl('state')).dials.some((d) => d.number.endsWith('911110070')), 'discado pelo tronco da operadora');
const bridge = (await ctl('state')).bridges.find((b) => b.channels.length === 2);
check(!!bridge, 'atendente e cliente na mesma ponte');
await ctl('hangup', { chan: (await ctl('state')).channels.find((c) => c.kind === 'c')?.id });
cb = await until(async () => { const x = (await cbs()).find((y) => y.id === cb.id); return x?.status === 'done' ? x : null; }, 'retorno concluído');
check(cb?.status === 'done' && cb.attempts === 1, 'retorno marcado como concluído');

// Cliente não atende o retorno: tenta de novo e desiste
await until(async () => (await myState(ana)).status === 'available', 'Ana livre');
await setState(ana, 'paused');
await ctl('config', { customer: { mode: 'noanswer', noAnswerMs: 100 } });
const p2 = await ring('5511911110071', '5');
await until(async () => (await callBy(p2.id))?.status === 'queued', 'na fila');
await ctl('dtmf', { chan: p2.chan, digit: '1' });
const rc2 = await until(async () => { const c = await callBy(p2.id); return c?.status === 'callback' ? c : null; }, 'retorno 2');
await setState(ana, 'available');
const failed = await until(async () => { const x = (await cbs()).find((y) => y.id === rc2.callbackId); return x?.status === 'failed' ? x : null; }, 'desistiu', 30000, 500);
check(failed?.status === 'failed' && failed.attempts === 3, 'cliente não atende: 3 tentativas e desiste');
await ctl('config', { customer: {} });

// Cancelado pelo supervisor
await until(async () => (await myState(ana)).status === 'available', 'Ana livre');
await setState(ana, 'paused');
const p3 = await ring('5511911110072', '5');
await until(async () => (await callBy(p3.id))?.status === 'queued', 'na fila');
await ctl('dtmf', { chan: p3.chan, digit: '1' });
const rc3 = await until(async () => { const c = await callBy(p3.id); return c?.status === 'callback' ? c : null; }, 'retorno 3');
check((await http('POST', `/api/voice/callbacks/${rc3.callbackId}/cancel`, {}, sup.accessToken)).status === 201, 'supervisor cancela o retorno');
await setState(ana, 'available');
await sleep(3000);
check(!(await db.query(`SELECT 1 FROM voice_calls WHERE "callbackId" = $1 AND direction = 'out'`, [rc3.callbackId])).rowCount, 'cancelado não liga');
await http('PATCH', `/api/voice/queues/${V}`, { announceSeconds: 0, callback: false }, A);

// ---------------- Prioridade ----------------
await allIdle();
const tag = (await http('POST', '/api/tags', { name: 'Diamante', color: '#2563eb', scope: 'customer' }, A)).data;
await http('POST', '/api/customers', { name: 'Cliente Diamante', phone: '11 91111-0081', tagIds: [tag.id] }, A);
check((await http('PATCH', `/api/channels/${CH}`, { settings: { voice: { priority: { tags: [{ tagId: tag.id, priority: 7 }] } } } }, A)).status === 200, 'etiqueta de cliente dá prioridade');
await setM(V, [{ userId: ana.user.id }]);
await setState(ana, 'available'); await setState(ana, 'paused');
const n1 = await ring('5511911110080', '5');
await until(async () => (await callBy(n1.id))?.status === 'queued', 'normal na fila');
const n2 = await ring('5511911110081', '5');
const rn2 = await until(async () => { const c = await callBy(n2.id); return c?.status === 'queued' ? c : null; }, 'vip na fila');
check(rn2?.priority === 7, 'cliente etiquetado entra com prioridade');
await setState(ana, 'available');
const ap = await answered(n2.id);
check(!!ap && (await callBy(n1.id)).status === 'queued', 'e passa na frente de quem chegou antes');
await hang(n2);
await answered(n1.id);
await hang(n1);
await http('PATCH', `/api/channels/${CH}`, { settings: { voice: { priority: {} } } }, A);

// Envelhecimento: quem espera há muito passa na frente de uma prioridade menor que chega depois
await setState(ana, 'paused');
await http('PATCH', `/api/voice/queues/${V}`, { agingSeconds: 1 }, A);
const g1 = await ring('5511911110090', '5');
await sleep(4000);
await http('PATCH', `/api/channels/${CH}`, { settings: { voice: { ivr: [{ digit: '5', departmentId: D.Suporte, queueId: V, priority: 2 }] } } }, A);
const g2 = await ring('5511911110091', '5');
await until(async () => (await callBy(g2.id))?.status === 'queued', 'segunda na fila');
await setState(ana, 'available');
const ag = await answered(g1.id);
check(!!ag && (await callBy(g2.id)).status === 'queued', 'a espera aumenta a prioridade (envelhecimento)');
await hang(g1); await answered(g2.id); await hang(g2);
await http('PATCH', `/api/voice/queues/${V}`, { agingSeconds: 0 }, A);
await http('PATCH', `/api/channels/${CH}`, { settings: { voice: { ivr: [{ digit: '5', departmentId: D.Suporte, queueId: V }] } } }, A);

// Atendente preferencial: o cliente volta para quem atendeu da última vez
await allIdle();
await setM(V, [{ userId: ana.user.id }, { userId: bruno.user.id }]);
await setState(bruno, 'available');
const s1 = await ring('5511911110095', '5');
check((await answered(s1.id))?.agentUserId === bruno.user.id, 'primeira ligação atendida pelo Bruno');
await hang(s1);
await http('PATCH', `/api/voice/queues/${V}`, { stickySeconds: 20 }, A);
await setState(bruno, 'offline');
await setState(ana, 'available');
await sleep(30);
await setState(bruno, 'available'); // a Ana está livre há mais tempo
const s2 = await ring('5511911110095', '5');
check((await answered(s2.id))?.agentUserId === bruno.user.id, 'atendente preferencial: volta para o Bruno mesmo a Ana livre há mais tempo');
await hang(s2);
await http('PATCH', `/api/voice/queues/${V}`, { stickySeconds: 0 }, A);

// Escala do atendente: fora do horário dele, não recebe chamadas desta fila
await allIdle();
const off = { enabled: true, timezone: 'America/Sao_Paulo', days: {} };
check((await setM(V, [{ userId: ana.user.id, hours: off }, { userId: bruno.user.id }])).status === 200, 'escala por atendente salva');
check((await setM(V, [{ userId: ana.user.id, hours: { ...off, timezone: 'Marte/Cratera' } }])).status === 400, 'escala com fuso inexistente recusada');
await setState(ana, 'available'); await setState(bruno, 'available'); // a Ana está livre há mais tempo
const k1 = await ring('5511911110099', '5');
check((await answered(k1.id))?.agentUserId === bruno.user.id, 'quem está fora da escala é pulado');
await hang(k1);
await setM(V, [{ userId: ana.user.id }, { userId: bruno.user.id }]);

// Transferir para outra fila
await allIdle();
await setState(ana, 'available');
const t1 = await ring('5511911110096', '5');
await answered(t1.id);
check((await http('POST', `/api/voice/calls/${t1.id}/transfer`, { queueId: '00000000-0000-4000-8000-000000000000' }, ana.accessToken)).status === 404, 'transferir para fila inexistente recusado');
await setState(sup, 'available');
check((await http('POST', `/api/voice/calls/${t1.id}/transfer`, { queueId: D.Financeiro }, ana.accessToken)).status === 201, 'transferida para a fila do Financeiro');
const tr = await until(async () => { const c = await callBy(t1.id); return c?.status === 'answered' && c.queueId === D.Financeiro ? c : null; }, 'atendida no financeiro', 8000);
check(!!tr && tr.departmentId === D.Financeiro, 'atendida por alguém da nova fila');
await hang(t1);

// ---------------- Áudios gravados por pessoa (URA dublada, avisos) ----------------
// WAV como sai de um estúdio ou celular: a central converte para 8 kHz mono 16 bits.
function makeWav({ rate = 8000, channels = 1, bits = 16, format = 1, seconds = 0.5, hz = 1000, amp = 0.5 }) {
  const frames = Math.round(rate * seconds);
  const bytes = bits / 8;
  const data = Buffer.alloc(frames * channels * bytes);
  const mulaw = (v) => {
    const s = Math.min(32635, Math.abs(Math.round(v * 32767))) + 0x84;
    const exp = Math.floor(Math.log2(s)) - 7;
    return ~((v < 0 ? 0x80 : 0) | (exp << 4) | ((s >> (exp + 3)) & 0x0f)) & 0xff;
  };
  for (let i = 0, o = 0; i < frames; i++) {
    const v = amp * Math.sin((2 * Math.PI * hz * i) / rate);
    for (let c = 0; c < channels; c++, o += bytes) {
      if (format === 7) data[o] = mulaw(v);
      else if (format === 3) data.writeFloatLE(v, o);
      else data.writeIntLE(Math.round(v * (2 ** (bits - 1) - 1)), o, bytes);
    }
  }
  const h = Buffer.alloc(44);
  h.write('RIFF', 0); h.writeUInt32LE(36 + data.length, 4); h.write('WAVEfmt ', 8);
  h.writeUInt32LE(16, 16); h.writeUInt16LE(format, 20); h.writeUInt16LE(channels, 22); h.writeUInt32LE(rate, 24);
  h.writeUInt32LE(rate * channels * bytes, 28); h.writeUInt16LE(channels * bytes, 32); h.writeUInt16LE(bits, 34); h.write('data', 36); h.writeUInt32LE(data.length, 40);
  return Buffer.concat([h, data]);
}
const sendAudio = (path, buf, token = A, name = 'audio.wav') => {
  const fd = new FormData();
  fd.append('file', new Blob([buf], { type: 'audio/wav' }), name);
  return http('POST', path, fd, token);
};
async function listen(path, token = A) {
  const r = await fetchRL(API + path, { headers: { Authorization: `Bearer ${token}` } });
  if (!r.ok) return { status: r.status };
  const b = Buffer.from(await r.arrayBuffer());
  const samples = [];
  for (let o = 44; o + 1 < b.length; o += 2) samples.push(b.readInt16LE(o) / 32768);
  const middle = samples.slice(200, -200);
  return {
    status: r.status, channels: b.readUInt16LE(22), rate: b.readUInt32LE(24), bits: b.readUInt16LE(34),
    seconds: samples.length / 8000, rms: Math.sqrt(middle.reduce((s, v) => s + v * v, 0) / (middle.length || 1)),
  };
}
const AVISO = `/api/voice/channels/${CH}/prompts/aviso`;
for (const [label, spec] of [
  ['44,1 kHz estéreo 16 bits', { rate: 44100, channels: 2 }],
  ['48 kHz 24 bits', { rate: 48000, bits: 24 }],
  ['96 kHz ponto flutuante', { rate: 96000, bits: 32, format: 3 }],
  ['µ-law 8 kHz', { bits: 8, format: 7 }],
  ['4 kHz 16 bits (sobe a taxa)', { rate: 4000, hz: 500 }],
]) {
  const up = await sendAudio(AVISO, makeWav(spec));
  const out = await listen(AVISO);
  check(up.status === 201 && out.channels === 1 && out.rate === 8000 && out.bits === 16 && Math.abs(out.seconds - 0.5) < 0.01 && Math.abs(out.rms - 0.354) < 0.03,
    `WAV ${label} convertido para telefone sem perder duração nem volume`);
}
await sendAudio(AVISO, makeWav({ rate: 48000, hz: 6000 }));
check((await listen(AVISO)).rms < 0.02, 'agudos acima do que o telefone leva são filtrados (não viram chiado)');
check((await sendAudio(AVISO, Buffer.from('ID3\x04mp3 renomeado para wav, com bytes suficientes para passar do tamanho mínimo'))).status === 400, 'MP3 renomeado para .wav é recusado');
check((await sendAudio(AVISO, makeWav({}), ana.accessToken)).status === 403 && (await listen(AVISO, ana.accessToken)).status === 403, 'só o administrador envia e ouve os áudios');
check((await sendAudio(`/api/voice/channels/${CH}/prompts/..%2Fx`, makeWav({}))).status === 400, 'nome de áudio inventado é recusado');

await allIdle();
await setState(ana, 'available'); await setState(ana, 'paused');
await setM(V, [{ userId: ana.user.id }]);
for (const n of ['aviso', 'espera']) check((await sendAudio(`/api/voice/queues/${V}/prompts/${n}`, makeWav({ rate: 44100 }))).status === 201, `áudio "${n}" da fila VIP enviado`);
check((await listen(`/api/voice/queues/${V}/prompts/aviso`)).rate === 8000 && !!(await listQ()).find((q) => q.id === V).prompts.aviso, 'fila guarda quais áudios tem');
const u1 = await ring('5511911110097', '5');
const played = async (c) => (await ctl('state')).plays.filter((p) => p.chan === c.chan).map((p) => p.media.replace('sound:omnidesk/', ''));
await until(async () => (await played(u1)).includes(`q_${V}/espera`), 'espera da fila', 5000);
const seq = await played(u1);
check(seq.includes(`${CH}/aviso`) && seq.indexOf(`${CH}/aviso`) < seq.indexOf(`${CH}/menu`), 'aviso do canal toca antes do menu');
check(seq.indexOf(`q_${V}/aviso`) >= 0 && seq.indexOf(`q_${V}/aviso`) < seq.indexOf(`q_${V}/espera`), 'na fila: aviso dela uma vez e depois a espera dela');
await hang(u1);
check((await http('DELETE', AVISO, null, A)).status === 200 && (await listen(AVISO)).status === 404, 'aviso removido');
const u2 = await ring('5511911110098', '5');
await until(async () => (await callBy(u2.id))?.status === 'queued', 'na fila');
check(!(await played(u2)).includes(`${CH}/aviso`), 'sem o arquivo, não há aviso');
await hang(u2);

// Painel e excluir
const board = (await http('GET', '/api/voice/board', null, sup.accessToken)).data;
check(board.queues.some((q) => q.queueId === V && q.name === 'Suporte VIP') && board.queues.length === depts.length + 1, 'painel mostra as filas, principais e extras');
check((await http('DELETE', `/api/voice/queues/${V}`, null, A)).status === 204 && !(await listQ()).some((q) => q.id === V), 'fila extra excluída');
const audit = (await db.query(`SELECT DISTINCT action FROM audit_logs WHERE action LIKE 'voice.queue%' OR action LIKE 'voice.callback%'`)).rows.map((r) => r.action);
check(['voice.queue_create', 'voice.queue_update', 'voice.queue_delete', 'voice.queue_members', 'voice.callback', 'voice.callback_cancel'].every((a) => audit.includes(a)), 'mudanças de fila e retornos auditados');

await db.end();
console.log(fails ? `\n${fails} FALHA(S)` : '\nFilas e call center: todos os testes passaram.');
process.exit(fails ? 1 : 0);
