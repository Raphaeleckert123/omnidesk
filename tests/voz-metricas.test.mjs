// Indicadores de call center: filas, espera, tempo dos atendentes, pausas, pesquisa ao fim da ligação,
// qualidade do áudio, troncos (ASR/NER), DDD, reincidência e envio do relatório por e-mail.
// Precisa do Asterisk falso (mock-ari.mjs) e da API com ARI_URL, ARI_PASSWORD, VOIP_CONFIG_DIR, VOIP_SOUNDS_DIR,
// VOIP_QUALITY_MS=1000, VOIP_REPORT_TICK_MS=1000 e EMAIL_ALLOWED_PRIVATE_HOSTS=localhost (tests/ci.sh já sobe assim).
import { createRequire } from 'node:module';
const require = createRequire(import.meta.url);
const apiRequire = createRequire(new URL('../apps/api/package.json', import.meta.url));
const { Client } = apiRequire('pg');
const { simpleParser } = apiRequire('mailparser');
const { SMTPServer } = require('smtp-server');
const db = new Client({ connectionString: process.env.DATABASE_URL });
await db.connect();

const API = process.env.API_URL ?? 'http://localhost:3001';
const ARI = process.env.MOCK_ARI_URL ?? 'http://localhost:4020';
const SMTP_PORT = 2526;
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

const mails = [];
const smtp = new SMTPServer({
  authOptional: false, disabledCommands: ['STARTTLS'], allowInsecureAuth: true,
  onAuth(_auth, _s, cb) { cb(null, { user: 'ok' }); },
  onData(stream, s, cb) { const ch = []; stream.on('data', (c) => ch.push(c)); stream.on('end', async () => { mails.push({ env: s.envelope, mail: await simpleParser(Buffer.concat(ch)) }); cb(); }); },
});
await new Promise((r) => smtp.listen(SMTP_PORT, r));

const login = async (email) => (await http('POST', '/api/auth/login', { email, password: process.env.SEED_PASSWORD })).data;
const admin = await login('admin@teste.invalid');
const ana = await login('ana@teste.invalid');
const bruno = await login('bruno@teste.invalid');
const sup = await login('supervisor@teste.invalid');
const A = admin.accessToken;
await until(async () => (await http('GET', '/api/voice/me', null, A)).data.connected, 'ARI', 20000, 500);
const depts = (await http('GET', '/api/departments', null, A)).data;
const D = Object.fromEntries(depts.map((d) => [d.name.split(' ')[0], d.id]));

const setState = (u, status, reason) => http('PUT', '/api/voice/me/state', { status, ...(reason ? { reason } : {}) }, u.accessToken);
const myState = async (u) => (await http('GET', '/api/voice/me', null, u.accessToken)).data;
for (const u of [ana, bruno, sup, admin]) {
  await ctl('agent', { endpoint: ep(u.user.id), registered: true, mode: 'answer', delayMs: 30 });
  await setState(u, 'offline');
}

const ch = await http('POST', '/api/channels', {
  type: 'voice', name: 'Indicadores',
  settings: {
    trunk: { host: 'sip.operadora-teste.com.br', username: 'indicadores', register: true }, defaultDepartmentId: D.Suporte,
    voice: { ivr: [], ivrTimeoutSeconds: 2, ringSeconds: 5, wrapUpSeconds: 0, maxWaitSeconds: 600, record: false, outbound: { enabled: true } },
  },
  secrets: { sipPassword: 'SenhaDoTronco-Op2' },
}, A);
check(ch.status === 201, 'canal de voz para os indicadores');
const CH = ch.data.id;
const TRUNK = `t_${CH.replace(/-/g, '')}`;
for (const n of ['menu', 'pesquisa', 'pesquisa_obrigado']) {
  const fd = new FormData();
  fd.append('file', new Blob([wav()], { type: 'audio/wav' }), `${n}.wav`);
  check((await http('POST', `/api/voice/channels/${CH}/prompts/${n}`, fd, A)).status === 201, `áudio "${n}" enviado`);
}
const q = await http('POST', '/api/voice/queues', { name: 'Indicadores', departmentId: D.Suporte, membership: 'custom', survey: true, slaSeconds: 5, slaTarget: 90, wrapUpSeconds: 1 }, A);
check(q.status === 201, 'fila com pesquisa e meta própria');
const Q = q.data.id;
await http('PUT', `/api/voice/queues/${Q}/members`, { members: [{ userId: ana.user.id }] }, A);
check((await http('PATCH', `/api/channels/${CH}`, { settings: { voice: { ivr: [{ digit: '7', departmentId: D.Suporte, queueId: Q }] } } }, A)).status === 200, 'URA: tecla 7 leva à fila');

