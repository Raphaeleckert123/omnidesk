// Escala automática dos motores (instâncias da API): a regra de decisão com o relógio simulado, e o gerente de verdade
// com processos de verdade: liga sob carga, divide as telas, repõe o que cai e desliga sem derrubar nenhum pedido.
// Precisa de DATABASE_URL, REDIS_URL e segredos como os outros testes, com a porta da API livre.
import { spawn } from 'node:child_process';
import { Agent, request } from 'node:http';
import { io } from 'socket.io-client';
import { engineLimit, engineRoom, engineStart, pickEngine, ScalePolicy } from '../apps/api/dist/engines/policy.js';

let fails = 0;
const check = (cond, label) => { console.log(`${cond ? 'OK  ' : 'FALHA'} ${label}`); if (!cond) fails++; };
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const MIN = 60_000;

// ---------- Quantos cabem ----------
check(engineLimit(4, 16_000) === 3 && engineLimit(8, 32_000) === 6 && engineLimit(2, 8_000) === 1 && engineLimit(1, 2_000) === 1, 'máximo pelo servidor: 4 núcleos = 3, 8 = 6, 2 ou menos = 1');
check(engineLimit(8, 3_000) === 2 && engineLimit(64, 256_000) === 8, 'pouca memória reduz; nunca mais de 8 (conexões do banco)');
check(engineStart(4, 3) === 3 && engineStart(8, 6) === 3 && engineStart(16, 8) === 4 && engineStart(4, 2) === 2 && engineStart(2, 1) === 1 && engineStart(8, 1) === 1, 'começa com 3 motores a partir de 4 núcleos, 4 num servidor grande; com menos se a memória ou o .env não deixam');
check(engineLimit(8, 32_000, 2) === 2 && engineLimit(2, 4_000, 20) === 8, 'o número escolhido no .env manda, até 8');

