// API pública v1 (chaves com permissões) e webhooks de saída (assinatura HMAC, novas tentativas).
// A API precisa rodar com: WHATSAPP_GRAPH_URL=http://localhost:4010 FLOW_HTTP_ALLOWED_HOSTS=localhost ALLOW_SIGNUP=true
//   WEBHOOK_TICK_MS=300 WEBHOOK_RETRY_MS=300,300,300,300,300
import { createHmac } from 'node:crypto';
import { createServer } from 'node:http';
import { createRequire } from 'node:module';
import { calls as metaCalls, startMock } from './mock-servers.mjs';

const require = createRequire(new URL('../apps/api/package.json', import.meta.url));
const { Client } = require('pg');
const API = process.env.API_URL ?? 'http://localhost:3001';
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
let fails = 0;
const check = (c, l) => { console.log(`${c ? 'OK  ' : 'FALHA'} ${l}`); if (!c) fails++; };

async function fetchRL(url, opts) {
  for (let i = 0; ; i++) {
    const r = await fetch(url, opts);
    if (r.status !== 429 || i >= 4) return r;
    const wait = Number(r.headers.get('retry-after')) || 15;
    console.log(`     (limite de requisições atingido, aguardando ${wait}s)`);
    await sleep(wait * 1000 + 250);
  }
}
async function http(method, path, body, token, extra = {}) {
  const headers = { ...(token ? { Authorization: `Bearer ${token}` } : {}), ...(extra.headers ?? {}) };
  let payload;
  if (extra.raw !== undefined) payload = extra.raw;
  else if (body instanceof FormData) payload = body;
  else if (body !== undefined && body !== null) { payload = JSON.stringify(body); headers['Content-Type'] = 'application/json'; }
  const r = await fetchRL(API + path, { method, headers, body: payload });
  const t = await r.text(); let data; try { data = JSON.parse(t); } catch { data = t; }
  return { status: r.status, data };
}
async function until(fn, ms = 8000) {
  const end = Date.now() + ms;
  for (;;) { const v = await fn(); if (v || Date.now() > end) return v; await sleep(150); }
}

// Receptor dos webhooks (simula o sistema do cliente)
const received = [];
let failNext = 0;
const receiver = createServer((req, res) => {
  let body = '';
  req.on('data', (c) => { body += c; });
  req.on('end', () => {
    if (failNext > 0) { failNext--; res.writeHead(500); res.end('erro simulado'); received.push({ failed: true, headers: req.headers, body }); return; }
    received.push({ headers: req.headers, body, json: JSON.parse(body) });
    res.writeHead(200); res.end('ok');
  });
});
await new Promise((r) => receiver.listen(4040, r));
const ok = () => received.filter((r) => !r.failed);
const events = (name) => ok().filter((r) => r.json.event === name);
const validSig = (r, secret) => {
  const m = /^t=(\d+),v1=([0-9a-f]{64})$/.exec(r.headers['x-omnidesk-signature'] ?? '');
  return !!m && createHmac('sha256', secret).update(`${m[1]}.${r.body}`).digest('hex') === m[2] && Math.abs(Date.now() / 1000 - Number(m[1])) < 300;
};

const mock = await startMock(4010);
const db = new Client({ connectionString: process.env.DATABASE_URL });
await db.connect();
const login = async (email) => (await http('POST', '/api/auth/login', { email, password: process.env.SEED_PASSWORD })).data.accessToken;
const T = await login('admin@teste.invalid');
const ANA = await login('ana@teste.invalid');
const comercial = (await http('GET', '/api/departments', null, T)).data.find((d) => d.name === 'Comercial');
const k = (key, extra = {}) => ({ headers: { Authorization: `Bearer ${key}` }, ...extra });
const v1 = (method, path, body, key) => http(method, `/api/v1${path}`, body, null, k(key));

