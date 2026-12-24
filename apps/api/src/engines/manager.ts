// Gerente dos motores: um processo pequeno que atende a porta da API, entrega cada conexão a um motor (processo com a
// API inteira) e liga ou desliga motores conforme o uso (policy.ts). Fica dentro do contêiner da API: não precisa de
// acesso ao Docker do servidor, que valeria tanto quanto a senha de root.
import { fork, type ChildProcess } from 'node:child_process';
import { createServer, type Socket } from 'node:net';
import { freeMemoryMb, machineMeter, memoryMb, usableCores } from './measure.js';
import { engineLimit, engineRoom, engineStart, pickEngine, RULES, ScalePolicy, type Rules, type Shortage } from './policy.js';
import { SHORTAGE_TEXT, type EnginesState, type FromEngine, type ToEngine } from './protocol.js';

const env = (name: string, fallback: number) => { const v = Number(process.env[name]); return process.env[name] && Number.isFinite(v) ? v : fallback; };
const TICK_MS = env('ENGINE_TICK_MS', 5_000);
/** Memória livre (MB) abaixo da qual não se liga mais um. */
const FREE_MB = 700;
/** Motor sem dar sinal por tantas medidas está travado de tão ocupado: conta como cheio. */
const SILENT_TICKS = 4;
/** Tempo para um motor dispensado sair por bem. */
const LEAVE_LIMIT_MS = 120_000;

/** Quantos motores usar aqui. Com vários contêineres da API (API_INSTANCES), a divisão já é fixa: um em cada. */
export function engineRange(): { min: number; max: number; cores: number } {
  const c = usableCores();
  if (env('API_INSTANCES', 1) > 1) return { min: 1, max: 1, cores: c };
  const max = engineLimit(c, memoryMb(), env('API_ENGINES_MAX', 0));
  return { min: Math.min(max, Math.max(1, Math.floor(env('API_ENGINES_MIN', engineStart(c, max))))), max, cores: c };
}

interface Engine {
  id: number; proc: ChildProcess; status: 'starting' | 'on' | 'leaving'; since: number;
  load: number; leader: boolean; screens: number; connections: number; heard: number;
}