// ---------- Quando ligar e desligar ----------
/** Anda no tempo de 5 em 5 s com a mesma ocupação e devolve a primeira decisão. */
function run(p, from, minutes, loads, { cpu = 0.5, leader = 1, memory = false } = {}) {
  for (let t = from; t <= from + minutes * MIN; t += 5_000) {
    const d = p.push(t, loads.map((load, i) => ({ id: i + 1, load, leader: i + 1 === leader })), cpu, memory);
    if (d) return { ...d, after: (t - from) / MIN, at: t };
  }
  return null;
}
let p = new ScalePolicy(1, 3);
let d = run(p, 0, 10, [0.8]);
check(d?.do === 'up' && d.count === 1 && d.after === 2, `80% por 2 minutos: liga mais um (aos ${d?.after} min)`);
check(run(new ScalePolicy(1, 3), 0, 60, [0.65]) === null, '65%: fica como está');
p = new ScalePolicy(1, 3);
run(p, 0, 1, [0.8]);
check(run(p, 65_000, 1.5, [0.2]) === null && p.shortage === null, 'pico de 1 minuto a 80% não liga nada');
p = new ScalePolicy(1, 3);
d = run(p, 0, 10, [0.97]);
check(d?.do === 'up' && d.after * 60 === 10, `começo de turno, motor travado de tão cheio: liga mais um em ${d?.after * 60} s`);
p.reset();
d = run(p, d.at + 5_000, 10, [0.97, 0.9]);
check(d?.do === 'up' && d.count === 1 && d.after * 60 === 10, `continua cheio com dois: o terceiro vem ${d?.after * 60} s depois`);
p = new ScalePolicy(1, 3);
run(p, 0, 1 / 12, [0.99]);
check(run(p, 10_000, 2, [0.2]) === null, 'susto de 5 segundos não liga nada');
p = new ScalePolicy(4, 8);
d = run(p, 0, 10, [0.97, 0.95, 0.99, 0.96]);
check(d?.do === 'up' && d.count === 4, `servidor grande com quatro motores cheios: liga ${d?.count} de uma vez, até o máximo`);
check(run(new ScalePolicy(3, 5), 0, 10, [0.97, 0.95, 0.99])?.count === 2, 'nunca passa do máximo');
check(engineRoom(4, 9.5, 20_000) === 4 && engineRoom(4, 2.4, 20_000) === 2 && engineRoom(4, 9.5, 900) === 2 && engineRoom(4, 0.5, 100) === 1, 'e só os que cabem nos núcleos parados e na memória livre');
p = new ScalePolicy(1, 3);
check(run(p, 0, 10, [0.9], { cpu: 0.95 }) === null && p.shortage === 'cpu', 'processador do servidor cheio: não liga outro, avisa');
p = new ScalePolicy(1, 3);
check(run(p, 0, 10, [0.9], { memory: true }) === null && p.shortage === 'memory', 'sem memória livre: não liga outro, avisa');
p = new ScalePolicy(1, 3);
check(run(p, 0, 10, [0.85, 0.9, 0.85]) === null && p.shortage === 'max', 'já no máximo e cheio: hora de aumentar o servidor');
run(p, 11 * MIN, 5, [0.3, 0.3, 0.3]);
check(p.shortage === null, 'aliviou: o aviso de agora sai');
p = new ScalePolicy(1, 3);
d = run(p, 0, 60, [0.1, 0.2, 0.05], { leader: 3 });
check(d?.do === 'down' && d.id === 1 && d.after >= 30 && d.after <= 33, `calmo por 30 minutos: desliga o mais folgado que não comanda as ligações (motor ${d?.id}, aos ${d?.after.toFixed(1)} min)`);
p = new ScalePolicy(1, 3);
run(p, 0, 25, [0.1, 0.1]);
run(p, 25 * MIN + 5_000, 4, [0.6, 0.6]);
check(run(p, 29 * MIN + 10_000, 20, [0.1, 0.1]) === null, 'voltou a encher no meio: a contagem dos 30 minutos recomeça');
check(run(new ScalePolicy(2, 3), 0, 90, [0.02, 0.02]) === null, 'nunca abaixo do mínimo');
check(run(new ScalePolicy(1, 3), 0, 90, [0.3, 0.3]) === null, 'não desliga se o que sobra ficaria apertado (sem liga e desliga)');
d = run(new ScalePolicy(1, 3), 0, 10, [0.85, 0.2, 0.2]);
check(d?.do === 'rebalance' && d.id === 1, 'um cheio e os outros folgados: divide as telas em vez de ligar outro');
check(pickEngine([{ load: 0.5, connections: 40 }, { load: 0.1, connections: 0 }]).connections === 0, 'conexão nova vai para o motor recém-ligado');
check(pickEngine([{ load: 0.9, connections: 20 }, { load: 0.2, connections: 24 }]).load === 0.2, 'e evita o que está ocupado, mesmo com menos conexões');

// ---------- O gerente de verdade ----------
const PORT = Number(process.env.MOTORES_PORT ?? 3051), API = `http://127.0.0.1:${PORT}`, PW = process.env.SEED_PASSWORD;
const DIR = new URL('../apps/api', import.meta.url).pathname;
let out = '';
const boot = (extra) => {
  const c = spawn('node', ['dist/start.js'], { cwd: DIR, env: { ...process.env, PORT: String(PORT), API_INSTANCES: '', API_ENGINES_MIN: '1', API_ENGINES_MAX: '3', ENGINE_TICK_MS: '250', ENGINE_UP_MS: '2000', ENGINE_DOWN_MS: '6000', ENGINE_LEAVE_MS: '1500', ENGINE_UP_LOAD: '0.5', ...extra } });
  c.stdout.on('data', (b) => { out += b; });
  c.stderr.on('data', (b) => { out += b; });
  c.done = new Promise((r) => c.once('exit', (code, sig) => r({ code, sig })));
  return c;
};
const until = async (fn, ms, every = 100) => { const t0 = Date.now(); let v; do { v = await fn(); if (v) return v; await sleep(every); } while (Date.now() - t0 < ms); return v; };
const health = async () => fetch(`${API}/api/health`).then((r) => r.ok, () => false);
const json = async (method, path, body, token) => { const r = await fetch(API + path, { method, headers: { 'Content-Type': 'application/json', ...(token ? { Authorization: `Bearer ${token}` } : {}) }, body: body ? JSON.stringify(body) : undefined }); return { status: r.status, data: await r.json().catch(() => null) }; };

