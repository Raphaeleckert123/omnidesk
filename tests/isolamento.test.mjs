// Isolamento entre empresas: a empresa B (cadastrada pelo signup) tenta ler, alterar e apagar tudo o que a empresa A criou,
// por HTTP e pelo tempo real. Nada pode aparecer nas listas de B, nenhuma chamada pode dar 2xx e nada pode ser alterado em A.
import { io } from 'socket.io-client';
const API = process.env.API_URL ?? 'http://localhost:3001';
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
let fails = 0;
const check = (c, l, x) => { console.log(`${c ? 'OK  ' : 'FALHA'} ${l}`); if (!c) { fails++; if (x) console.log('     ' + String(x).slice(0, 300)); } };
async function http(method, path, body, token, extra = {}) {
  const h = { ...(extra.headers ?? {}) };
  if (body !== undefined) h['Content-Type'] = 'application/json';
  if (token) h.Authorization = `Bearer ${token}`;
  for (let i = 0; ; i++) {
    const r = await fetch(API + path, { method, headers: h, body: body !== undefined ? JSON.stringify(body) : undefined });
    if (r.status === 429 && i < 4) { await sleep((Number(r.headers.get('retry-after')) || 15) * 1000 + 250); continue; }
    const t = await r.text(); let data; try { data = JSON.parse(t); } catch { data = t; }
    return { status: r.status, data, text: t };
  }
}
const login = async (email, password) => (await http('POST', '/api/auth/login', { email, password })).data.accessToken;

const MARK = `SEGREDO-A-${Date.now()}`;
const A = await login('admin@teste.invalid', process.env.SEED_PASSWORD);
const sup = await login('supervisor@teste.invalid', process.env.SEED_PASSWORD);
const sb = await http('POST', '/api/auth/signup', { companyName: `Empresa B ${Date.now()}`, name: 'Dono B', email: `dono.b.${Date.now()}@b.invalid`, password: 'Empresa@B123456' });
const B = sb.data.accessToken;
check(!!B, '(preparo) empresa B criada pelo signup', sb.status);

// ---- O que a empresa A tem
const ids = {};
async function mk(label, path, body, pick = (d) => d.id) {
  const r = await http('POST', path, body, A);
  const id = r.status < 300 ? pick(r.data) : null;
  check(!!id, `(preparo) A cria ${label}`, `${r.status} ${r.text}`);
  if (id) ids[label] = { id, path };
  return id;
}
await mk('departments', '/api/departments', { name: `Setor ${MARK}` });
await mk('customers', '/api/customers', { name: `Cliente ${MARK}`, document: '529.982.247-25', phone: '11966660111' });
await mk('flows', '/api/flows', { name: `Fluxo ${MARK}` });
await mk('quick-replies', '/api/quick-replies', { shortcut: 'segredoa', body: `Resposta ${MARK}` });
await mk('suppliers', '/api/suppliers', { name: `Fornecedor ${MARK}` });
await mk('tags', '/api/tags', { name: `etq-${Date.now()}`, scope: 'customer', color: '#336699' });
await mk('users', '/api/users', { name: `Usuário ${MARK}`, email: `usuario.${Date.now()}@a.invalid`, password: 'Usuario@A12345', role: 'agent' });
await mk('integrations/api-keys', '/api/integrations/api-keys', { name: `Chave ${MARK}`, scopes: ['customers:read'] });
const ch = (await http('GET', '/api/channels', undefined, A)).data.find((c) => c.type === 'webchat');
ids.channels = { id: ch.id, path: '/api/channels' };
// conversa real de um visitante no webchat de A
const vs = (await http('POST', `/api/public/webchat/${ch.publicKey}/session`, { name: 'Visitante A' })).data;
await http('POST', '/api/public/webchat/messages', { body: `Mensagem ${MARK}` }, vs.token);
await sleep(600);
const convList = await http('GET', '/api/conversations?view=all', undefined, A);
const convId = (convList.data.items ?? convList.data)?.[0]?.id;
check(!!convId, '(preparo) A tem uma conversa', convList.status);
if (convId) ids.conversations = { id: convId, path: '/api/conversations' };