// ================= Chaves =================
const meta = await http('GET', '/api/integrations/meta', null, T);
check(meta.status === 200 && meta.data.scopes.includes('conversations:write') && meta.data.events.includes('message.received'), 'integrações: permissões e eventos disponíveis');
check((await http('GET', '/api/integrations/api-keys', null, ANA)).status === 403, 'integrações: atendente não acessa');
check((await http('POST', '/api/integrations/api-keys', { name: 'X', scopes: ['tudo'] }, T)).status === 400, 'chave: permissão inválida recusada');
check((await http('POST', '/api/integrations/api-keys', { name: 'X', scopes: ['customers:read'], allowedIps: ['não-é-ip'] }, T)).status === 400, 'chave: IP inválido recusado');
const kRead = await http('POST', '/api/integrations/api-keys', { name: 'BI leitura', scopes: ['conversations:read', 'customers:read'] }, T);
check(kRead.status === 201 && /^odk_[A-Za-z0-9_-]{40}$/.test(kRead.data.key) && kRead.data.prefix === kRead.data.key.slice(0, 12), 'chave criada (aparece uma vez)');
const READ = kRead.data.key;
const FULL = (await http('POST', '/api/integrations/api-keys', { name: 'ERP', scopes: ['conversations:read', 'conversations:write', 'customers:read', 'customers:write'] }, T)).data.key;
const IPK = (await http('POST', '/api/integrations/api-keys', { name: 'Só do servidor', scopes: ['conversations:read'], allowedIps: ['10.1.2.0/24'] }, T)).data.key;
const listK = await http('GET', '/api/integrations/api-keys', null, T);
check(listK.data.length === 3 && !JSON.stringify(listK.data).includes(READ) && !JSON.stringify(listK.data).includes('keyHash'), 'lista de chaves sem a chave nem o hash');
const [hrow] = (await db.query('SELECT "keyHash" FROM api_keys WHERE id = $1', [kRead.data.id])).rows;
check(hrow.keyHash.length === 64 && hrow.keyHash !== READ, 'banco guarda só o hash da chave');

check((await http('GET', '/api/v1/conversations')).status === 401, 'API v1: sem chave recusada');
check((await http('GET', '/api/v1/conversations', null, T)).status === 401, 'API v1: login do painel não vale');
check((await v1('GET', '/conversations', null, 'odk_' + 'x'.repeat(40))).status === 401, 'API v1: chave inventada recusada');
check((await v1('GET', '/conversations', null, READ)).status === 200, 'API v1: chave por Authorization: Bearer');
check((await http('GET', '/api/v1/conversations', null, null, { headers: { 'X-Api-Key': READ } })).status === 200, 'API v1: chave por X-Api-Key');
check((await http('GET', '/api/conversations?view=all', null, null, k(READ))).status === 401, 'chave de API não abre a API interna do painel');
check((await v1('POST', '/customers', { name: 'Teste' }, READ)).status === 403, 'chave só de leitura não escreve');
check((await v1('GET', '/conversations', null, IPK)).status === 401, 'chave com IPs permitidos recusada fora deles');

// ================= Webhooks =================
check((await http('POST', '/api/integrations/webhooks', { name: 'Ruim', url: 'http://exemplo.com/hook', events: ['message.received'] }, T)).status === 400, 'webhook: http externo recusado (exige https)');
check((await http('POST', '/api/integrations/webhooks', { name: 'Ruim', url: 'https://u:s@exemplo.com/hook', events: ['message.received'] }, T)).status === 400, 'webhook: usuário e senha na URL recusados');
check((await http('POST', '/api/integrations/webhooks', { name: 'Ruim', url: 'https://exemplo.com', events: ['xyz'] }, T)).status === 400, 'webhook: evento inválido recusado');
const wh = await http('POST', '/api/integrations/webhooks', { name: 'CRM', url: 'http://localhost:4040/hook', events: ['conversation.created', 'conversation.queued', 'conversation.assigned', 'conversation.closed', 'conversation.rated', 'message.received', 'message.sent'] }, T);
check(wh.status === 201 && wh.data.secret.startsWith('whsec_'), 'webhook criado com segredo de assinatura');
let SECRET = wh.data.secret;
check(!JSON.stringify((await http('GET', '/api/integrations/webhooks', null, T)).data).includes(SECRET), 'lista de webhooks não mostra o segredo');
const [srow] = (await db.query('SELECT secret FROM webhooks WHERE id = $1', [wh.data.id])).rows;
check(!srow.secret.includes(SECRET), 'segredo cifrado no banco');

await http('POST', `/api/integrations/webhooks/${wh.data.id}/test`, null, T);
const ping = await until(() => events('ping')[0]);
check(ping && ping.headers['x-omnidesk-event'] === 'ping' && ping.headers['x-omnidesk-delivery'] === ping.json.id, 'teste: evento ping entregue com cabeçalhos');
check(ping && validSig(ping, SECRET), 'teste: assinatura HMAC confere');