const callBy = async (id) => (await db.query('SELECT * FROM voice_calls WHERE id = $1', [id])).rows[0];
const played = async (chan) => (await ctl('state')).plays.filter((p) => p.chan === chan).map((p) => p.media.replace('sound:omnidesk/', ''));
async function ring(from) {
  const t0 = new Date(Date.now() - 50);
  const { chan } = await ctl('call', { trunk: TRUNK, from, exten: '1130000000', name: '' });
  const call = await until(async () => (await db.query('SELECT * FROM voice_calls WHERE "fromNumber" = $1 AND direction = \'in\' AND "startedAt" >= $2 ORDER BY "startedAt" DESC LIMIT 1', [from, t0])).rows[0], `chamada ${from}`);
  await until(async () => (await played(chan)).some((m) => m.endsWith('/menu')), 'menu');
  await ctl('dtmf', { chan, digit: '7' });
  return { chan, id: call.id };
}
const answered = (id) => until(async () => { const c = await callBy(id); return c?.status === 'answered' ? c : null; }, 'atendida');
const agentLeg = async (u) => (await ctl('state')).channels.find((c) => c.endpoint === ep(u.user.id));
const alive = async (chan) => (await ctl('state')).channels.some((c) => c.id === chan);
const entry = async (id) => (await db.query('SELECT * FROM voice_queue_entries WHERE "callId" = $1 ORDER BY "enteredAt" DESC LIMIT 1', [id])).rows[0];

// ---------------- Atendida, com espera, qualidade e pesquisa ----------------
await setState(ana, 'available');
const c1 = await ring('5588911110001');
const a1 = await answered(c1.id);
check(a1?.agentUserId === ana.user.id, 'chamada atendida');
check((await entry(c1.id))?.outcome === 'answered' && (await entry(c1.id))?.agentUserId === ana.user.id, 'passagem pela fila registrada como atendida');
await http('POST', `/api/voice/calls/${c1.id}/hold`, { on: true }, ana.accessToken);
await sleep(1200);
await http('POST', `/api/voice/calls/${c1.id}/hold`, { on: false }, ana.accessToken);
await ctl('hangup', { chan: (await agentLeg(ana)).id });
const s1 = await until(async () => { const c = await callBy(c1.id); return c?.status === 'completed' ? c : null; }, 'conversa registrada');
check(!!s1 && s1.talkSeconds >= 1 && s1.holdSeconds >= 1, 'conversa registrada quando o atendente desliga, com o tempo em espera');
check(await alive(c1.chan), 'o cliente continua na linha para a pesquisa');
await until(async () => (await played(c1.chan)).includes(`${CH}/pesquisa`), 'pergunta');
check((await played(c1.chan)).includes(`${CH}/pesquisa`), 'o cliente ouve a pergunta da pesquisa');
check(['wrapup', 'available'].includes((await myState(ana)).status), 'o atendente já está liberado enquanto o cliente responde');
await ctl('dtmf', { chan: c1.chan, digit: '9' });
await ctl('dtmf', { chan: c1.chan, digit: '5' });
await until(async () => !(await alive(c1.chan)), 'ligação encerrada');
const r1 = await callBy(c1.id);
check(r1.rating === 5, 'nota 5 gravada (tecla inválida ignorada)');
check((await played(c1.chan)).includes(`${CH}/pesquisa_obrigado`), 'o cliente ouve o agradecimento');
const conv1 = (await db.query('SELECT "csatScore", status FROM conversations WHERE id = $1', [r1.conversationId])).rows[0];
check(conv1.csatScore === 5 && conv1.status === 'closed', 'a nota entra na satisfação da conversa, que fica encerrada');
check(r1.rtt === 40 && r1.loss === 0.5 && r1.jitter === 3 && r1.mos > 4.2 && r1.mos <= 4.5, `qualidade do áudio medida (MOS ${r1.mos})`);
await until(async () => (await myState(ana)).status === 'available', 'livre');

