// Regressões da auditoria externa (lote 1): refresh atômico, mensagem "enc1:" de cliente, troca de senha derruba o tempo real.
import { createRequire } from 'node:module';
import { io } from 'socket.io-client';
const require = createRequire(new URL('../apps/api/package.json', import.meta.url));
const { Client } = require('pg');
const API = process.env.API_URL ?? 'http://localhost:3001';
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
let fails = 0;
const check = (c, l, x) => { console.log(`${c ? 'OK  ' : 'FALHA'} ${l}`); if (!c) { fails++; if (x) console.log('     ' + String(x).slice(0, 300)); } };
async function http(method, path, body, { token, cookie } = {}) {
  const h = {};
  if (body !== undefined) h['Content-Type'] = 'application/json';
  if (token) h.Authorization = `Bearer ${token}`;
  if (cookie) h.Cookie = cookie;
  for (let i = 0; ; i++) {
    const r = await fetch(API + path, { method, headers: h, body: body !== undefined ? JSON.stringify(body) : undefined });
    if (r.status === 429 && i < 4) { await sleep((Number(r.headers.get('retry-after')) || 15) * 1000 + 250); continue; }
    const t = await r.text(); let data; try { data = JSON.parse(t); } catch { data = t; }
    return { status: r.status, data, setCookie: r.headers.get('set-cookie') };
  }
}
const cookieOf = (sc) => sc?.split(';')[0];
const db = new Client({ connectionString: process.env.DATABASE_URL });
await db.connect();
const admin = (await http('POST', '/api/auth/login', { email: 'admin@teste.invalid', password: process.env.SEED_PASSWORD })).data.accessToken;

// ---- OMNI-18: 12 refreshes simultâneos com o mesmo token → só um passa
const lg = await http('POST', '/api/auth/login', { email: 'bruno@teste.invalid', password: process.env.SEED_PASSWORD });
const ck = cookieOf(lg.setCookie);
const rs = await Promise.all(Array.from({ length: 12 }, () => http('POST', '/api/auth/refresh', undefined, { cookie: ck })));
check(rs.filter((r) => r.status === 200).length === 1, 'refresh simultâneo com o mesmo token: só uma requisição vence', rs.map((r) => r.status).join(','));
const winner = rs.find((r) => r.status === 200);
await sleep(300);
check((await http('POST', '/api/auth/refresh', undefined, { cookie: cookieOf(winner.setCookie) })).status === 401, 'e o reuso derruba a sessão inteira (inclusive o token do vencedor)');

// ---- OMNI-04: mensagem de cliente que imita o prefixo "enc1:" não quebra a conversa
const ch = (await http('GET', '/api/channels', undefined, { token: admin })).data.find((c) => c.type === 'webchat');
const s = (await http('POST', `/api/public/webchat/${ch.publicKey}/session`, { name: 'Imitador' })).data;
for (const body of ['enc1:AAAA', 'enc1:' + 'A'.repeat(80), 'enc1:']) await http('POST', '/api/public/webchat/messages', { body }, { token: s.token });
await sleep(500);
const hist = await http('GET', '/api/public/webchat/messages', undefined, { token: s.token });
check(hist.status === 200 && Array.isArray(hist.data?.messages) && ['enc1:AAAA', 'enc1:' + 'A'.repeat(80)].every((b) => hist.data.messages.some((m) => m.body === b)), 'mensagens "enc1:…" voltam como o cliente escreveu', JSON.stringify(hist.data).slice(0, 200));
const convId = (await db.query(`SELECT c.id FROM conversations c JOIN messages m ON m."conversationId" = c.id WHERE m.body LIKE 'enc1:%' ORDER BY m."createdAt" DESC LIMIT 1`)).rows[0]?.id;
const agentView = await http('GET', `/api/conversations/${convId}/messages`, undefined, { token: admin });
check(agentView.status === 200 && JSON.stringify(agentView.data).includes('enc1:AAAA'), 'o atendente também abre a conversa normalmente (sem erro 500)', agentView.status);
const raw = (await db.query(`SELECT body FROM messages WHERE body LIKE 'enc1:%' ORDER BY "createdAt" DESC LIMIT 3`)).rows;
check(raw.length === 3 && raw.every((r) => r.body.length > 40) && !raw.some((r) => r.body === 'enc1:AAAA'), 'e no banco o texto foi cifrado de verdade (nada gravado cru)');