// Cliente escreve pelo WhatsApp
const wa = (await http('POST', '/api/channels', {
  type: 'whatsapp', name: 'WhatsApp API', settings: { phoneNumberId: '997', wabaId: '779', departmentMenu: false, defaultDepartmentId: comercial.id },
  secrets: { accessToken: 'token-teste', appSecret: 'app-secret-api' },
}, T)).data;
const signed = (obj) => {
  const raw = JSON.stringify(obj);
  return { raw, headers: { 'Content-Type': 'application/json', 'X-Hub-Signature-256': 'sha256=' + createHmac('sha256', 'app-secret-api').update(raw).digest('hex') } };
};
let wn = 0;
const text = (from, name, body) => http('POST', `/api/webhooks/whatsapp/${wa.publicKey}`, undefined, null, signed({ entry: [{ changes: [{ value: {
  metadata: { phone_number_id: '997' }, contacts: [{ wa_id: from, profile: { name } }], messages: [{ id: `wamid.api.${++wn}`, from, type: 'text', text: { body } }] } }] }] }));

await text('5511966660001', 'Fábio Cliente', 'Quero saber do meu pedido 4521');
const created = await until(() => events('conversation.created')[0]);
const recv = await until(() => events('message.received').find((r) => r.json.data.message.text?.includes('4521')));
const queued = await until(() => events('conversation.queued')[0]);
check(created && created.json.data.conversation.contact.name === 'Fábio Cliente' && /^\d{14}$/.test(created.json.data.conversation.protocol), 'evento conversation.created com contato e protocolo');
check(recv && recv.json.data.message.direction === 'in' && recv.json.data.message.sender === 'contact', 'evento message.received');
check(queued && queued.json.data.conversation.status === 'queued' && queued.json.data.conversation.department?.name === 'Comercial', 'evento conversation.queued com o setor');
check([created, recv, queued].every((r) => r && validSig(r, SECRET)), 'todos os eventos assinados');
const convId = created.json.data.conversation.id;
const [drow] = (await db.query(`SELECT payload::text FROM webhook_deliveries WHERE event = 'message.received' LIMIT 1`)).rows;
check(drow && !drow.payload.includes('4521') && !drow.payload.includes('Fábio'), 'fila de entregas cifrada no banco');

// ================= API v1: leitura =================
const lq = await v1('GET', '/conversations?status=queued', null, READ);
check(lq.status === 200 && lq.data.items.some((c) => c.id === convId) && lq.data.total >= 1, 'API: lista atendimentos na fila');
check((await v1('GET', '/conversations?status=xyz', null, READ)).status === 400, 'API: filtro inválido recusado');
const g = await v1('GET', `/conversations/${convId}`, null, READ);
check(g.status === 200 && g.data.contact.phone === '5511966660001' && g.data.status === 'queued', 'API: um atendimento');
const ms = await v1('GET', `/conversations/${convId}/messages`, null, READ);
check(ms.status === 200 && ms.data.items.some((m) => m.text?.includes('4521') && m.direction === 'in'), 'API: mensagens do atendimento');
const depts = await v1('GET', '/departments', null, READ);
check(depts.status === 200 && depts.data.some((d) => d.name === 'Comercial' && d.agentIds.length > 0), 'API: setores com atendentes');
check((await v1('GET', '/agents', null, READ)).data.some((u) => u.name.includes('Ana')), 'API: equipe');