// Atendente desliga pelo painel: também há pesquisa; o cliente desliga sem responder
const c2 = await ring('5588911110002');
await answered(c2.id);
check((await http('POST', `/api/voice/calls/${c2.id}/hangup`, {}, ana.accessToken)).status === 201, 'atendente encerra pelo painel');
await until(async () => (await callBy(c2.id))?.status === 'completed', 'concluída');
check(await alive(c2.chan), 'encerrar pelo painel também leva à pesquisa');
await ctl('hangup', { chan: c2.chan });
await sleep(300);
const r2 = await callBy(c2.id);
check(r2.status === 'completed' && r2.rating === null, 'desligar sem responder mantém a chamada como atendida e sem nota');
await until(async () => (await myState(ana)).status === 'available', 'livre');

// Qualidade ruim
await ctl('config', { rtp: { rtt: 0.6, rxjitter: 0.08, txjitter: 0.02, rxploss: 80, rxcount: 920, txploss: 0, txcount: 1000 } });
const c3 = await ring('5588911110003');
await answered(c3.id);
await sleep(2200);
await ctl('hangup', { chan: c3.chan });
// o Asterisk avisa o fim em dois eventos: o 1º conclui a chamada, o 2º traz o código do motivo, logo depois
const r3 = await until(async () => { const c = await callBy(c3.id); return c?.status === 'completed' && c.causeCode != null ? c : null; }, 'concluída');
check(r3.mos < 3.5 && r3.loss === 8 && r3.causeCode === 16, `áudio ruim detectado durante a conversa (MOS ${r3.mos}) e motivo de desligamento guardado`);
await ctl('config', { rtp: { rtt: 0.04, rxjitter: 0.003, txjitter: 0.002, rxploss: 5, rxcount: 995, txploss: 0, txcount: 1000 } });
await until(async () => (await myState(ana)).status === 'available', 'livre');

// Pausa com motivo
await setState(ana, 'paused', 'Almoço');
await sleep(1300);
await setState(ana, 'offline');

// Abandonada depois de 5 s; o mesmo número liga de novo
const c4 = await ring('5588911110004');
await until(async () => (await callBy(c4.id))?.status === 'queued', 'na fila');
await sleep(6000);
await ctl('hangup', { chan: c4.chan });
await until(async () => (await callBy(c4.id))?.status === 'abandoned', 'abandonada');
const e4 = await entry(c4.id);
check(e4?.outcome === 'abandoned' && e4.waitSeconds >= 5, 'abandono registrado na fila com o tempo de espera');
const c5 = await ring('5588911110004');
await until(async () => (await callBy(c5.id))?.status === 'queued', 'na fila');
await ctl('hangup', { chan: c5.chan });
await until(async () => (await callBy(c5.id))?.status === 'abandoned', 'abandonada');

// Pesquisa sem resposta: a central desliga sozinha
await setState(ana, 'available');
const c6 = await ring('5588911110006');
await answered(c6.id);
await ctl('hangup', { chan: (await agentLeg(ana)).id });
await until(async () => !(await alive(c6.chan)), 'central desliga', 16000, 300);
check(!(await alive(c6.chan)) && (await callBy(c6.id)).rating === null, 'sem resposta em 10 s a central encerra a ligação');
await until(async () => (await myState(ana)).status === 'available', 'livre');