// ---- OMNI-09: trocar a senha derruba o tempo real aberto
const u = await http('POST', '/api/users', { name: 'Troca Senha', email: 'troca@teste.invalid', password: 'Troca@123456', role: 'agent' }, { token: admin });
const l2 = (await http('POST', '/api/auth/login', { email: 'troca@teste.invalid', password: 'Troca@123456' })).data;
let closed = false;
const sock = io(API + '/agents', { auth: { token: l2.accessToken }, transports: ['websocket'] });
sock.on('disconnect', () => { closed = true; });
await new Promise((r) => sock.on('connect', r));
const ch2 = await http('POST', '/api/auth/password', { currentPassword: 'Troca@123456', newPassword: 'Nova@1234567' }, { token: l2.accessToken });
check(ch2.status === 200 || ch2.status === 204, 'troca de senha aceita', `${ch2.status} ${JSON.stringify(ch2.data)}`);
check(!!(await (async () => { for (let i = 0; i < 40 && !closed; i++) await sleep(100); return closed; })()), 'a conexão em tempo real cai na hora');
check((await http('GET', '/api/auth/me', undefined, { token: l2.accessToken })).status === 401, 'e o token de acesso antigo deixa de valer');

// ---- OMNI-10: chave de API com validade e presa ao criador ativo
const keyReq = (key) => fetch(API + '/api/v1/customers', { headers: { Authorization: `Bearer ${key}` } }).then((r) => r.status);
const mk = await http('POST', '/api/integrations/api-keys', { name: 'Validade', scopes: ['customers:read'] }, { token: admin });
const days = (new Date(mk.data.expiresAt) - Date.now()) / 86_400_000;
check(mk.status === 201 && days > 179 && days < 181, 'chave nova vale 180 dias por padrão', JSON.stringify(mk.data).slice(0, 200));
const nev = await http('POST', '/api/integrations/api-keys', { name: 'Sem validade', scopes: ['customers:read'], expiresInDays: 0 }, { token: admin });
check(nev.status === 201 && nev.data.expiresAt === null, 'e dá para escolher, de propósito, uma chave sem validade');
check((await keyReq(mk.data.key)) === 200, 'chave dentro da validade funciona');
await db.query(`UPDATE api_keys SET "expiresAt" = now() - interval '1 minute' WHERE id = $1`, [mk.data.id]);
await sleep(10_500); // cache de 10 s da chave
check((await keyReq(mk.data.key)) === 401, 'chave vencida é recusada');
// criador desativado → a chave para de valer
const crAdmin = await http('POST', '/api/users', { name: 'Criador', email: 'criador@teste.invalid', password: 'Criador@123456', role: 'admin' }, { token: admin });
const crTok = (await http('POST', '/api/auth/login', { email: 'criador@teste.invalid', password: 'Criador@123456' })).data.accessToken;
const crKey = await http('POST', '/api/integrations/api-keys', { name: 'Do criador', scopes: ['customers:read'] }, { token: crTok });
check((await keyReq(crKey.data.key)) === 200, 'chave criada por outro admin funciona');
await http('PATCH', `/api/users/${crAdmin.data.id}`, { active: false }, { token: admin });
await sleep(10_500);
check((await keyReq(crKey.data.key)) === 401, 'desativar quem criou a chave a invalida');

sock.close(); await db.end();
console.log(fails ? `\n${fails} falha(s)` : '\nTodos os testes da auditoria (lote 1) passaram.');
process.exit(fails ? 1 : 0);
