// Acesso remoto pela VPN (PANEL_REMOTE_NETWORKS): só contas liberadas pelo administrador e com 2FA.
// Precisa da API com PANEL_ALLOWED_NETWORKS="10.99.0.0/16 fd99::/16" e PANEL_REMOTE_NETWORKS="100.64.0.0/10 fd7a:115c:a1e0::/48"
// (tests/ci.sh já sobe assim). Simula os locais pelo X-Forwarded-For.
import { generate } from 'otplib';
import { io } from 'socket.io-client';

const API = process.env.API_URL ?? 'http://localhost:3001';
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
let fails = 0;
const check = (ok, msg) => { console.log(`${ok ? 'OK  ' : 'FALHA'} ${msg}`); if (!ok) fails++; };
const http = async (method, path, body, { ip, token } = {}) => {
  for (let i = 0; ; i++) {
    const h = { 'X-Forwarded-For': ip };
    if (body) h['Content-Type'] = 'application/json';
    if (token) h.Authorization = `Bearer ${token}`;
    const r = await fetch(API + path, { method, headers: h, body: body ? JSON.stringify(body) : undefined });
    if (r.status === 429 && i < 4) { await sleep((Number(r.headers.get('retry-after')) || 15) * 1000 + 250); continue; }
    const t = await r.text(); let data; try { data = JSON.parse(t); } catch { data = t; }
    return { status: r.status, data, headers: r.headers };
  }
};
const LOCAL = '10.99.3.4', VPN4 = '100.101.2.3', VPN6 = 'fd7a:115c:a1e0::42', FORA = '203.0.113.77';
const pass = process.env.SEED_PASSWORD;

const admin = (await http('POST', '/api/auth/login', { email: 'admin@teste.invalid', password: pass }, { ip: LOCAL })).data;
const A = admin.accessToken;

// Por padrão, ninguém entra pela VPN de acesso remoto.
let r = await http('POST', '/api/auth/login', { email: 'admin@teste.invalid', password: pass }, { ip: VPN4 });
check(r.status === 403 && /Acesso remoto não liberado/.test(r.data.message), 'VPN: conta sem acesso remoto não entra (nem administrador)');
r = await http('POST', '/api/auth/login', { email: 'admin@teste.invalid', password: 'errada' }, { ip: VPN4 });
check(r.status === 401, 'VPN: senha errada continua "senha inválida" (não revela a regra antes da senha)');
check((await http('GET', '/api/users', null, { ip: VPN4, token: A })).status === 403, 'VPN: token de quem não tem acesso remoto não abre a API');
check((await http('POST', '/api/auth/login', { email: 'ana@teste.invalid', password: pass }, { ip: FORA })).status === 403, 'internet: continua bloqueado');

// Administrador libera a Ana; sem 2FA ainda não entra.
const users = (await http('GET', '/api/users', null, { ip: LOCAL, token: A })).data;
const ana = users.find((u) => u.email === 'ana@teste.invalid');
check(ana.remoteAccess === false, 'usuários: acesso remoto vem desligado');
r = await http('GET', '/api/users/remote-access', null, { ip: LOCAL, token: A });
check(r.status === 200 && r.data.enabled === true, 'tela de usuários sabe que o servidor tem VPN configurada');
check((await http('PATCH', `/api/users/${ana.id}`, { remoteAccess: true }, { ip: LOCAL, token: A })).status === 200, 'admin libera acesso remoto da Ana');
check((await http('GET', '/api/users', null, { ip: LOCAL, token: A })).data.find((u) => u.id === ana.id).remoteAccess === true, 'usuários: lista mostra a liberação');
r = await http('POST', '/api/auth/login', { email: 'ana@teste.invalid', password: pass }, { ip: VPN4 });
check(r.status === 403 && /2FA/.test(r.data.message), 'VPN: liberada mas sem 2FA ainda não entra');