// Saída: uma ocupada e uma atendida (discagem livre é da supervisão)
await setState(sup, 'available');
const dial = (number) => http('POST', '/api/voice/calls/outbound', { number, channelId: CH }, sup.accessToken);
await ctl('config', { customer: { mode: 'busy', delayMs: 100 } });
const d1 = await dial('88922220001');
check(d1.status === 201, 'ligação de saída feita');
await until(async () => (await db.query('SELECT status FROM voice_calls WHERE "channelId" = $1 AND direction = \'out\' AND status = \'failed\'', [CH])).rows[0], 'ocupado');
await until(async () => (await myState(sup)).status === 'available', 'livre');
await ctl('config', { customer: { mode: 'answer', delayMs: 60, talkMs: 1100 } });
check((await dial('88922220002')).status === 201, 'segunda ligação de saída');
await until(async () => (await db.query('SELECT status FROM voice_calls WHERE "channelId" = $1 AND direction = \'out\' AND status = \'completed\'', [CH])).rows[0], 'completada', 9000);
await ctl('config', { customer: {} });

// ---------------- Relatório ----------------
const today = new Intl.DateTimeFormat('en-CA', { timeZone: 'America/Sao_Paulo' }).format(new Date());
const report = (await http('GET', `/api/voice/reports?from=${today}&to=${today}`, null, sup.accessToken)).data;
const queue = report.byQueue?.find((x) => x.queueId === Q);
check(queue?.entries === 6 && queue.answered === 4 && queue.abandoned === 2, `fila: 6 entradas, 4 atendidas, 2 abandonadas (${queue?.entries}/${queue?.answered}/${queue?.abandoned})`);
check(queue?.slaSeconds === 5 && queue.slaTarget === 90 && queue.serviceLevel === 80 && queue.metTarget === false, `meta da fila aplicada (nível de serviço ${queue?.serviceLevel}%)`);
check(report.waitBands.find((b) => b.from === 5)?.abandoned >= 1 && report.waitBands[0].answered >= 4, 'faixas de espera');
const at = report.agentTime.find((a) => a.userId === ana.user.id);
check(at && at.loggedSeconds > 0 && at.oncallSeconds > 0 && at.wrapupSeconds >= 1 && at.pausedSeconds >= 1 && at.pauses >= 1, 'tempo do atendente em cada estado');
check(at.occupancy > 0 && at.occupancy <= 100 && at.utilization <= 100 && at.averageHandleSeconds >= at.averageTalkSeconds, 'ocupação, utilização e TMO');
check(report.pauses.some((p) => p.reason === 'Almoço' && p.seconds >= 1), 'pausas por motivo');
check(report.rating.count >= 1 && report.rating.distribution.find((d) => d.score === 5).calls >= 1 && report.rating.byAgent.some((a) => a.userId === ana.user.id), 'satisfação por nota e por atendente');
check(report.repeat.within24h >= 1 && report.repeat.firstCallResolution !== null, 'reincidência e resolução no primeiro contato');
check(report.quality.measured >= 4 && report.quality.poor >= 1 && report.quality.mos > 0, 'qualidade do áudio no período');
const trunk = report.trunks.find((t) => t.channelId === CH);
check(trunk?.attempts === 2 && trunk.connected === 1 && trunk.asr === 50 && trunk.ner === 100, `linha: ASR ${trunk?.asr}% e NER ${trunk?.ner}%`);
check(trunk?.peakConcurrent >= 1 && trunk.peakPerSecond >= 1, 'pico de chamadas por linha');
check(report.areas.find((a) => a.area === '88')?.received >= 6, 'origem por DDD');
check(report.heatmap.reduce((n, c) => n + c.calls, 0) >= 6, 'mapa de calor por dia e hora');
check(report.causes.some((c) => c.cause === 'desligada por atendente/supervisão') && !report.causes.some((c) => c.cause.includes(ana.user.name)), 'motivos de encerramento sem nomes');
check(report.averageHandleSeconds >= 0 && typeof report.total.received === 'number', 'totais continuam no relatório');
const csv = (await http('GET', `/api/voice/reports.csv?from=${today}&to=${today}`, null, sup.accessToken)).data;
check(['\r\nfila,entradas', '\r\ntempo_do_atendente,', '\r\nmotivo_de_pausa,', '\r\nlinha,recebidas', '\r\nddd,recebidas'].every((s) => csv.includes(s)) && csv.includes('Indicadores'), 'planilha traz filas, atendentes, pausas, linhas e DDD');