const child = boot();
process.on('exit', () => child.kill('SIGKILL'));
check(!!(await until(health, 60_000)), 'sobe com um motor e atende na porta da API');
const admin = (await json('POST', '/api/auth/login', { email: 'admin@teste.invalid', password: PW })).data;
const ana = (await json('POST', '/api/auth/login', { email: 'ana@teste.invalid', password: PW })).data;
const state = async () => (await json('GET', '/api/engines', undefined, admin.accessToken)).data?.state;
const st0 = await until(state, 5_000);
check(st0?.engines.length === 1 && st0.max === 3 && st0.automatic, 'a tela mostra 1 motor, com até 3');
check((await json('GET', '/api/engines', undefined, ana.accessToken)).status === 403, 'atendente não vê os motores');

// Telas abertas. Todas precisam receber todos os avisos, uma vez só, não importa o motor.
const screens = Array.from({ length: 40 }, () => io(`${API}/agents`, { auth: { token: admin.accessToken }, transports: ['websocket'], forceNew: true, reconnectionDelay: 100, reconnectionDelayMax: 400 }));
let drops = 0;
for (const s of screens) s.on('disconnect', () => { drops++; });
check(!!(await until(() => screens.every((s) => s.connected), 10_000)), '40 telas conectadas');
const online = () => screens.every((s) => s.connected);
const everyoneHears = async () => {
  const got = new Map(screens.map((s) => [s, 0]));
  const on = screens.map((s) => { const f = () => got.set(s, got.get(s) + 1); s.on('incident', f); return f; });
  await json('PUT', '/api/incidents/config', { autoQueueAbove: 0, recoverBelow: 0, cooldownMin: 10, defaultMessage: `Aviso de teste ${Date.now()}`, resolutionMessage: 'Normalizado' }, admin.accessToken);
  const r = await json('POST', '/api/incidents', { title: 'Teste de motores', message: 'Aviso de teste dos motores' }, admin.accessToken);
  await sleep(700);
  const first = [...got.values()];
  await json('POST', '/api/incidents/resolve', { message: 'Normalizado' }, admin.accessToken);
  await sleep(300);
  screens.forEach((s, i) => s.off('incident', on[i]));
  return { ok: r.status < 300, first };
};
const base = await everyoneHears();
check(base.ok && base.first.every((n) => n === base.first[0] && n > 0), `com 1 motor, as 40 telas recebem o aviso (${new Set(base.first).size === 1 ? base.first[0] : 'diferente'} por tela)`);

// Movimento: pedidos sem parar, por conexões reaproveitadas (como o Caddy faz), contando qualquer erro.
const agent = new Agent({ keepAlive: true, maxSockets: 60 });
let hits = 0, resets = 0; const errors = [];
let pace = 0, running = true;
const one = () => new Promise((resolve) => {
  const r = request({ port: PORT, host: '127.0.0.1', path: '/api/health', agent }, (res) => { res.resume(); res.on('end', () => { hits++; if (res.statusCode !== 200) errors.push(res.statusCode); resolve(); }); });
  r.on('error', (e) => {
    // Motor derrubado à força no meio de um pedido: o proxy repete em outro. Em troca normal não pode acontecer.
    if (r.reusedSocket && e.code === 'ECONNRESET') { resets++; return void one().then(resolve); }
    errors.push(e.code); resolve();
  });
  r.end();
});
const workers = Array.from({ length: 60 }, async () => { while (running) { await one(); if (pace) await sleep(pace); } });

const up3 = await until(async () => { const s = await state(); return s?.engines.filter((e) => e.status === 'on').length === 3 ? s : null; }, 90_000, 300);
check(!!up3, `sob carga, os motores sobem sozinhos até 3 (${up3?.changes.map((c) => `${c.from}→${c.to}`).reverse().join(', ')})`);
const split = await until(async () => { const s = await state(); return online() && s?.engines.length === 3 && s.engines.every((e) => e.screens >= 5) ? s : null; }, 20_000, 300);
check(!!split, `as telas se dividem entre os motores (${(split ?? (await state()))?.engines.map((e) => e.screens).join(', ')})`);
check(errors.length === 0 && resets === 0 && hits > 1_000, `subindo de 1 para 3: ${hits} pedidos, ${errors.length} erros, ${resets} conexões cortadas ${[...new Set(errors)].join(' ')}`);
pace = 400;
const wide = await everyoneHears();
check(online() && wide.first.every((n) => n === base.first[0]), `com 3 motores, cada tela recebe o aviso uma vez só (${[...new Set(wide.first)].join('/')})`);

