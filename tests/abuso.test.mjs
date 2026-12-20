// Sinais de abuso: caminho de varredura, login antigo e chave de API inexistente bloqueiam o IP, registram na auditoria e avisam o administrador.
// Usuário legítimo nunca é afetado. Roda depois do seed.
import { createRequire } from 'node:module';
import { io } from 'socket.io-client';

const require = createRequire(new URL('../apps/api/package.json', import.meta.url));
const { Client } = require('pg');
const API = process.env.API_URL ?? 'http://localhost:3001';
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
let fails = 0;
const check = (c, l) => { console.log(`${c ? 'OK  ' : 'FALHA'} ${l}`); if (!c) fails++; };
// Cada chamada pode simular um IP público diferente (a API confia no X-Forwarded-For vindo do localhost).
async function http(method, path, body, token, ip) {
  const h = {};
  if (body !== undefined) h['Content-Type'] = 'application/json';
  if (token) h.Authorization = `Bearer ${token}`;
  if (ip) h['X-Forwarded-For'] = ip;
  const r = await fetch(API + path, { method, headers: h, body: body !== undefined ? JSON.stringify(body) : undefined });
  const t = await r.text(); let data; try { data = JSON.parse(t); } catch { data = t; }
  return { status: r.status, data };
}
const until = async (fn, ms = 8000) => { const end = Date.now() + ms; for (;;) { const v = await fn(); if (v || Date.now() > end) return v; await sleep(200); } };
const login = async (email, ip) => (await http('POST', '/api/auth/login', { email, password: process.env.SEED_PASSWORD }, undefined, ip));

const db = new Client({ connectionString: process.env.DATABASE_URL });
await db.connect();
const admin = (await login('admin@teste.invalid', '198.51.100.1')).data.accessToken;
const alerts = [];
const sock = io(API + '/agents', { auth: { token: admin }, transports: ['websocket'] });
sock.on('security_alert', (a) => alerts.push(a));
await new Promise((r) => sock.on('connect', r));
await sleep(300);

// ---- Scanner de caminho
const SCAN = '203.0.113.10';
check((await http('GET', '/api/health', undefined, undefined, SCAN)).status === 200, 'IP novo acessa normalmente');
const bait = await http('GET', '/.env', undefined, undefined, SCAN);
check(bait.status === 200 && JSON.stringify(bait.data ?? bait.text ?? '').includes('odk_'), '/.env parece existir (conteúdo plausível)');
check(!JSON.stringify(bait.data ?? bait.text ?? '').includes(process.env.JWT_ACCESS_SECRET ?? 'x-nunca'), 'o conteúdo falso não traz segredo real');
check((await http('GET', '/api/health', undefined, undefined, SCAN)).status === 404, 'o IP que pediu /.env fica bloqueado');
check((await http('GET', '/api/health', undefined, undefined, '203.0.113.11')).status === 200, 'outro IP continua liberado');
for (const [i, p] of ['/wp-login.php', '/phpmyadmin/index.php', '/.git/config', '/actuator/env', '/cgi-bin/x.sh'].entries()) {
  const ip = `203.0.113.${30 + i}`;
  await http('GET', p, undefined, undefined, ip);
  check((await http('GET', '/api/health', undefined, undefined, ip)).status === 404, `scanner em ${p} é bloqueado`);
}
await http('GET', '/.well-known/security.txt', undefined, undefined, '203.0.113.50');
check((await http('GET', '/api/health', undefined, undefined, '203.0.113.50')).status === 200, 'caminhos legítimos (.well-known) não bloqueiam');
await http('GET', '/wp-login.php');
check((await http('GET', '/api/health')).status === 200, 'rede interna (localhost) pedindo caminho de scanner não é bloqueada');
const noise = await sleep(300);
check(alerts.length === 0, 'scanner de caminho não incomoda o administrador (só registra)');

// ---- IPv6: o bloqueio vale para a faixa /64 inteira (o atacante troca de endereço dentro dela)
await http('GET', '/wp-login.php', undefined, undefined, '2001:db8:aaaa:1::5');
check((await http('GET', '/api/health', undefined, undefined, '2001:db8:aaaa:1::5')).status === 404, 'IPv6 pego em scanner fica bloqueado');
check((await http('GET', '/api/health', undefined, undefined, '2001:db8:aaaa:1:ffff:1234:5678:9abc')).status === 404, 'outro endereço da mesma faixa /64 também');
check((await http('GET', '/api/health', undefined, undefined, '2001:db8:aaaa:2::5')).status === 200, 'faixa /64 vizinha continua liberada');
await http('GET', '/.env', undefined, undefined, '::1');
check((await http('GET', '/api/health', undefined, undefined, '::1')).status === 200, 'IPv6 interno (::1) não é bloqueado');

// ---- Login de demonstração antigo
const DEMO = 'admin@demo' + '.local';
const BOT = '203.0.113.60';
check((await http('POST', '/api/auth/login', { email: DEMO, password: 'qualquer' }, undefined, BOT)).status === 401, 'login de demonstração antigo falha como qualquer outro');
check((await http('GET', '/api/health', undefined, undefined, BOT)).status === 404, 'quem tentou o login de demonstração fica bloqueado');
const alert = await until(() => alerts.find((a) => a.kind === 'stale_login'));
check(!!alert && alert.ip === BOT, 'administrador recebe o alerta em tempo real, com o IP');
const aud = await until(async () => (await db.query(`SELECT meta, ip FROM audit_logs WHERE action = 'abuse.stale_login' ORDER BY "createdAt" DESC LIMIT 1`)).rows[0]);
check(!!aud && aud.ip === BOT && aud.meta.banned === true, 'auditoria registra o sinal, o IP e o bloqueio');

// ---- Chave de API falsa
const CANARY = 'odk_k3Vx9QmT2wLpZ7aRb4NcYh8DsJf1UeGt';
const KEYBOT = '203.0.113.70';
check((await http('GET', '/api/v1/conversations', undefined, CANARY, KEYBOT)).status === 401, 'chave de API falsa é recusada');
check((await http('GET', '/api/health', undefined, undefined, KEYBOT)).status === 404, 'quem usou a chave falsa fica bloqueado');
check(!!(await until(() => alerts.find((a) => a.kind === 'stale_key' && a.ip === KEYBOT))), 'administrador é avisado da chave falsa');
check((await http('GET', '/api/v1/conversations', undefined, 'odk_naoexiste00000000000000000000', '203.0.113.71')).status === 401
  && (await http('GET', '/api/health', undefined, undefined, '203.0.113.71')).status === 200, 'chave inventada (não é a conhecida) só é recusada, sem bloqueio');

// ---- Usuários legítimos não são afetados
const HUMAN = '198.51.100.20';
for (let i = 0; i < 3; i++) await http('POST', '/api/auth/login', { email: 'ana@teste.invalid', password: 'senha-errada' }, undefined, HUMAN);
check((await login("ana@teste.invalid", HUMAN)).status === 200, "tentativas erradas na conta real (poucas) não impedem o login do dono");
check((await http('POST', '/api/auth/login', { email: 'inexistente@empresa.com.br', password: 'x' }, undefined, '198.51.100.21')).status === 401
  && (await http('GET', '/api/health', undefined, undefined, '198.51.100.21')).status === 200, 'e-mail comum inexistente (erro de digitação) não bloqueia ninguém');
check((await login('admin@teste.invalid', '198.51.100.22')).status === 200, 'login legítimo com as contas de teste ativas funciona');

sock.close(); await db.end();
if (fails) { console.error(`\n${fails} verificação(ões) falharam`); process.exit(1); }
console.log('\nTodos os testes de abuso passaram');