export async function manage(range: ReturnType<typeof engineRange>, port: number, host: string | undefined) {
  const { min, max } = range;
  const upMs = env('ENGINE_UP_MS', RULES.upMs);
  const rules: Rules = { ...RULES, up: env('ENGINE_UP_LOAD', RULES.up), upMs, rushMs: Math.min(RULES.rushMs, upMs), downMs: env('ENGINE_DOWN_MS', RULES.downMs) };
  const policy = new ScalePolicy(min, max, rules);
  const engines = new Map<number, Engine>();
  const changes: EnginesState['changes'] = [];
  let lastShortage: EnginesState['lastShortage'] = null;
  /** Quantos deveriam estar ligados (para repor o que cair). */
  let wanted = min;
  let seq = 0, stopping = false, cpu = 0;

  const list = () => [...engines.values()];
  const on = () => list().filter((e) => e.status === 'on');
  const tell = (e: Engine, m: ToEngine, socket?: Socket) => { if (e.proc.connected) e.proc.send(m, socket, {}, () => undefined); };
  /** O registro (tela e arquivo) é escrito por um motor, no formato dos outros. */
  const note = (text: string, warn = false) => { const e = on()[0]; if (e) tell(e, { t: 'note', text, warn }); else console.log(`[Motores] ${text}`); };
  const changed = (from: number, to: number, text: string) => {
    changes.unshift({ at: Date.now(), from, to, text });
    changes.length = Math.min(changes.length, 20);
    note(`${text}: ${from} → ${to}`);
  };
  const state = (): EnginesState => ({
    automatic: max > min, min, max, cores: range.cores, cpu, shortage: policy.shortage, lastShortage, changes,
    engines: list().map(({ id, load, leader, screens, status, since }) => ({ id, load, leader, screens, status, since })),
  });

  function start(): Promise<Engine> {
    const id = ++seq;
    const proc = fork(new URL('../main.js', import.meta.url), { env: { ...process.env, OMNI_ENGINE: String(id) }, stdio: ['ignore', 'inherit', 'inherit', 'ipc'] });
    const e: Engine = { id, proc, status: 'starting', since: Date.now(), load: 0, leader: false, screens: 0, connections: 0, heard: Date.now() };
    engines.set(id, e);
    return new Promise((resolve, reject) => {
      proc.on('message', (m: FromEngine) => {
        e.heard = Date.now();
        if (m.t === 'ready') { e.status = 'on'; e.since = e.heard; resolve(e); }
        else { e.load = m.load; e.leader = m.leader; e.screens = m.screens; e.connections = m.connections; }
      });
      proc.on('error', reject);
      proc.once('exit', (code, signal) => {
        engines.delete(id);
        reject(new Error(`o motor ${id} saiu ao subir`));
        if (stopping || e.status === 'leaving') return;
        // Sem nenhum outro, quem decide é o Docker (reinicia o contêiner), como sempre foi.
        if (!on().length) return stop(code || 1);
        if (e.status === 'on') void replace(id, signal ?? `código ${code}`);
      });
    });
  }
  /** Um motor caiu e os outros seguem atendendo: repõe, esperando mais a cada tentativa. */
  async function replace(id: number, why: string) {
    note(`O motor ${id} parou sozinho (${why}). Os outros seguem atendendo e ele será reposto`, true);
    for (let wait = 1_000; !stopping && list().length < wanted; wait = Math.min(60_000, wait * 2)) {
      await new Promise((r) => setTimeout(r, wait));
      if (!stopping && list().length < wanted) await start().catch(() => undefined);
    }
  }

  async function up(count: number) {
    const old = on(), from = old.length;
    wanted = from + count;
    const born = (await Promise.allSettled(Array.from({ length: count }, start))).filter((r) => r.status === 'fulfilled').length;
    if (born < count) { wanted = from + born; note(`Não consegui ligar ${count - born > 1 ? `${count - born} motores` : 'mais um motor'}`, true); }
    if (!born) return;
    policy.reset();
    changed(from, from + born, `Muito movimento, liguei mais ${born > 1 ? `${born} motores` : 'um motor'}`);
    // Cada um dos antigos solta a parte que cabe aos novos.
    for (const e of old) if (e.status === 'on') tell(e, { t: 'shed', share: born / (from + born) });
  }
  function down(id: number) {
    const e = engines.get(id), from = on().length;
    if (!e || from <= min) return;
    e.status = 'leaving';
    wanted = from - 1;
    policy.reset();
    changed(from, from - 1, 'Movimento calmo, desliguei um motor');
    tell(e, { t: 'drain' });
    setTimeout(() => { if (engines.has(id)) e.proc.kill('SIGKILL'); }, LEAVE_LIMIT_MS).unref();
  }

  const server = createServer({ pauseOnConnect: true, noDelay: true }, (socket) => {
    const e = pickEngine(on());
    if (!e) { socket.destroy(); return; }
    e.connections++;
    tell(e, { t: 'conn' }, socket);
  });

  function stop(code: number) {
    if (stopping) return;
    stopping = true;
    server.close();
    if (!engines.size) process.exit(code);
    for (const e of list()) {
      e.proc.once('exit', () => { if (!engines.size) process.exit(code); });
      e.proc.kill('SIGTERM');
    }
  }
  for (const s of ['SIGTERM', 'SIGINT'] as const) process.on(s, () => stop(0));

  // O primeiro sobe sozinho: é ele que aplica as migrações do banco.
  try { await start(); } catch { return; }
  for (let i = 1; i < min; i++) await start().catch(() => undefined);

  await new Promise<void>((resolve, reject) => {
    server.once('error', (err: NodeJS.ErrnoException) => {
      // '::' aceita IPv6 e IPv4; em sistemas sem IPv6, só IPv4.
      if (host || err.code !== 'EAFNOSUPPORT') return reject(err);
      server.listen(port, '0.0.0.0', resolve);
    });
    server.listen(port, host ?? '::', resolve);
  });
  note(max > min ? `Escala automática ligada: de ${min} a ${max} motores (${range.cores} núcleos)` : `${min} motores`);

  const machine = machineMeter();
  let growing = false, warned: Shortage | null = null;
  setInterval(() => {
    cpu = machine();
    const ready = on(), at = Date.now();
    if (!growing && list().every((e) => e.status !== 'starting')) {
      const sample = ready.map((e) => ({ id: e.id, leader: e.leader, load: at - e.heard > SILENT_TICKS * TICK_MS ? 1 : e.load }));
      const d = policy.push(at, sample, cpu, freeMemoryMb() < FREE_MB);
      if (policy.shortage) lastShortage = { at, reason: policy.shortage };
      if (policy.shortage && policy.shortage !== warned) note(SHORTAGE_TEXT[policy.shortage], true);
      warned = policy.shortage;
      if (d?.do === 'up') { growing = true; void up(engineRoom(d.count, range.cores * (1 - cpu), freeMemoryMb() - FREE_MB)).finally(() => { growing = false; }); }
      else if (d?.do === 'down') down(d.id);
      else if (d?.do === 'rebalance') tell(engines.get(d.id)!, { t: 'shed', share: 0.3 });
    }
    const s = state();
    for (const e of ready) tell(e, { t: 'state', state: s });
  }, TICK_MS);
}