// ================= Atendimento =================
await http('POST', `/api/conversations/${convId}/accept`, null, ANA);
const assigned = await until(() => events('conversation.assigned')[0]);
check(assigned && assigned.json.data.conversation.agent?.name?.includes('Ana'), 'evento conversation.assigned com o atendente');
const sent = await v1('POST', `/conversations/${convId}/messages`, { text: 'Seu pedido 4521 sai hoje.' }, FULL);
check(sent.status === 201 && sent.data.direction === 'out' && sent.data.senderName === 'ERP', 'API: envia mensagem ao cliente (em nome da integração)');
check(await until(() => metaCalls.some((c) => c.path.endsWith('/messages') && c.body.includes('sai hoje'))), 'mensagem da API entregue no WhatsApp');
const sentEv = await until(() => events('message.sent').find((r) => r.json.data.message.text?.includes('sai hoje')));
check(sentEv && sentEv.json.data.message.sender === 'agent', 'evento message.sent');
const note = await v1('POST', `/conversations/${convId}/messages`, { text: 'NOTA-DO-ERP', internal: true }, FULL);
check(note.status === 201 && note.data.internal === true, 'API: nota interna');
await sleep(800);
check(!ok().some((r) => r.body.includes('NOTA-DO-ERP')), 'nota interna não sai no webhook');
check(!(await v1('GET', `/conversations/${convId}/messages`, null, READ)).data.items.some((m) => m.text === 'NOTA-DO-ERP'), 'nota interna não sai na API');
const [vconv] = (await db.query('SELECT "firstResponseAt" FROM conversations WHERE id = $1', [convId])).rows;
check(vconv.firstResponseAt === null, 'mensagem da integração não conta como primeira resposta humana');

// Clientes
const cu = await v1('POST', '/customers', { name: 'Fábio Cliente', document: '529.982.247-25', phone: '11966660001' }, FULL);
check(cu.status === 201 && cu.data.document === '•••.•••.247-25' && cu.data.hasDocument === true, 'API: cadastra cliente e devolve o documento mascarado');
check((await v1('POST', '/customers', { name: 'Outro', document: '52998224725' }, FULL)).status === 409, 'API: documento repetido recusado');
const found = await v1('GET', '/customers?q=529.982.247-25', null, READ);
check(found.data.items?.[0]?.id === cu.data.id, 'API: busca cliente pelo documento');
const up = await v1('PATCH', `/customers/${cu.data.id}`, { optOut: true }, FULL);
check(up.status === 200 && up.data.optOut === true, 'API: atualiza cliente');

// A documentação publicada no repositório precisa ser a mesma que a API serve (rode scripts/gen-openapi.mjs se falhar)
{
  const { readFileSync } = await import('node:fs');
  const served = (await http('GET', '/api/v1/openapi.json', null, undefined)).data;
  const file = JSON.parse(readFileSync(new URL('../docs/openapi.json', import.meta.url), 'utf8'));
  check(JSON.stringify(served) === JSON.stringify(file), 'docs/openapi.json está em dia com a API');
}
// Nada sensível sai pela API: percorre as respostas de todas as rotas de leitura procurando campos internos
const LEAK = /passwordHash|documentHash|totpSecret|totp|keyHash|tokenHash|refreshToken|permissionsExtra|permissionsRevoked|encryptionKey|JWT_|529\.982|52998224725|"document":"\d/;
const reads = ['/conversations', `/conversations/${convId}`, `/conversations/${convId}/messages`, '/customers', `/customers/${cu.data.id}`, '/departments', '/agents', '/customers?q=529.982.247-25'];
for (const path of reads) {
  const r = await v1('GET', path, null, READ);
  check(r.status === 200 && !LEAK.test(JSON.stringify(r.data)), `API: ${path.split('?')[0].replace(/[0-9a-f-]{36}/g, ':id')} sem campos internos nem documento completo`);
}
check(!LEAK.test(JSON.stringify(cu.data)) && !LEAK.test(JSON.stringify(up.data)), 'API: respostas de escrita sem documento completo');
check(!ok().some((r) => LEAK.test(r.body)), 'webhooks: payloads sem campos internos nem documento completo');
const noKeyPanel = await http('GET', '/api/customers', null, undefined);
check(noKeyPanel.status === 401, 'rotas do painel não aceitam chamada sem login');
const keyOnPanel = await http('GET', '/api/users', null, FULL);
check(keyOnPanel.status === 401, 'chave de API não abre rotas do painel (usuários)');
const keyOnAudit = await http('GET', '/api/audit-logs', null, FULL);
check(keyOnAudit.status === 401, 'chave de API não abre a auditoria');

const closed = await v1('POST', `/conversations/${convId}/close`, null, FULL);
check(closed.status === 200 && closed.data.status === 'closed', 'API: finaliza atendimento');
const closedEv = await until(() => events('conversation.closed')[0]);
check(closedEv && closedEv.json.data.conversation.closedAt, 'evento conversation.closed');
check((await v1('POST', `/conversations/${convId}/messages`, { text: 'oi' }, FULL)).status === 400, 'API: não envia em atendimento finalizado');