// ---------------- Envio por e-mail ----------------
const emailCh = await http('POST', '/api/channels', {
  type: 'email', name: 'Relatórios',
  settings: { departmentMenu: false, defaultDepartmentId: D.Suporte, email: { address: 'relatorios@loja.test', fromName: 'Central', imapHost: 'localhost', imapPort: 1999, imapSecure: false, smtpHost: 'localhost', smtpPort: SMTP_PORT, smtpSecurity: 'none' } },
  secrets: { password: 'senha' },
}, A);
check(emailCh.status === 201, 'canal de e-mail para enviar');
const sched = { enabled: true, frequency: 'daily', hour: 0, recipients: ['gestor@loja.test', 'GESTOR@loja.test'], channelId: emailCh.data.id };
const save = (body, t = A) => http('PUT', '/api/voice/reports/schedule', body, t);
check((await save(sched, sup.accessToken)).status === 403, 'só o administrador agenda o envio');
check((await save({ ...sched, recipients: [] })).status === 400, 'sem destino, não liga');
check((await save({ ...sched, recipients: ['nao-e-email'] })).status === 400, 'destino inválido recusado');
check((await save({ ...sched, channelId: CH })).status === 400, 'canal que não é de e-mail recusado');
const saved = await save(sched);
check(saved.status === 200 && saved.data.recipients.length === 1 && saved.data.channels.some((c) => c.id === emailCh.data.id), 'agendamento salvo, sem destino repetido');
await sleep(2500);
check(mails.length === 0, 'ao ligar, não reenvia o período que já passou');
const now = await http('POST', '/api/voice/reports/schedule/send', {}, A);
check(now.status === 201, 'enviar agora');
await until(() => mails.length === 1, 'e-mail');
const m = mails[0]?.mail;
check(mails[0]?.env.rcptTo.map((r) => r.address).join() === 'gestor@loja.test' && m.subject.startsWith('Relatório de telefonia'), 'e-mail chega ao destino');
check(m.attachments.length === 1 && m.attachments[0].filename.endsWith('.csv') && m.attachments[0].content.toString('utf8').includes('tipo,item,recebidas') && m.text.includes('Recebidas:'), 'com resumo no texto e planilha anexa');
check((await http('POST', '/api/voice/reports/schedule/send', {}, A)).status === 400, 'envio manual repetido em seguida é recusado');
await db.query(`UPDATE tenants SET settings = jsonb_set(settings, '{voiceReport,lastSent}', '"daily:2000-01-01"') WHERE settings ? 'voiceReport'`);
await until(() => mails.length === 2, 'envio agendado', 8000);
check(mails.length === 2, 'o envio agendado sai sozinho quando há período pendente');
await sleep(2200);
check(mails.length === 2, 'e não repete o mesmo período');
check((await db.query(`SELECT settings->'voiceReport'->>'lastSent' AS s FROM tenants WHERE settings ? 'voiceReport'`)).rows[0].s.startsWith('daily:20'), 'período enviado fica registrado');
await save({ ...sched, enabled: false });
const audit = (await db.query(`SELECT DISTINCT action FROM audit_logs WHERE action LIKE 'voice.report%'`)).rows.map((r) => r.action);
check(['voice.report_schedule', 'voice.report_send'].every((a) => audit.includes(a)), 'agendamento e envio auditados');

for (const u of [ana, bruno, sup, admin]) await setState(u, 'offline');
await http('DELETE', `/api/voice/queues/${Q}`, null, A);
await http('PATCH', `/api/channels/${emailCh.data.id}`, { active: false }, A);
smtp.close();
await db.end();
console.log(fails ? `\n${fails} FALHA(S)` : '\nIndicadores de telefonia: todos os testes passaram.');
process.exit(fails ? 1 : 0);
