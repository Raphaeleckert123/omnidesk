// Teste de carga de um call center: atendentes com o painel aberto e clientes escrevendo pelo WhatsApp ao mesmo tempo, subindo
// em degraus até o limite. Cada atendente simulado faz os mesmos pedidos que o painel de verdade (apps/web, tela de atendimento).
// Roda pelo tests/carga.sh. Ajustes: DEGRAUS="50,100,200" SEGUNDOS=30 CONVERSAS=4 INTERVALO=30 MESMO_IP=1 BACKUP=1
import pg from 'pg';
import { createHmac } from 'node:crypto';
import { lookup } from 'node:dns/promises';
import { appendFileSync, existsSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { startMock } from '../mock-servers.mjs';

// Um endereço por motor (MOTORES=3 no carga.sh sobe três): cada atendente fica num deles, como faz o balanceador de verdade.
const APIS = (await lookup(new URL(process.env.API_URL).hostname, { all: true })).map((a) => `http://${a.address}:${new URL(process.env.API_URL).port}`).sort();
let volta = 0;
const DEGRAUS = (process.env.DEGRAUS ?? '50,100,200').split(',').map(Number), SEG = Number(process.env.SEGUNDOS ?? 30), AQUECE = Number(process.env.AQUECE ?? 8);
const CONVERSAS = Number(process.env.CONVERSAS ?? 4), INTERVALO = Number(process.env.INTERVALO ?? 30) * 1000, SETOR = Number(process.env.SETOR ?? 40);
const MESMO_IP = process.env.MESMO_IP === '1', NOME = process.env.NOME ?? '', BACKUP = process.env.BACKUP === '1';
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const pct = (a, p) => { const s = [...a].sort((x, y) => x - y); return s.length ? s[Math.min(s.length - 1, Math.floor(s.length * p))] : 0; };
const db = new pg.Pool({ connectionString: process.env.DATABASE_URL, max: 4 });
await startMock(4010);

// ---- Medidas do degrau atual
let m = null;
const zera = () => { m = { t: {}, erros: {}, voltas: 0, pedidos: 0, inicio: Date.now(), msgs: 0 }; };
zera();
const anota = (k, ms) => { (m.t[k] ??= []).push(ms); };
async function http(kind, method, path, { body, token, ip, raw, headers, quem, api = APIS[volta++ % APIS.length] } = {}) {
  const h = { ...headers };
  if (body !== undefined) h['Content-Type'] = 'application/json';
  if (token) h.Authorization = `Bearer ${token}`;
  if (ip) h['X-Forwarded-For'] = ip;
  const t0 = performance.now(), dono = m;
  let status = 0, data = null, cookie;
  const pede = async () => {
    const r = await fetch(api + path, { method, headers: h, body: raw ?? (body !== undefined ? JSON.stringify(body) : undefined), signal: AbortSignal.timeout(30_000) });
    cookie = r.headers.getSetCookie()[0]?.split(';')[0];
    status = r.status; const txt = await r.text(); try { data = JSON.parse(txt); } catch { data = txt; }
  };
  try {
    await pede();
    // Como o painel: acesso vencido (15 minutos), renova e repete o pedido. A espera conta no tempo.
    if (status === 401 && quem && (await quem.renova())) { h.Authorization = `Bearer ${quem.token}`; await pede(); }
  } catch { status = 0; }
  if (dono === m) {
    m.pedidos++;
    if (status >= 200 && status < 300) anota(kind, performance.now() - t0);
    else { const k = `${kind} ${status || 'sem resposta'}${data?.message ? ` (${String(data.message).slice(0, 70)})` : ''}`; m.erros[k] = (m.erros[k] ?? 0) + 1; }
  }
  return { status, data, cookie };
}

// ---- Preparação: empresa, setores de 40 pessoas e canal de WhatsApp
const senha = process.env.SEED_PASSWORD;
const entrar = (email, ip) => http('login', 'POST', '/api/auth/login', { body: { email, password: senha }, ip });
const admin = (await entrar('admin@teste.invalid', '10.250.0.1')).data.accessToken;
const adm = { token: admin, ip: '10.250.0.1' };
const tenant = (await db.query('SELECT "tenantId" t, "passwordHash" h FROM users WHERE email = \'ana@teste.invalid\'')).rows[0];
await db.query(`UPDATE tenants SET settings = coalesce(settings, '{}'::jsonb) || '{"flood":{"enabled":true,"perContactPerMin":60,"newPerMin":100000}}'::jsonb WHERE id = $1`, [tenant.t]);
const wa = (await http('prep', 'POST', '/api/channels', { ...adm, body: { type: 'whatsapp', name: `Carga ${Date.now()}`, settings: { phoneNumberId: String(Date.now()), wabaId: '556', departmentMenu: false }, secrets: { accessToken: 'token-teste', appSecret: 'app-carga' } } })).data;
const setores = [];
async function setor(i) {
  if (setores[i]) return setores[i];
  return (setores[i] = (await db.query(`INSERT INTO departments ("tenantId", name, position, distribution) VALUES ($1, $2, 90, 'manual') RETURNING id`, [tenant.t, `Cobrança ${Date.now()}-${i}`])).rows[0].id);
}
let wn = 0;
const envios = new Map(); // texto único → hora do envio, para medir a entrega na tela do atendente
function cliente(fone, texto) {
  const raw = JSON.stringify({ entry: [{ changes: [{ value: { metadata: { phone_number_id: wa.settings.phoneNumberId }, contacts: [{ wa_id: fone, profile: { name: `Devedor ${fone.slice(-5)}` } }], messages: [{ id: `wamid.${wa.id}.${++wn}`, from: fone, type: 'text', text: { body: texto } }] } }] }] });
  return http('mensagem do cliente (webhook)', 'POST', `/api/webhooks/whatsapp/${wa.publicKey}`, { raw, headers: { 'Content-Type': 'application/json', 'X-Hub-Signature-256': 'sha256=' + createHmac('sha256', 'app-carga').update(raw).digest('hex') } });
}

// ---- Atendente: painel aberto (Socket.IO falado direto, leve) e os pedidos que a tela faz
const PAINEL = process.env.PAINEL ?? 'novo';
class Atendente {
  constructor(i) { this.i = i; this.ip = MESMO_IP ? '203.0.113.50' : `10.${10 + (i >> 16)}.${(i >> 8) & 255}.${i & 255}`; this.convs = []; this.vivo = true; this.api = APIS[i % APIS.length]; }
  get auth() { return { token: this.token, ip: this.ip, api: this.api, quem: this }; }
  /** Vários pedidos ao mesmo tempo dividem a mesma renovação, e muita gente junta espera a vez, como em apps/web/src/lib/api.ts. */
  renova() {
    return this.renovando ??= (async () => {
      for (let k = 0; k < 4; k++) {
        const r = await http('renovar o acesso', 'POST', '/api/auth/refresh', { ip: this.ip, api: this.api, headers: { Cookie: this.cookie } });
        if (r.status === 200) { this.token = r.data.accessToken; this.cookie = r.cookie ?? this.cookie; return true; }
        if (r.status !== 429) return false;
        await sleep(5000 * (0.5 + Math.random()));
      }
      return false;
    })().finally(() => { this.renovando = null; });
  }
  async entra() {
    const dep = await setor(Math.floor(this.i / SETOR));
    const email = `carga-${wa.id.slice(0, 8)}-${this.i}@teste.invalid`;
    this.id = (await db.query(`INSERT INTO users ("tenantId", name, email, "passwordHash", role, "maxConcurrent", "agentStatus") VALUES ($1, $2, $3, $4, 'agent', 50, 'available') RETURNING id`, [tenant.t, `Atendente ${this.i}`, email, tenant.h])).rows[0].id;
    await db.query('INSERT INTO department_members ("tenantId", "departmentId", "userId") VALUES ($1, $2, $3)', [tenant.t, dep, this.id]);
    for (let k = 0; !this.token && k < 8; k++) { const r = await entrar(email, `10.200.${this.i >> 8}.${this.i & 255}`); this.token = r.data?.accessToken; this.cookie = r.cookie; if (!this.token) await sleep(2000); }
    if (!this.token) throw new Error('login falhou');
    await this.conecta();
    void this.recarrega();
    if (PAINEL !== 'antigo') setInterval(() => { if (this.vivo) void this.recarrega(); }, 60_000 + Math.random() * 30_000);
    // Atendimentos em andamento, já com este atendente. Clientes que já têm histórico no banco.
    for (let c = 0; c < CONVERSAS; c++) {
      const n = 1 + this.i * CONVERSAS + c, fone = `5511${900000000 + n}`;
      const ct = (await db.query(`INSERT INTO contacts ("tenantId", "channelType", "externalId", name, phone) VALUES ($1, 'whatsapp', $2, $3, $2) ON CONFLICT ("tenantId", "channelType", "externalId") DO UPDATE SET name = excluded.name RETURNING id`, [tenant.t, fone, `Devedor ${n}`])).rows[0].id;
      const cv = (await db.query(`INSERT INTO conversations ("tenantId", "contactId", "channelId", "departmentId", "assignedUserId", status, "lastMessageAt", "assignedAt", "lastInboundAt") VALUES ($1, $2, $3, $4, $5, 'open', now(), now(), now()) RETURNING id`, [tenant.t, ct, wa.id, dep, this.id])).rows[0].id;
      this.convs.push({ id: cv, fone });
    }
    for (const c of this.convs) void this.conversa(c);
  }
  conecta() {
    return new Promise((ok, erro) => {
      const ws = new WebSocket(`${this.api.replace('http', 'ws')}/socket.io/?EIO=4&transport=websocket`); this.ws = ws;
      const prazo = setTimeout(() => erro(new Error('socket não conectou')), 20_000);
      ws.onmessage = ({ data }) => {
        if (data[0] === '0') ws.send(`40/agents,${JSON.stringify({ token: this.token })}`);
        else if (data === '2') ws.send('3');
        else if (data.startsWith('40/agents')) { clearTimeout(prazo); ok(); }
        else if (/^4[14]\/agents/.test(data)) { void this.renova(); ws.close(); } // recusada ou derrubada pelo servidor: acesso vencido
        else if (data.startsWith('42/agents,')) { const [ev, p] = JSON.parse(data.slice(10)); this.evento(ev, p); }
      };
      // Como o painel: caiu (motor desligado ou telas redivididas), volta sozinho em 1 a 3 segundos.
      ws.onclose = () => {
        if (!this.vivo || this.ws !== ws) return;
        m.voltas++;
        const tenta = async () => { await this.renovando; if (this.vivo) this.conecta().catch(() => setTimeout(tenta, 1000 + Math.random() * 2000)); };
        setTimeout(tenta, 500 + Math.random() * 1000);
      };
      ws.onerror = () => erro(new Error('socket recusado'));
    });
  }
  evento(ev, p) {
    if (ev === 'message' && p.message?.senderType === 'contact') {
      const t = envios.get(p.message.body);
      if (t) { envios.delete(p.message.body); if (t >= m.inicio) anota('entrega na tela do atendente', Date.now() - t); }
    }
    // Painel antigo: qualquer aviso refazia as listas. O novo usa o próprio aviso (apps/web/src/lib/inbox-lists.ts).
    if (PAINEL === 'antigo' && (ev === 'message' || ev === 'conversation')) { clearTimeout(this.timer); this.timer = setTimeout(() => void this.recarrega(), 250); }
  }
  recarrega() {
    const vistas = PAINEL === 'antigo' ? ['mine', 'queue', 'closed'] : ['mine', 'queue'];
    return Promise.all([...(PAINEL === 'antigo' ? [http('lista', 'GET', '/api/voice/internal-calls?limit=100', this.auth)] : []), ...vistas.map((v) => http('lista', 'GET', `/api/conversations?view=${v}`, this.auth))]);
  }
  async conversa(c) {
    await sleep(Math.random() * INTERVALO);
    while (this.vivo) {
      const t0 = Date.now(), texto = `Sobre a parcela, código ${this.i}-${++wn}-${t0}`;
      envios.set(texto, t0); m.msgs++;
      void cliente(c.fone, texto);
      await sleep(3000 + Math.random() * INTERVALO * 0.4); // lê, abre a conversa e responde
      if (!this.vivo) return;
      await Promise.all([http('abrir conversa', 'GET', `/api/conversations/${c.id}`, this.auth), http('abrir conversa', 'GET', `/api/conversations/${c.id}/messages`, this.auth), http('abrir conversa', 'GET', `/api/conversations/${c.id}/history`, this.auth)]);
      if (Math.random() < 0.1) await http('procurar no histórico', 'GET', `/api/conversations/${c.id}/history/search?q=desconto`, this.auth);
      m.msgs++;
      await http('resposta do atendente', 'POST', `/api/conversations/${c.id}/messages`, { ...this.auth, body: { body: 'Consigo 12% de desconto à vista. Posso gerar o boleto?' } });
      await sleep(Math.max(0, INTERVALO * (0.7 + Math.random() * 0.6) - (Date.now() - t0)));
    }
  }
}

// ---- Degraus
const uso = (de, ate) => { // consumo dos contêineres (gravado pelo carga.sh)
  if (!existsSync('/saida/uso.txt')) return {};
  const MB = { KiB: 1 / 1024, MiB: 1, GiB: 1024 }, partes = {};
  for (const l of readFileSync('/saida/uso.txt', 'utf8').split('\n')) {
    const [t, nome, cpu, mem] = l.split('|'); const ts = Number(t) * 1000;
    if (ts < de || ts > ate || !nome || !mem) continue;
    // Vários motores no mesmo instante somam.
    const [, n, un] = /^([\d.]+)(\w+)/.exec(mem) ?? [, 0, 'MiB'];
    const p = ((partes[nome] ??= {})[t] ??= { cpu: 0, mem: 0 }); p.cpu += parseFloat(cpu); p.mem += Number(n) * (MB[un] ?? 0);
  }
  const media = (v, k) => Math.round(v.reduce((a, b) => a + b[k], 0) / v.length);
  return Object.fromEntries(Object.entries(partes).map(([k, v]) => [k, { cpu: media(Object.values(v), 'cpu'), memMB: media(Object.values(v), 'mem') }]));
};
const estadoBackup = () => (existsSync('/saida/backup-rodando') ? 'rodou o tempo todo' : existsSync('/saida/backup-fim') && readFileSync('/saida/backup-fim', 'utf8').trim() === 'ok' ? 'terminou antes' : 'FALHOU');
const time = [], linhas = [];
console.log(`${APIS.length > 1 ? `${APIS.length} APIs. ` : ""}Cada atendente: ${CONVERSAS} conversas ao mesmo tempo, uma mensagem do cliente a cada ~${INTERVALO / 1000} s em cada uma. Painel ${PAINEL}.${MESMO_IP ? ' Todos no mesmo IP (escritório com uma internet só).' : ''}`);
for (const n of DEGRAUS) {
  const t0 = Date.now(); zera();
  while (time.length < n) {
    const lote = Array.from({ length: Math.min(10, n - time.length) }, (_, k) => new Atendente(time.length + k));
    time.push(...lote); await Promise.all(lote.map((a) => a.entra()));
  }
  const login = m.t.login ?? [];
  if (BACKUP) { writeFileSync('/saida/pedir-backup', ''); for (let i = 0; i < 40 && !existsSync('/saida/backup-rodando'); i++) await sleep(500); }
  await sleep(AQUECE * 1000);
  const ligados = async () => { // quantos motores estão atendendo agora (só a API com escala automática sabe dizer)
    const r = await fetch(APIS[0] + '/api/engines', { headers: { Authorization: `Bearer ${(await entrar('admin@teste.invalid', '10.250.0.1')).data?.accessToken}` } }).then((x) => x.json(), () => null);
    return r?.state?.engines?.filter((e) => e.status === 'on').length ?? null;
  };
  const de = await ligados();
  zera(); const ini = Date.now();
  await sleep(SEG * 1000);
  const r = m, fim = Date.now(); zera(); await sleep(1500); const ate = await ligados();
  const u = uso(ini, fim), s = (fim - ini) / 1000;
  const errosN = Object.values(r.erros).reduce((a, b) => a + b, 0);
  const linha = { nome: NOME, motores: APIS.length, motoresDe: de, motoresAte: ate, inicio: ini, fim, atendentes: n, painel: PAINEL, mesmoIp: MESMO_IP, backup: BACKUP ? estadoBackup() : 'não', pedidosPorSegundo: Math.round(r.pedidos / s), mensagensPorMinuto: Math.round(r.msgs / s * 60),
    tempos: Object.fromEntries(Object.entries(r.t).map(([k, v]) => [k, { n: v.length, p50: Math.round(pct(v, 0.5)), p95: Math.round(pct(v, 0.95)), p99: Math.round(pct(v, 0.99)) }])), erros: r.erros, reconexoes: r.voltas, erroPct: +(errosN / Math.max(1, r.pedidos) * 100).toFixed(2), uso: u, loginP95: Math.round(pct(login, 0.95)) };
  linhas.push(linha); appendFileSync('/saida/resultados.jsonl', JSON.stringify(linha) + '\n');
  console.log(`\n${n} atendentes${BACKUP ? ` (backup: ${linha.backup})` : ''} · ${linha.pedidosPorSegundo} pedidos/s · ${linha.mensagensPorMinuto} mensagens/min · erros ${linha.erroPct}% · preparado em ${((ini - t0) / 1000).toFixed(0)} s`);
  for (const [k, v] of Object.entries(linha.tempos)) console.log(`   ${k.padEnd(32)} p50 ${String(v.p50).padStart(5)} ms  p95 ${String(v.p95).padStart(5)} ms  p99 ${String(v.p99).padStart(5)} ms  (${v.n})`);
  if (errosN) console.log('   erros:', JSON.stringify(r.erros));
  if (de) console.log(`   motores ligados: ${de === ate ? de : `${de} no começo, ${ate} no fim`}`);
  if (r.voltas) console.log(`   telas que trocaram de motor e voltaram sozinhas: ${r.voltas}`);
  console.log('   processador:', Object.entries(u).map(([k, v]) => `${k} ${v.cpu}%`).join(' · ') || 'sem medida');
  const lento = linha.tempos['resposta do atendente']?.p95 ?? 99999;
  if (process.env.PARAR !== '0' && (lento > 3000 || linha.erroPct > 5)) { console.log(`\nLimite encontrado em ${n} atendentes (${lento > 3000 ? 'resposta acima de 3 s' : 'mais de 5% de erros'}).`); break; }
}
for (const a of time) { a.vivo = false; a.ws?.close(); }
await db.query(`UPDATE conversations SET status = 'closed' WHERE "channelId" = $1 AND status <> 'closed'`, [wa.id]);
rmSync('/saida/pedir-backup', { force: true });
process.exit(0);
