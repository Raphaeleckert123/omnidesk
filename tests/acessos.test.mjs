// Cadeia de acessos: lê TODAS as rotas da API (tools/mapa-rotas.mjs) e confere, rota por rota, que a proteção declarada vale na prática.
// Quem criar uma rota pública nova sem avisar aqui faz o teste falhar.
import { execFileSync } from 'node:child_process';

const API = process.env.API_URL ?? 'http://localhost:3001';
let fails = 0;
const check = (c, l) => { console.log(`${c ? 'OK  ' : 'FALHA'} ${l}`); if (!c) fails++; };
const UUID = '00000000-0000-4000-8000-000000000000';
let n = 0;
async function http(method, path, token, ip, extra = {}) {
  const h = { 'X-Forwarded-For': ip, ...extra };
  if (token) h.Authorization = `Bearer ${token}`;
  const hasBody = !['GET', 'HEAD'].includes(method);
  if (hasBody) h['Content-Type'] = 'application/json';
  const r = await fetch(API + path, { method, headers: h, body: hasBody ? '{}' : undefined });
  await r.text();
  return r.status;
}
// Cada grupo de 8 chamadas sai de um IP diferente, para o limite de requisições não atrapalhar.
const ip = () => `198.51.100.${10 + Math.floor(n++ / 8) % 200}`;

const rows = JSON.parse(execFileSync('node', ['tools/mapa-rotas.mjs', '--json'], { cwd: new URL('..', import.meta.url).pathname, encoding: 'utf8', maxBuffer: 1 << 24 }));
const fill = (p) => p.replace(/:[A-Za-z]+/g, UUID);

// 1) Lista fechada de rotas públicas.
const PUBLICAS = new Set([
  'POST /api/auth/2fa/verify', 'GET /api/auth/config', 'POST /api/auth/login', 'POST /api/auth/logout', 'POST /api/auth/refresh',
  'POST /api/auth/setup', 'POST /api/auth/signup', 'GET /api/health', 'GET /api/media/:id', 'GET /api/public/interfone/:key',
  'GET /api/public/privacidade', 'GET /api/public/webchat/:key/config', 'POST /api/public/webchat/:key/session',
  'GET /api/public/webchat/messages', 'POST /api/public/webchat/messages', 'GET /api/v1/openapi.json',
  'GET /api/webhooks/instagram/:key', 'POST /api/webhooks/instagram/:key', 'GET /api/webhooks/messenger/:key', 'POST /api/webhooks/messenger/:key',
  'POST /api/webhooks/telegram/:key', 'GET /api/webhooks/whatsapp/:key', 'POST /api/webhooks/whatsapp/:key', 'GET /api/webhooks/whatsapp/app', 'POST /api/webhooks/whatsapp/app',
]);
const publicas = rows.filter((r) => r.public).map((r) => `${r.method} ${r.path}`);
check(publicas.every((p) => PUBLICAS.has(p)), `nenhuma rota pública fora da lista (${publicas.filter((p) => !PUBLICAS.has(p)).join(', ') || 'ok'})`);
check([...PUBLICAS].every((p) => publicas.includes(p)), 'lista de públicas não tem rota que sumiu');
check(rows.length > 150, `mapa lido: ${rows.length} rotas`);

// 2) Seed users.
const login = async (email) => (await (await fetch(API + '/api/auth/login', { method: 'POST', headers: { 'Content-Type': 'application/json', 'X-Forwarded-For': '198.51.100.200' }, body: JSON.stringify({ email, password: process.env.SEED_PASSWORD }) })).json()).accessToken;
const agent = await login('ana@teste.invalid');
const sup = await login('supervisor@teste.invalid');
check(!!agent && !!sup, 'tokens de atendente e supervisor obtidos');

// 3) Sem login e com token inválido: tudo que não é público responde 401.
let semLogin = 0, tokenRuim = 0, total = 0, outros = [];
for (const r of rows.filter((x) => !x.public)) {
  total++;
  const path = fill(r.path);
  const a = await http(r.method, path, undefined, ip());
  const b = await http(r.method, path, 'token.invalido.x', ip());
  if (a === 401) semLogin++; else outros.push(`${r.method} ${r.path} sem login → ${a}`);
  if (b === 401) tokenRuim++; else outros.push(`${r.method} ${r.path} token ruim → ${b}`);
}
check(semLogin === total, `todas as ${total} rotas protegidas recusam quem não fez login (${semLogin})`);
check(tokenRuim === total, `todas recusam token inválido (${tokenRuim})`);
for (const o of outros.slice(0, 15)) console.log('     ', o);

// 4) Perfil: atendente nunca passa em rota restrita a admin/supervisor.
const restritas = rows.filter((r) => !r.public && !r.apiScope && r.roles.length && !r.roles.includes('agent'));
let negadasAgente = 0; const furos = [];
for (const r of restritas) {
  const s = await http(r.method, fill(r.path), agent, ip());
  if (s === 403) negadasAgente++; else furos.push(`${r.method} ${r.path} atendente → ${s}`);
}
check(negadasAgente === restritas.length, `atendente recebe 403 nas ${restritas.length} rotas de admin/supervisor`);
const soAdmin = rows.filter((r) => !r.public && r.roles.length === 1 && r.roles[0] === 'admin');
let negadasSup = 0; const furosSup = [];
for (const r of soAdmin) {
  const s = await http(r.method, fill(r.path), sup, ip());
  if (s === 403) negadasSup++; else furosSup.push(`${r.method} ${r.path} supervisor → ${s}`);
}
check(negadasSup === soAdmin.length, `supervisor recebe 403 nas ${soAdmin.length} rotas só de admin`);
for (const o of [...furos, ...furosSup].slice(0, 15)) console.log('     ', o);

// 5) API pública (/api/v1): token de usuário do painel não vale, só chave de API.
const v1 = rows.filter((r) => r.apiScope);
let v1ok = 0;
for (const r of v1) { const s = await http(r.method, fill(r.path), sup, ip()); if (s === 401 || s === 403) v1ok++; }
check(v1ok === v1.length, `login do painel não abre nenhuma das ${v1.length} rotas /api/v1`);

// 6) Rotas que não existem respondem 404 sem pistas e métodos errados não vazam.
for (const p of ['/api/admin', '/api/users/../../etc/passwd', '/api/internal', '/api/debug', '/api/swagger', '/api/docs', '/api/metrics', '/api/graphql']) {
  const s = await http('GET', p, undefined, ip());
  check(s === 404 || s === 401, `${p} não entrega nada (${s})`);
}

console.log(fails ? `\n${fails} verificação(ões) falharam` : '\nTodos os testes de acessos passaram');
process.exit(fails ? 1 : 0);
