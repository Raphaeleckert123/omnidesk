// Ligações reais: Asterisk de verdade + API + telefones SIP de teste (sipphone.py). Rodado por asterisk.test.sh.
// "Operadora" = telefone sem registro em 127.0.0.2 (o IP cadastrado no tronco); "mesa" = telefone de mesa.
import { spawn, execFileSync } from 'node:child_process';
import { openSync, readFileSync } from 'node:fs';
import { createSocket } from 'node:dgram';
import { createServer } from 'node:net';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';

const require = createRequire(new URL('../apps/api/package.json', import.meta.url));
const { Client } = require('pg');
const API = process.env.API_URL ?? 'http://localhost:3001';
const { WORK, AST_CONF, DATABASE_URL, SEED_PASSWORD } = process.env;
const MYIP = process.env.VOIP_DEVICE_HOST.split(':')[0];
const PHONE = fileURLToPath(new URL('./sipphone.py', import.meta.url));
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
let fails = 0;
const check = (c, l) => { console.log(`${c ? 'OK  ' : 'FALHA'} ${l}`); if (!c) fails++; };
const http = async (method, path, body, token) => {
  const r = await fetch(API + path, { method, headers: { ...(body ? { 'Content-Type': 'application/json' } : {}), ...(token ? { Authorization: `Bearer ${token}` } : {}) }, body: body ? JSON.stringify(body) : undefined });
  const t = await r.text(); let data; try { data = JSON.parse(t); } catch { data = t; }
  return { status: r.status, data };
};
const cli = (cmd) => execFileSync('asterisk', ['-C', AST_CONF, '-rx', cmd]).toString();
const until = async (fn, ms = 20_000, step = 300) => { const end = Date.now() + ms; while (Date.now() < end) { const v = await fn(); if (v) return v; await sleep(step); } return null; };
const procs = [];
const logs = [];
const phone = (name, args) => {
  const out = openSync(`${WORK}/${name}.log`, 'w');
  procs.push(spawn('python3', ['-u', PHONE, ...args], { stdio: ['ignore', out, out] }));
  logs.push(name);
};
/** Quadros com fala que o telefone ouviu (dito por ele ao fim da ligação). */
const heardSpeech = (name) => until(async () => readFileSync(`${WORK}/${name}.log`, 'utf8').match(/voz=(\d+)/)?.[1], 10_000);
const desk = (name, port, c, extra = []) => phone(name, ['--server', `${MYIP}:15060`, '--bind', `${MYIP}:${port}`, '--user', c.username, `--password=${c.password}`, '--life', '300', ...extra]);
const carrier = (name, port, extra = []) => phone(name, ['--server', '127.0.0.1:15060', '--bind', `127.0.0.2:${port}`, '--password', 'x', '--no-register', '--life', '300', ...extra]);
/** Um pedido SIP solto, de um endereço escolhido; devolve a primeira linha da resposta. */
const probe = (from, user = 'estranho') => new Promise((resolve) => {
  const s = createSocket('udp4');
  const done = (v) => { clearTimeout(timer); s.close(); resolve(v); };
  const timer = setTimeout(() => done('sem resposta'), 4000);
  s.on('message', (m) => done(m.toString().split('\r\n')[0]));
  s.bind(0, from, () => {
    const port = s.address().port;
    s.send([`INVITE sip:1130000000@127.0.0.1:15060 SIP/2.0`, `Via: SIP/2.0/UDP ${from}:${port};branch=z9hG4bKsonda${port};rport`, 'Max-Forwards: 70',
      `From: <sip:${user}@${from}>;tag=1`, 'To: <sip:1130000000@127.0.0.1>', `Call-ID: sonda-${port}`, 'CSeq: 1 INVITE', `Contact: <sip:${user}@${from}:${port}>`, 'Content-Length: 0', '', ''].join('\r\n'), 15060, '127.0.0.1');
  });
});