// Um motor cai de repente.
const pids = () => { const r = spawn('pgrep', ['-P', String(child.pid)]); let t = ''; r.stdout.on('data', (b) => { t += b; }); return new Promise((ok) => r.once('close', () => ok(t.trim().split('\n').filter(Boolean).map(Number)))); };
const boss = async () => (await state())?.engines.find((e) => e.leader)?.id;
const before = await pids(), commander = await until(boss, 20_000, 300);
check(!!commander, `um deles comanda as ligações (motor ${commander})`);
check(before.length === 3, 'são três processos');
errors.length = 0;
process.kill(before[commander === 3 ? 1 : 2], 'SIGKILL');
await sleep(400);
check(await health(), 'um motor derrubado à força: a API segue atendendo');
const back = await until(async () => { const now = await pids(); const s = await state().catch(() => null); return now.length === 3 && !now.includes(before[commander === 3 ? 1 : 2]) && s?.engines.filter((e) => e.status === 'on').length === 3; }, 40_000, 300);
check(!!back, 'e é reposto sozinho');
check(!!(await until(online, 10_000)), 'as telas dele voltam sozinhas nos outros');

// Calmaria: desliga um por vez até sobrar um, com pedidos chegando o tempo todo.
errors.length = 0; hits = 0; resets = 0;
const down1 = await until(async () => { const s = await state(); return s?.engines.length === 1 ? s : null; }, 90_000, 300);
check(!!down1, 'na calmaria, desligam um por vez até sobrar um');
check(errors.length === 0 && resets === 0 && hits > 200, `descendo de 3 para 1: ${hits} pedidos, ${errors.length} erros, ${resets} conexões cortadas ${[...new Set(errors)].join(' ')}`);
check(down1?.engines[0].id === commander && (await boss()) === commander, 'quem comanda as ligações nunca foi desligado');
check(!!(await until(online, 10_000)), 'todas as telas conectadas no que ficou');
running = false; await Promise.all(workers); agent.destroy();
const last = await everyoneHears();
check(last.first.every((n) => n === base.first[0]), 'e recebendo os avisos');
check(/Escala automática ligada: de 1 a 3 motores/.test(out) && /liguei mais um motor: 1 → 2/.test(out) && /desliguei um motor: 2 → 1/.test(out) && /parou sozinho/.test(out), 'tudo fica no registro');
for (const s of screens) s.close();

// Desligar o serviço (docker stop) encerra tudo, sem processo perdido.
const t0 = Date.now(), kids = await pids();
child.kill('SIGTERM');
const end = await Promise.race([child.done, sleep(9_500).then(() => null)]);
const alive = kids.filter((pid) => { try { process.kill(pid, 0); return true; } catch { return false; } });
check(end?.code === 0 && kids.length === 1 && !alive.length, `parar o serviço fecha os motores em ${((Date.now() - t0) / 1000).toFixed(1)} s`);

// Erro que impede a subida: sai com erro, como antes, para o Docker e o atualizador perceberem.
const bad = boot({ DATABASE_URL: 'postgres://ninguem:errada@127.0.0.1:1/nada', DB_RETRY: '0' });
const quit = await Promise.race([bad.done, sleep(45_000).then(() => null)]);
if (!quit) bad.kill('SIGKILL');
check(!!quit && quit.code !== 0, `sem banco, sai com erro (${quit?.code})`);

console.log(fails ? `\n${fails} falha(s)` : '\nTodos os testes dos motores passaram');
if (fails) console.log(out.split('\n').filter((l) => /Motores|ERROR|Error/.test(l)).slice(-30).join('\n'));
process.exit(fails ? 1 : 0);