// ---- B tenta tudo por HTTP
let probes = 0, leaks = 0;
for (const [label, { id, path }] of Object.entries(ids)) {
  const base = `${path}/${id}`;
  const tries = [['GET', base], ['PATCH', base, {}], ['PUT', base, {}], ['DELETE', base]];
  if (label === 'conversations') tries.push(['GET', `${base}/messages`], ['GET', `${base}/history`], ['GET', `${base}/history/search?q=teste`], ['GET', `${base}/history/${base.split('/').pop()}/messages`], ['POST', `${base}/messages`, { text: 'invasão' }], ['POST', `${base}/accept`, {}], ['POST', `${base}/close`, {}], ['POST', `${base}/transfer`, {}]);
  for (const [m, p, b] of tries) {
    const r = await http(m, p, b, B);
    probes++;
    const bad = r.status < 300 || r.status >= 500 || r.text.includes(MARK);
    if (bad) { leaks++; check(false, `B ${m} ${p} não pode funcionar`, `${r.status} ${r.text}`); }
  }
}
check(leaks === 0, `empresa B não leu, alterou nem apagou nada de A (${probes} tentativas por UUID)`);

// ---- As listas de B nunca trazem dados de A
const lists = ['/api/departments', '/api/customers', '/api/flows', '/api/quick-replies', '/api/suppliers', '/api/tags', '/api/users', '/api/integrations/api-keys', '/api/channels', '/api/conversations?status=bot', '/api/conversations?status=queued', '/api/conversations?status=open', '/api/audit-logs', '/api/reports/summary', '/api/dashboard', '/api/knowledge', '/api/automations', '/api/campaigns', '/api/integrations/webhooks'];
let listLeaks = 0;
for (const p of lists) {
  const r = await http('GET', p, undefined, B);
  const hasIds = Object.values(ids).some(({ id }) => r.text.includes(id));
  if (r.text.includes(MARK) || hasIds) { listLeaks++; check(false, `lista ${p} de B vazou dados de A`, r.text); }
  if (r.status >= 500) { listLeaks++; check(false, `lista ${p} deu erro ${r.status}`, r.text); }
}
check(listLeaks === 0, `${lists.length} listas e relatórios de B não trazem nada de A`);

// ---- A continua inteiro (por GET direto ou, onde não existe, pela listagem)
let gone = 0;
for (const [label, { id, path }] of Object.entries(ids)) {
  if (label === 'channels') continue;
  const direct = await http('GET', `${path}/${id}`, undefined, A);
  const listed = direct.status < 300 || (await http('GET', path, undefined, A)).text.includes(id);
  if (!listed && label !== 'users' && label !== 'integrations/api-keys') { gone++; check(false, `A perdeu ${label}`, `${direct.status}`); }
}
check(gone === 0, 'depois do ataque, tudo de A segue lá');

// ---- Tempo real: B não recebe eventos de A
const got = [];
const sockB = io(API + '/agents', { auth: { token: B }, transports: ['websocket'] });
sockB.onAny((ev, payload) => got.push({ ev, text: JSON.stringify(payload ?? '') }));
await new Promise((r) => sockB.on('connect', r));
const sockA = io(API + '/agents', { auth: { token: A }, transports: ['websocket'] });
const gotA = [];
sockA.onAny((ev) => gotA.push(ev));
await new Promise((r) => sockA.on('connect', r));
await http('POST', '/api/public/webchat/messages', { body: `Outra ${MARK}` }, vs.token);
await http('POST', '/api/incidents', { title: `Incidente ${MARK}` }, sup);
await sleep(1500);
check(gotA.length > 0, '(preparo) A recebe seus eventos em tempo real', gotA.join(','));
check(!got.some((g) => g.text.includes(MARK) || g.text.includes(convId ?? 'x')), 'B não recebe nenhum evento de A no tempo real', JSON.stringify(got).slice(0, 300));
await http('POST', '/api/incidents/resolve', {}, sup);

// ---- Visitante de A não alcança nada de B nem do painel
const vAsAgent = await http('GET', '/api/conversations?status=bot', undefined, vs.token);
check(vAsAgent.status === 401, 'token de visitante não vale no painel', vAsAgent.status);
const sock2 = io(API + '/agents', { auth: { token: vs.token }, transports: ['websocket'], reconnection: false });
// Pode conectar e ser derrubado logo em seguida: o que vale é não ficar conectado.
let stayed = false;
sock2.on('connect', () => { stayed = true; });
sock2.on('disconnect', () => { stayed = false; });
await sleep(2500);
const rejected = !stayed;
check(rejected, 'token de visitante não entra no tempo real dos atendentes');

sockA.close(); sockB.close(); sock2.close();
console.log(fails ? `\n${fails} falha(s)` : '\nTodos os testes de isolamento passaram.');
process.exit(fails ? 1 : 0);