/** Operadora de mentira para o registro: aceita ou recusa o REGISTER e responde ao teste de contato. */
const operator = (port, mode) => {
  const seen = [];
  const answer = (msg) => {
    const method = msg.split(' ')[0];
    if (!/^[A-Z]+ sips?:/.test(msg) || method === 'ACK') return null; // sinais de "continuo aqui" (só quebras de linha)
    seen.push(msg.split('\r\n')[0]);
    const get = (h) => msg.split('\r\n').filter((l) => l.toLowerCase().startsWith(`${h}:`));
    const refused = method === 'REGISTER' && op.mode === 'recusa';
    return [`SIP/2.0 ${refused ? '403 Forbidden' : '200 OK'}`, ...get('via'), ...get('from'), `${get('to')[0]};tag=op${port}`, ...get('call-id'), ...get('cseq'),
      ...(method === 'REGISTER' && !refused ? [`${get('contact')[0]};expires=300`] : []), 'Content-Length: 0', '', ''].join('\r\n');
  };
  const udp = createSocket('udp4');
  udp.on('message', (m, from) => { const r = answer(m.toString()); if (r) udp.send(r, from.port, from.address); });
  udp.bind(port, '127.0.0.5');
  const tcp = createServer((c) => c.on('error', () => {}).on('data', (d) => { const r = answer(d.toString()); if (r) c.write(r); })).listen(port, '127.0.0.5');
  const op = { mode, seen, close: () => { udp.close(); tcp.close(); tcp.unref(); } };
  return op;
};

const { deviceNetAllowed } = await import(new URL('../apps/api/dist/voice/trunk-rules.js', import.meta.url));
check(['192.168.0.0/24', '10.0.0.0/8', '200.1.2.0/24', '200.1.2.3'].every(deviceNetAllowed)
  && !['0.0.0.0/0', '::/0', '200.1.0.0/16', '127.0.0.1', '192.168.0.0/4', '10.0.0.0/33', 'casa'].some(deviceNetAllowed),
  'rede de aparelhos: a local pode ser ampla, a pública só /24, "qualquer um" nunca');