// Ana ativa o 2FA na empresa e passa a entrar pela VPN.
const anaLocal = (await http('POST', '/api/auth/login', { email: 'ana@teste.invalid', password: pass }, { ip: LOCAL })).data;
const setup = (await http('POST', '/api/auth/2fa/setup', { password: pass }, { ip: LOCAL, token: anaLocal.accessToken })).data;
await http('POST', '/api/auth/2fa/enable', { code: await generate({ secret: setup.secret }) }, { ip: LOCAL, token: anaLocal.accessToken });
await sleep(1100);
const step1 = await http('POST', '/api/auth/login', { email: 'ana@teste.invalid', password: pass }, { ip: VPN6 });
check(step1.status === 200 && step1.data.mfaRequired, 'VPN (IPv6): liberada e com 2FA, pede o código');
const step2 = await http('POST', '/api/auth/2fa/verify', { mfaToken: step1.data.mfaToken, code: await generate({ secret: setup.secret }) }, { ip: VPN6 });
check(step2.status === 200 && !!step2.data.accessToken, 'VPN: entra com o código do 2FA');
const R = step2.data.accessToken;
const cookie = step2.headers.get('set-cookie')?.split(';')[0];
check((await http('GET', '/api/conversations?view=mine', null, { ip: VPN6, token: R })).status === 200, 'VPN: atendimento funciona de casa');

const sock = (ip, token) => new Promise((resolve) => {
  const c = io(`${API}/agents`, { auth: { token }, extraHeaders: { 'X-Forwarded-For': ip }, transports: ['polling'], reconnection: false });
  let done = false;
  const end = (v) => { if (!done) { done = true; resolve(v); } };
  c.on('auth_error', () => { end('recusado'); c.close(); });
  c.on('disconnect', () => end('recusado'));
  c.on('connect', () => setTimeout(() => end(c.connected ? { c } : 'recusado'), 700));
  setTimeout(() => end('sem resposta'), 4000);
});
const live = await sock(VPN4, R);
check(typeof live === 'object', 'VPN: tempo real conectado para quem tem acesso remoto');
check((await sock(VPN4, A)) === 'recusado', 'VPN: tempo real recusado para quem não tem');

// Pelo acesso remoto o 2FA não pode ser desligado.
r = await http('POST', '/api/auth/2fa/disable', { code: await generate({ secret: setup.secret }), password: pass }, { ip: VPN4, token: R });
check(r.status === 403, 'VPN: não dá para desligar o 2FA de fora');

// Chave de API é coisa de sistema da empresa: não vale pela VPN das pessoas.
const key = (await http('POST', '/api/integrations/api-keys', { name: 'integração', scopes: ['conversations:read'] }, { ip: LOCAL, token: A })).data;
const comChave = (ip) => fetch(`${API}/api/v1/conversations`, { headers: { 'X-Forwarded-For': ip, Authorization: `Bearer ${key.key}` } });
check((await comChave(LOCAL)).status === 200 && (await comChave(VPN4)).status === 403, 'VPN: chave de API só vale na rede da empresa');

// Administrador retira o acesso: token, tempo real e renovação param na hora.
let dropped = false;
if (typeof live === 'object') live.c.on('disconnect', () => { dropped = true; });
check((await http('PATCH', `/api/users/${ana.id}`, { remoteAccess: false }, { ip: LOCAL, token: A })).status === 200, 'admin retira o acesso remoto');
await sleep(600);
check((await http('GET', '/api/conversations?view=mine', null, { ip: VPN4, token: R })).status === 403, 'VPN: token da Ana deixa de valer na hora');
check(dropped, 'VPN: tempo real da Ana derrubado');
if (typeof live === 'object') live.c.close();
const ref = await fetch(`${API}/api/auth/refresh`, { method: 'POST', headers: { 'X-Forwarded-For': VPN4, Cookie: cookie ?? '' } });
check(ref.status === 403, 'VPN: renovação da sessão recusada');
check((await http('GET', '/api/conversations?view=mine', null, { ip: LOCAL, token: R })).status === 200, 'na empresa: a mesma conta segue funcionando');

const audit = (await http('GET', '/api/audit-logs', null, { ip: LOCAL, token: A })).data;
check(audit.some((a) => a.action === 'auth.remote_denied'), 'auditoria: tentativas pela VPN sem permissão registradas');

console.log(fails ? `${fails} FALHA(S)` : 'Acesso remoto: tudo certo');
process.exit(fails ? 1 : 0);