// ================= Novas tentativas =================
failNext = 2;
await text('5511966660002', 'Gil Retry', 'Mensagem com o receptor fora do ar');
const retried = await until(() => events('message.received').find((r) => r.json.data.message.text?.includes('fora do ar')), 15000);
check(!!retried, 'entrega feita depois de falhas (novas tentativas)');
const dels = (await http('GET', `/api/integrations/webhooks/${wh.data.id}/deliveries`, null, T)).data;
const dRetry = dels.find((d) => d.payload?.data?.message?.text?.includes('fora do ar'));
check(dRetry && dRetry.status === 'done' && dRetry.attempts >= 2, 'histórico mostra as tentativas');
const hookNow = (await http('GET', '/api/integrations/webhooks', null, T)).data.find((h) => h.id === wh.data.id);
check(hookNow.failures === 0 && hookNow.lastStatus === 200 && hookNow.last7d.done > 5, 'webhook volta ao normal depois do sucesso');
const n0 = ok().length;
check((await http('POST', `/api/integrations/webhooks/${wh.data.id}/deliveries/${dRetry.id}/retry`, null, T)).status === 202, 'reenviar entrega');
check(await until(() => ok().length > n0), 'entrega reenviada');

// Segredo novo
const rot = await http('POST', `/api/integrations/webhooks/${wh.data.id}/secret`, null, T);
check(rot.status === 200 && rot.data.secret !== SECRET, 'segredo trocado');
SECRET = rot.data.secret;
await http('POST', `/api/integrations/webhooks/${wh.data.id}/test`, null, T);
const ping2 = await until(() => events('ping')[1]);
check(ping2 && validSig(ping2, SECRET) && !validSig(ping2, wh.data.secret), 'assinatura passa a usar o segredo novo');

// Desligado: não envia
await http('PATCH', `/api/integrations/webhooks/${wh.data.id}`, { active: false }, T);
const n1 = ok().length;
await text('5511966660003', 'Hugo Silêncio', 'Ninguém deve receber');
await sleep(1500);
check(ok().length === n1, 'webhook desligado não recebe eventos');
check((await http('PATCH', `/api/integrations/webhooks/${wh.data.id}`, { url: 'ftp://x' }, T)).status === 400, 'webhook: URL inválida na edição recusada');

// ================= OpenAPI =================
const doc = await http('GET', '/api/v1/openapi.json');
check(doc.status === 200 && doc.data.openapi === '3.1.0' && doc.data.paths['/conversations/{id}/messages']?.post && doc.data.webhooks['conversation.closed'], 'OpenAPI 3.1 com caminhos e eventos de webhook');

// ================= Isolamento e revogação =================
const other = await http('POST', '/api/auth/signup', { companyName: 'Outra API', name: 'Dona', email: `dona-api-${Date.now()}@example.com`, password: 'Outra@123456789' });
const OK = (await http('POST', '/api/integrations/api-keys', { name: 'Outra', scopes: ['conversations:read', 'conversations:write'] }, other.data.accessToken)).data.key;
check((await v1('GET', `/conversations/${convId}`, null, OK)).status === 404, 'isolamento: chave de outra empresa não vê o atendimento');
check((await v1('GET', '/conversations', null, OK)).data.total === 0, 'isolamento: lista vazia para outra empresa');
check((await http('DELETE', `/api/integrations/api-keys/${kRead.data.id}`, null, T)).status === 200, 'chave revogada');
await sleep(50);
check((await v1('GET', '/conversations', null, READ)).status === 401, 'chave revogada para de funcionar na hora');
const aud = (await db.query(`SELECT action FROM audit_logs WHERE action LIKE 'apikey.%' OR action LIKE 'webhook.%'`)).rows.map((r) => r.action);
check(['apikey.create', 'apikey.revoke', 'webhook.create', 'webhook.secret', 'webhook.update'].every((a) => aud.includes(a)), 'chaves e webhooks na auditoria');
check((await http('DELETE', `/api/integrations/webhooks/${wh.data.id}`, null, T)).status === 200, 'webhook excluído');

await db.end();
mock.close();
receiver.close();
console.log(fails ? `\n${fails} FALHA(S)` : '\nTudo certo.');
process.exit(fails ? 1 : 0);