const db = new Client({ connectionString: DATABASE_URL });
await db.connect();
const login = async (who) => (await http('POST', '/api/auth/login', { email: `${who}@teste.invalid`, password: SEED_PASSWORD })).data.accessToken;
try {
  const [admin, ana, bruno] = [await login('admin'), await login('ana'), await login('bruno')];
  const dept = (await http('GET', '/api/departments', undefined, admin)).data.find((d) => d.name.startsWith('Suporte'));
  // A operadora precisa estar no ar antes de a linha ser criada: o Asterisk consulta o tronco e marca como fora quem não responde.
  carrier('operadora-atende', 5060, ['--user', 'operadora']);
  await sleep(500);
  const ch = await http('POST', '/api/channels', {
    type: 'voice', name: 'Linha de teste',
    settings: { trunk: { host: '127.0.0.2', register: false }, defaultDepartmentId: dept.id, voice: { record: true, outbound: { enabled: true, manualDial: 'everyone' } } },
  }, admin);
  check(ch.status === 201, `linha criada (${ch.status})`);

  // ---- Telefone de mesa
  const creds = await http('POST', '/api/voice/device', undefined, ana);
  check(creds.status === 201 && /^d_[0-9a-f]{32}$/.test(creds.data.username) && creds.data.password?.length === 24, 'o atendente gera o acesso do aparelho');
  check((await http('PUT', '/api/voice/device', { device: 'desk' }, ana)).data.device === 'desk', 'e escolhe atender no telefone de mesa');
  check((await http('GET', '/api/voice/me', undefined, ana)).data.device === 'desk', 'o painel sabe onde o ramal toca');
  const offline = await http('PUT', '/api/voice/me/state', { status: 'available' }, ana);
  check(offline.status === 400 && /telefone de mesa/.test(offline.data.message), 'aparelho desligado: não fica disponível');
  desk('mesa-ana', 5070, creds.data, ['--life', '600', '--expires', '600']); // o teste passa de 2 minutos e este telefone não renova o registro
  check(!!(await until(async () => (await http('GET', '/api/voice/device', undefined, ana)).data.online)), 'o aparelho registra no Asterisk com a senha do painel');
  check((await http('PUT', '/api/voice/me/state', { status: 'available' }, ana)).data.status === 'available', 'fica disponível sem o telefone do navegador');
  check(cli('pjsip show endpoints').includes(creds.data.username), 'o Asterisk aceitou a configuração gerada');

  // ---- ACL
  check((await probe('127.0.0.1')).startsWith('SIP/2.0 403'), 'ACL: endereço que não é operadora nem rede liberada é recusado');
  // 127.0.0.3 passa na ACL (rede liberada), mas não é operadora: saber o nome do tronco não pode bastar para entrar.
  const byName = await probe('127.0.0.3', `t_${ch.data.id.replaceAll('-', '')}`);
  check(byName.startsWith('SIP/2.0 401'), `o nome do tronco sozinho não abre a entrada de chamadas (${byName})`);

  // ---- Entrada: operadora (G.711 µ-law) -> fila -> aparelho (A-law)
  carrier('operadora', 5080, ['--user', '5551988887777', '--pcmu', '--dial', '1130000000', '--talk', '12']);
  check(!!(await until(async () => (await http('GET', '/api/voice/me', undefined, ana)).data.status === 'oncall', 25_000)), 'ligação de fora chega ao aparelho e é atendida');
  await sleep(5000);
  const rows = cli('pjsip show channelstats').split('\n').filter((l) => /\s(alaw|ulaw)\s/.test(l));
  const counts = rows.map((l) => { const n = l.trim().split(/\s+/); const i = n.findIndex((x) => /^(alaw|ulaw)$/.test(x)); return { rx: Number(n[i + 1]?.replace('K', '000')), tx: Number(n[i + 5]?.replace('K', '000')) }; });
  check(counts.length === 2 && counts.every((c) => c.rx > 150 && c.tx > 150), `áudio nos dois sentidos nas duas pontas ${JSON.stringify(counts)}`);
  check(!!(await until(async () => (await http('GET', '/api/voice/me', undefined, ana)).data.status !== 'oncall', 25_000)), 'a operadora desliga e o atendente é liberado');
  const call = await until(async () => (await db.query(`SELECT * FROM voice_calls WHERE direction <> 'out' ORDER BY "startedAt" DESC LIMIT 1`)).rows.find((r) => r.status === 'completed'));
  check(!!call && call.talkSeconds >= 3, `registrada como atendida (${call?.status}, ${call?.talkSeconds}s)`);
  // Linha que grava: antes de tocar no atendente, quem ligou ouve o aviso (cerca de 3 s de fala, em quadros de 20 ms).
  const heardIn = Number(await heardSpeech('operadora'));
  check(heardIn > 50, `quem ligou ouviu o aviso de gravação (${heardIn} quadros com fala)`);
  check(!!(await until(async () => (await db.query(`SELECT 1 FROM messages WHERE "conversationId" = $1 AND meta->>'recordingName' IS NOT NULL`, [call?.conversationId])).rows[0], 25_000)), 'a gravação vai para a conversa');

  // ---- Saída: o botão Ligar toca o aparelho e depois a operadora
  await http('PUT', '/api/voice/me/state', { status: 'available' }, ana);
  const out = await http('POST', '/api/voice/calls/outbound', { number: '51 99999-0000' }, ana);
  check(out.status === 201, `o atendente clica em ligar (${out.status} ${out.status === 201 ? '' : JSON.stringify(out.data)})`);
  check(!!(await until(async () => (await db.query('SELECT status FROM voice_calls WHERE id = $1', [out.data.callId])).rows[0]?.status === 'answered', 25_000)), 'o aparelho toca, a operadora atende e as duas pontas se juntam');
  await sleep(2000);
  await sleep(1000);
  check((await http('POST', `/api/voice/calls/${out.data.callId}/hangup`, undefined, ana)).status < 300, 'desliga pelo painel');
  check(!!(await until(async () => (await db.query(`SELECT 1 FROM voice_calls WHERE id = $1 AND status = 'completed'`, [out.data.callId])).rows[0])), 'saída encerrada e registrada');
  const heardOut = Number(await heardSpeech('operadora-atende'));
  check(heardOut > 50, `na ligação de saída o cliente também ouve o aviso (${heardOut} quadros com fala)`);
  // E o aviso fica na própria gravação: é a prova de que o cliente foi avisado.
  const recorded = await until(async () => (await db.query('SELECT "conversationId" AS conv, "recordingMediaId" AS media FROM voice_calls WHERE id = $1 AND "recordingMediaId" IS NOT NULL', [out.data.callId])).rows[0], 25_000);
  const audioUrl = recorded && (await http('GET', `/api/conversations/${recorded.conv}/messages`, undefined, admin)).data.find((m) => m.mediaId === recorded.media)?.media?.url;
  // Guardada compactada (Opus): abre em WAV de 16 kHz para procurar a fala.
  const { opusToWav } = await import(new URL('../apps/api/dist/media/audio/opus-codec.js', import.meta.url));
  const stored = audioUrl ? Buffer.from(await (await fetch(API + audioUrl)).arrayBuffer()) : Buffer.alloc(0);
  check(stored.subarray(0, 4).toString('latin1') === 'OggS', `a gravação de verdade do Asterisk é guardada compactada (${stored.length} bytes)`);
  const wav = opusToWav(stored) ?? Buffer.alloc(0);
  let spoken = 0;
  for (let i = 44; i + 640 <= wav.length; i += 640) {
    // Quadros de 20 ms com volume de fala (o silêncio compactado tem um resto de ruído baixo).
    let sum = 0;
    for (let n = 0; n < 320; n++) sum += wav.readInt16LE(i + n * 2) ** 2;
    if (Math.sqrt(sum / 320) > 200) spoken++;
  }
  check(spoken > 50, `o aviso está dentro da gravação (${spoken} quadros com fala)`);

  // Várias seguidas: o cliente precisa ouvir em todas (parte delas ficava muda quando a ponte passava a gravar).
  const carrierRx = () => [...readFileSync(`${WORK}/operadora-atende.log`, 'utf8').matchAll(/fim rx=(\d+)/g)].map((m) => Number(m[1]));
  for (let i = 0; i < 6; i++) {
    await http('PUT', '/api/voice/me/state', { status: 'available' }, ana);
    const more = await http('POST', '/api/voice/calls/outbound', { number: `51 99999-002${i}` }, ana);
    await until(async () => (await db.query('SELECT status FROM voice_calls WHERE id = $1', [more.data.callId])).rows[0]?.status === 'answered', 25_000, 100);
    await sleep(1500);
    await http('POST', `/api/voice/calls/${more.data.callId}/hangup`, undefined, ana);
    await until(async () => carrierRx().length >= i + 2, 10_000, 100);
  }
  const heardEach = carrierRx().map((total, i, all) => total - (all[i - 1] ?? 0));
  check(heardEach.length === 7 && heardEach.every((packets) => packets > 40), `o cliente recebe áudio em todas as ligações de saída (${heardEach.join(', ')})`);

  // ---- Linha reserva: a operadora da linha responde 503 e a ligação sai pela outra
  const broken = await http('POST', '/api/channels', {
    type: 'voice', name: 'Linha com defeito',
    settings: { trunk: { host: '127.0.0.4', register: false }, defaultDepartmentId: dept.id, voice: { outbound: { enabled: true, manualDial: 'everyone', backupChannelId: ch.data.id } } },
  }, admin);
  check(broken.status === 201, `segunda linha, com a primeira como reserva (${broken.status})`);
  phone('operadora-com-defeito', ['--server', '127.0.0.1:15060', '--bind', '127.0.0.4:5060', '--user', 'defeito', '--password', 'x', '--no-register', '--life', '300', '--reject', '503 Service Unavailable']);
  await sleep(1500); // o Asterisk carrega o tronco novo
  await http('PUT', '/api/voice/me/state', { status: 'available' }, ana);
  const via = await http('POST', '/api/voice/calls/outbound', { channelId: broken.data.id, number: '51 99999-0001' }, ana);
  check(via.status === 201 && !!(await until(async () => (await db.query('SELECT status FROM voice_calls WHERE id = $1', [via.data.callId])).rows[0]?.status === 'answered', 25_000)), 'a operadora dá erro 503 e o cliente é atendido pela linha reserva');
  check(!!(await db.query(`SELECT 1 FROM audit_logs WHERE action = 'voice.outbound_backup' AND "entityId" = $1`, [via.data?.callId])).rows[0], 'o uso da reserva fica na auditoria');
  await http('POST', `/api/voice/calls/${via.data?.callId}/hangup`, undefined, ana);
  await until(async () => (await db.query(`SELECT 1 FROM voice_calls WHERE id = $1 AND status = 'completed'`, [via.data?.callId])).rows[0]);

  // ---- Número de saída do ramal: o que chega na operadora
  const [N1, N2] = ['555133330001', '555133330002'];
  const rangs = () => [...readFileSync(`${WORK}/operadora-atende.log`, 'utf8').matchAll(/^tocando (.*) pai=(.*)$/gm)].map((m) => ({ from: m[1], pai: m[2] }));
  const numbered = (extra) => http('PATCH', `/api/channels/${ch.data.id}`, { settings: { trunk: { host: '127.0.0.2', register: false, username: 'conta123', fromNumbers: [{ number: N1 }, { number: N2 }], fromNumber: N1, ...extra } } }, admin);
  const talkOut = async (id) => {
    await until(async () => (await db.query('SELECT status FROM voice_calls WHERE id = $1', [id])).rows[0]?.status === 'answered', 25_000, 100);
    const got = rangs().at(-1);
    await http('POST', `/api/voice/calls/${id}/hangup`, undefined, ana);
    await until(async () => (await db.query('SELECT 1 FROM voice_calls WHERE id = $1 AND "endedAt" IS NOT NULL', [id])).rows[0]);
    return got;
  };
  const dialAs = async (n) => {
    await http('PUT', '/api/voice/me/state', { status: 'available' }, ana);
    const c = await http('POST', '/api/voice/calls/outbound', { channelId: ch.data.id, number: n }, ana);
    return c.status === 201 ? talkOut(c.data.callId) : { from: JSON.stringify(c.data), pai: '' };
  };
  const me = (await http('GET', '/api/voice/numbers', undefined, admin)).data.extensions.find((x) => x.name.startsWith('Ana'));
  check(rangs().every((x) => !x.pai), 'linha sem número: nada além da conta vai para a operadora');
  check((await numbered({})).status === 200 && (await http('PUT', '/api/voice/numbers', { userIds: [me.userId], channelId: ch.data.id, number: N2 }, admin)).status === 200, 'número de saída dado ao ramal');
  await sleep(1500);
  let sip = await dialAs('51 99999-0031');
  check(sip.from.includes('<sip:conta123@') && sip.pai.includes(`<sip:${N2}@`) && !/anonymous/i.test(sip.from), `a operadora recebe a conta no From e o número do ramal no P-Asserted-Identity (${sip.from.split(';')[0]} | ${sip.pai})`);
  await numbered({ callerIdMode: 'from' });
  await sleep(1500);
  sip = await dialAs('51 99999-0032');
  check(sip.from.includes(`<sip:${N2}@`) && !sip.pai, `linha no outro modo: o número vai no From (${sip.from.split(';')[0]})`);

  // ---- Telefone de mesa ou ATA ligando para fora pelo teclado
  await http('PUT', '/api/voice/me/state', { status: 'offline' }, ana);
  desk('mesa-disca', 5074, creds.data, ['--no-register', '--dial', '051999990033', '--talk', '5']);
  const byDesk = await until(async () => (await db.query(`SELECT * FROM voice_calls WHERE "toNumber" = '+5551999990033' AND status = 'answered'`)).rows[0], 25_000);
  check(!!byDesk && byDesk.fromNumber === N2 && rangs().at(-1).from.includes(`<sip:${N2}@`), 'discado no teclado do aparelho: o cliente atende e vê o número do ramal');
  const deskEnd = await until(async () => (await db.query(`SELECT * FROM voice_calls WHERE "toNumber" = '+5551999990033' AND status = 'completed'`)).rows[0], 25_000);
  const heardDesk = Number(await heardSpeech('mesa-disca'));
  check(!!deskEnd && deskEnd.talkSeconds >= 3 && heardDesk > 50, `com áudio, aviso de gravação e registro (${deskEnd?.talkSeconds}s, ${heardDesk} quadros com fala no aparelho)`);
  check((await http('GET', '/api/voice/me', undefined, ana)).data.status === 'offline', 'e quem estava fora do PABX continua fora');
  desk('mesa-exterior', 5076, creds.data, ['--no-register', '--dial', '0015125550100', '--talk', '3']);
  check(!!(await until(() => /ligação recusada \d+/.test(readFileSync(`${WORK}/mesa-exterior.log`, 'utf8')))) && !rangs().some((x) => /5125550100/.test(x.from)), 'ligação internacional discada no aparelho é recusada');

  // ---- Endereço do aparelho: descoberto sozinho; travado, só vale dali
  const place = async () => (await http('GET', '/api/voice/numbers', undefined, admin)).data.extensions.find((x) => x.userId === me.userId).desk;
  const where = await place();
  check(where.ip === MYIP && where.online && !where.moved, `a central descobriu o endereço do aparelho sozinha (${where.ip})`);
  check((await http('PUT', `/api/voice/devices/${me.userId}`, { action: 'lock', ip: MYIP }, admin)).status === 200, 'ramal travado neste aparelho');
  await sleep(1500);
  phone('mesa-intruso', ['--server', '127.0.0.1:15060', '--bind', '127.0.0.3:5078', '--user', creds.data.username, `--password=${creds.data.password}`, '--no-register', '--dial', '51999990034', '--talk', '3', '--life', '8']);
  check(!!(await until(() => /senha recusada/.test(readFileSync(`${WORK}/mesa-intruso.log`, 'utf8')))), 'de outro endereço, nem com a senha certa');
  desk('mesa-certa', 5079, creds.data, ['--no-register', '--dial', '51999990035', '--talk', '2']);
  check(!!(await until(async () => (await db.query(`SELECT 1 FROM voice_calls WHERE "toNumber" = '+5551999990035' AND status = 'completed'`)).rows[0], 25_000)), 'do endereço travado, continua ligando');
  check(!(await db.query(`SELECT 1 FROM voice_calls WHERE "toNumber" = '+5551999990034'`)).rows.length, 'a ligação do intruso não existiu');
  await http('PUT', `/api/voice/devices/${me.userId}`, { action: 'unlock' }, admin);
  await numbered({ username: undefined, fromNumbers: [], fromNumber: undefined });
  await sleep(1500);

  // ---- Entre dois aparelhos: o colega disca o ramal no teclado
  const bcreds = await http('POST', '/api/voice/device', undefined, bruno);
  await http('PUT', '/api/voice/device', { device: 'desk' }, bruno);
  await sleep(1500);
  const ext = (await http('GET', '/api/voice/extensions', undefined, ana)).data.find((x) => x.name.startsWith('Ana')).number;
  desk('mesa-bruno', 5072, bcreds.data, ['--dial', ext, '--talk', '6']);
  const last = async (status) => (await db.query('SELECT status FROM voice_internal_calls ORDER BY "startedAt" DESC LIMIT 1')).rows.find((r) => r.status === status);
  check(!!(await until(() => last('answered'), 25_000)), 'ramal discado no teclado do aparelho é atendido');
  check(!!(await until(() => last('completed'))), 'e fica no histórico de ramais');

  // ---- Diagnóstico das linhas: o que o Asterisk sabe sobre cada operadora
  const aceita = operator(5062, 'aceita');
  const recusa = operator(5064, 'recusa');
  const secrets = { sipPassword: 'senha-de-teste-123' };
  const mkLine = async (name, trunk) => (await http('POST', '/api/channels', { type: 'voice', name, settings: { trunk, defaultDepartmentId: dept.id }, secrets }, admin)).data;
  const tcp = await mkLine('Registro TCP', { host: '127.0.0.5', port: 5062, transport: 'tcp', register: true, username: 'linhatcp' });
  const nega = await mkLine('Senha errada', { host: '127.0.0.5', port: 5064, register: true, username: 'linhanega' });
  const muda = await mkLine('Operadora muda', { host: '127.0.0.5', port: 5066, register: true, username: 'linhamuda' });
  const tls = [];
  const tlsServer = createServer((c) => c.on('error', () => {}).on('data', (d) => { tls.push(d[0]); c.destroy(); })).listen(5068, '127.0.0.5');
  await mkLine('Registro TLS', { host: '127.0.0.5', port: 5068, transport: 'tls', register: true, username: 'linhatls' });
  const lineOf = async (id) => (await http('GET', '/api/voice/lines/status', undefined, admin)).data.find((l) => l.channelId === id);
  const reaches = async (id, level, title, ms = 90_000) => {
    const ok = await until(async () => { const l = await lineOf(id); return l?.level === level && title.test(l.title) && l; }, ms, 1000);
    return [!!ok, ok ? ok.title : JSON.stringify(await lineOf(id))];
  };
  let [ok, seen] = await reaches(tcp.id, 'ok', /Registrada/);
  check(ok, `linha TCP registrada na operadora (${seen})`);
  check(aceita.seen.some((l) => /^REGISTER sip:127\.0\.0\.5:5062;transport=tcp /.test(l)), 'o registro TCP sai com ";transport=tcp" (o ";" não vira comentário)');
  check(!!(await until(async () => tls[0] === 0x16, 30_000)), 'o registro TLS abre uma conexão cifrada com a operadora');
  tlsServer.close();
  [ok, seen] = await reaches(nega.id, 'error', /recusou o registro/);
  check(ok, `operadora que responde 403: registro recusado (${seen})`);
  [ok, seen] = await reaches(muda.id, 'error', /não responde/);
  check(ok, `operadora fora do ar: não responde (${seen})`);
  [ok, seen] = await reaches(ch.data.id, 'ok', /responde/);
  check(ok, `linha sem registro, operadora respondendo (${seen})`);

  // Corrigida a senha, salvar a linha tenta de novo na hora (sem esperar os 10 minutos).
  recusa.mode = 'aceita';
  await http('PATCH', `/api/channels/${nega.id}`, { secrets: { sipPassword: 'senha-corrigida-456' } }, admin);
  [ok, seen] = await reaches(nega.id, 'ok', /Registrada/, 30_000);
  check(ok, `corrigida a linha, registra ao salvar (${seen})`);

  // Saída recusada pela operadora: o motivo aparece na tela da linha.
  const barrada = (await http('POST', '/api/channels', {
    type: 'voice', name: 'Saída recusada',
    settings: { trunk: { host: '127.0.0.4', port: 5070, register: false }, defaultDepartmentId: dept.id, voice: { outbound: { enabled: true, manualDial: 'everyone' } } },
  }, admin)).data;
  phone('operadora-recusa', ['--server', '127.0.0.1:15060', '--bind', '127.0.0.4:5070', '--user', 'recusa', '--password', 'x', '--no-register', '--life', '300', '--reject', '403 Forbidden']);
  [ok, seen] = await reaches(barrada.id, 'ok', /responde/);
  check(ok, `linha nova pronta para discar (${seen})`);
  await http('PUT', '/api/voice/me/state', { status: 'available' }, ana);
  const denied = await http('POST', '/api/voice/calls/outbound', { channelId: barrada.id, number: '51 99999-0009' }, ana);
  const failure = await until(async () => (await lineOf(barrada.id))?.lastFailure, 25_000, 500);
  check(denied.status === 201 && /recusada pelo número chamado ou pela operadora/.test(failure?.reason ?? ''), `saída recusada: o motivo fica na linha (${failure?.reason ?? JSON.stringify(denied.data)})`);
  aceita.close();
  recusa.close();

  // ---- Remover o acesso
  await http('DELETE', '/api/voice/device', undefined, ana);
  check(!!(await until(async () => !cli('pjsip show endpoints').includes(creds.data.username))), 'removido o acesso, o ramal do aparelho some do Asterisk');
} catch (e) {
  console.log('ERRO', e.stack);
  fails++;
}
for (const p of procs) p.kill('SIGKILL');
await db.end();
if (fails) for (const n of logs) console.log(`--- ${n}:`, readFileSync(`${WORK}/${n}.log`, 'utf8').trim().split('\n').join(' | '));
console.log(fails ? `\n${fails} falha(s)` : '\nPABX com Asterisk real: todos os testes passaram');
process.exit(fails ? 1 : 0);
