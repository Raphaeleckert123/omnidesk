// Mensagens de erro não podem entregar nada a um invasor: pilha de execução, caminhos do servidor, SQL, nomes de tabela/índice,
// bibliotecas e versões, variáveis de ambiente, endereços internos, nem diferenças que revelam se um usuário existe.
// Provoca erros de todo jeito (JSON quebrado, UUID/UTF-8/URL inválidos, injeção, corpo gigante, aninhamento profundo, tipos errados,
// duplicidade no banco, rotas e métodos inexistentes, erros de integração) e varre corpo e cabeçalhos das respostas. Roda depois do seed.
import { createRequire } from 'node:module';
import { request } from 'node:http';
import { startMock, TG_TOKEN } from './mock-servers.mjs';

const require = createRequire(new URL('../apps/api/package.json', import.meta.url));
const { Client } = require('pg');
const API = process.env.API_URL ?? 'http://localhost:3001';
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
let fails = 0;
const check = (c, l, extra) => { console.log(`${c ? 'OK  ' : 'FALHA'} ${l}`); if (!c) { fails++; if (extra) console.log('     ' + String(extra).slice(0, 400)); } };

// Padrões que nunca podem aparecer numa resposta de erro
const LEAKS = [
  [/\bat [\w$.<>]+ \(|\bat async |\bat \/|node:internal|\.(ts|js|mjs):\d+(:\d+)?/, 'pilha de execução'],
  [/node_modules|\/home\/|\/app\/|\/usr\/|\/var\/|\/tmp\/|[A-Z]:\\\\|dist\/main/, 'caminho do servidor'],
  [/\b(SELECT|INSERT INTO|UPDATE|DELETE FROM)\b.*\b(FROM|SET|VALUES|WHERE)\b|duplicate key|violates|constraint|relation ".*"|column ".*"|syntax error at or near|invalid input syntax|QueryFailedError|EntityNotFound|could not find any entity/i, 'SQL / banco'],
  [/\b(UQ|IDX|PK|FK|REL)_[A-Za-z0-9_]+/, 'nome de índice/constraint'],
  [/postgres(ql)?:\/\/|redis:\/\/|ECONNREFUSED|ENOTFOUND|ETIMEDOUT|EAI_AGAIN|connect ECONN|127\.0\.0\.1|localhost:\d+|\b10\.\d+\.\d+\.\d+|\b192\.168\.\d+\.\d+|\b172\.(1[6-9]|2\d|3[01])\./, 'endereço interno'],
  [/express|nestjs|typeorm|socket\.io|body-parser|raw-body|http-errors|finalhandler|ioredis|argon2|jsonwebtoken|class-validator|NODE_ENV|process\.env|DATABASE_URL|JWT_|SECRET_KEY|ENCRYPTION_KEY/i, 'biblioteca / variável de ambiente'],
  [/<pre>|<!DOCTYPE|<html/i, 'página HTML de erro do framework'],
];
const HEADER_LEAKS = ['x-powered-by', 'server', 'x-aspnet-version', 'via'];
const seen = new Map();
function inspect(label, res) {
  const text = typeof res.text === 'string' ? res.text : '';
  const hits = res.status >= 400 ? LEAKS.filter(([re]) => re.test(text)).map(([, n]) => n) : [];
  const hdr = HEADER_LEAKS.filter((h) => res.headers[h] !== undefined && !(h === 'server' && /^(caddy|cloudflare)?$/i.test(res.headers[h])));
  seen.set(`${res.status} ${text.slice(0, 90)}`, label);
  return { hits, hdr, text };
}
const failures = [];

// Cliente HTTP "cru": envia exatamente o que mandamos (caminho cru, corpo cru), o que o fetch não deixa fazer
function raw(method, path, { body, headers = {}, token } = {}) {
  return new Promise((resolve) => {
    const u = new URL(API);
    // IP privado diferente a cada chamada: o limite de requisições não esconde a rota de verdade (o painel aceita a rede local)
    const h = { 'X-Forwarded-For': `192.168.${Math.floor(Math.random() * 250) + 1}.${Math.floor(Math.random() * 250) + 1}`, ...headers };
    if (token) h.Authorization = `Bearer ${token}`;
    if (body !== undefined) h['Content-Length'] = Buffer.byteLength(body);
    path = path.replace(/[^\x21-\x7e]/g, (c) => encodeURIComponent(c)); // espaços e acentos viram %XX; o resto segue cru (inclusive % inválido)
    const req = request({ host: u.hostname, port: u.port, path, method, headers: h }, (res) => {
      const chunks = []; res.on('data', (c) => chunks.push(c));
      res.on('end', () => resolve({ status: res.statusCode, headers: res.headers, text: Buffer.concat(chunks).toString('utf8') }));
    });
    req.on('error', (e) => resolve({ status: 0, headers: {}, text: '', err: e.message }));
    req.setTimeout(20000, () => req.destroy());
    if (body !== undefined) req.write(body);
    req.end();
  });
}
const json = (token, method, path, obj) => raw(method, path, { body: obj === undefined ? undefined : JSON.stringify(obj), headers: obj === undefined ? {} : { 'Content-Type': 'application/json' }, token });

async function probe(label, p) {
  const res = await p;
  const r = inspect(label, res);
  if (res.status === 0) { if (!/URL enorme/.test(label)) failures.push(`${label}: conexão derrubada (${res.err})`); return res; } // URL enorme: o Node simplesmente encerra a conexão, sem dizer nada
  if (r.hits.length || r.hdr.length) failures.push(`${label} [${res.status}]: ${[...r.hits, ...r.hdr.map((h) => `cabeçalho ${h}`)].join(', ')} → ${r.text.slice(0, 200).replace(/\s+/g, ' ')}`);
  return res;
}

const msg = async (p) => { const r = await p; try { return JSON.parse(r.text).message; } catch { return r.text; } };
await startMock(4010);
const db = new Client({ connectionString: process.env.DATABASE_URL });
await db.connect();
const login = async (email) => JSON.parse((await json(null, 'POST', '/api/auth/login', { email, password: process.env.SEED_PASSWORD })).text).accessToken;
const T = await login('admin@teste.invalid');
const ANA = await login('ana@teste.invalid');

// ================= 1. Entrada malformada (erros que nascem antes do código da aplicação) =================
const J = { 'Content-Type': 'application/json' };
await probe('JSON quebrado', raw('POST', '/api/auth/login', { body: '{"email": "a@b.c", ', headers: J }));
await probe('JSON com lixo', raw('POST', '/api/auth/login', { body: '{"email":"a@b.c"}}}}', headers: J }));
await probe('corpo não é JSON', raw('POST', '/api/auth/login', { body: 'email=a&password=b', headers: J }));
await probe('JSON com __proto__', raw('POST', '/api/auth/login', { body: '{"__proto__":{"admin":true},"email":"a@b.c","password":"x"}', headers: J }));
await probe('JSON com UTF-8 inválido', raw('POST', '/api/auth/login', { body: Buffer.from([0x7b, 0x22, 0x65, 0x22, 0x3a, 0x22, 0xff, 0xfe, 0x22, 0x7d]).toString('latin1'), headers: J }));
await probe('corpo array', json(null, 'POST', '/api/auth/login', [1, 2, 3]));
await probe('corpo nulo', raw('POST', '/api/auth/login', { body: 'null', headers: J }));
await probe('aninhamento profundo', raw('POST', '/api/auth/login', { body: '['.repeat(50000) + ']'.repeat(50000), headers: J }));
await probe('corpo gigante (25 MB)', raw('POST', '/api/auth/login', { body: '{"a":"' + 'x'.repeat(25 * 1024 * 1024) + '"}', headers: J }));
await probe('charset desconhecido', raw('POST', '/api/auth/login', { body: '{}', headers: { 'Content-Type': 'application/json; charset=klingon' } }));
await probe('Content-Encoding inválido', raw('POST', '/api/auth/login', { body: '{}', headers: { ...J, 'Content-Encoding': 'br' } }));
await probe('gzip corrompido', raw('POST', '/api/auth/login', { body: 'isto nao e gzip', headers: { ...J, 'Content-Encoding': 'gzip' } }));
await probe('URL com % inválido', raw('GET', '/api/%E0%A4%A'));
await probe('URL com % inválido (rota real)', raw('GET', '/api/conversations/%zz', { token: T }));
await probe('URL com byte nulo', raw('GET', '/api/customers?search=a%00b', { token: T }));
await probe('URL enorme', raw('GET', '/api/customers?search=' + 'a'.repeat(100_000), { token: T }));
await probe('caminho com ../', raw('GET', '/api/../../etc/passwd'));
await probe('caminho com ..%2f', raw('GET', '/api/media/..%2f..%2fetc%2fpasswd'));
await probe('rota inexistente', raw('GET', '/api/nao-existe'));
await probe('rota inexistente POST', raw('POST', '/api/nao-existe', { body: '{}', headers: J }));
await probe('método inválido', raw('PROPFIND', '/api/conversations', { token: T }));
check(await msg(raw('PROPFIND', '/api/conversations', { token: T })) === 'Não encontrado', 'método HTTP incomum: 404 genérico');
await probe('raiz', raw('GET', '/'));
await probe('cabeçalho Authorization lixo', raw('GET', '/api/conversations', { headers: { Authorization: 'Bearer ' + 'x'.repeat(8000) } }));
await probe('JWT adulterado', raw('GET', '/api/conversations', { token: T.slice(0, -3) + 'AAA' }));
await probe('JWT alg none', raw('GET', '/api/conversations', { token: Buffer.from('{"alg":"none","typ":"JWT"}').toString('base64url') + '.' + Buffer.from('{"sub":"x","role":"admin"}').toString('base64url') + '.' }));
await probe('Basic em vez de Bearer', raw('GET', '/api/conversations', { headers: { Authorization: 'Basic YTpi' } }));

// Mensagens limpas: nada de eco da entrada nem nome de biblioteca
check(await msg(raw('POST', '/api/auth/login', { body: 'email=a&password=SEGREDO123', headers: J })) === 'Corpo da requisição inválido (JSON mal formado)', 'JSON inválido: resposta fixa, sem repetir o que foi enviado');
check(await msg(raw('POST', '/api/auth/login', { body: 'isto nao e gzip', headers: { ...J, 'Content-Encoding': 'gzip' } })) === 'Corpo da requisição inválido', 'gzip corrompido: resposta fixa, sem nome de biblioteca');
check(await msg(raw('GET', '/api/rota-que-nao-existe-123')) === 'Não encontrado', '404: não repete o caminho pedido nem mostra "Cannot GET"');
check(await msg(raw('GET', '/api/conversations/zzz', { token: T })) === 'Identificador inválido', 'UUID inválido: mensagem própria, sem texto do framework');
const root = await raw('GET', '/');
check(root.status === 404 && root.headers['content-type']?.includes('json') && !/<|Cannot/.test(root.text), 'raiz: 404 em JSON, não a página HTML padrão do Express', root.text);
const big = await raw('POST', '/api/auth/login', { body: '{"a":"' + 'x'.repeat(2 * 1024 * 1024) + '"}', headers: J });
check(big.status === 413 && !/limit|bytes|expected|length/i.test(big.text), 'corpo grande demais: 413 sem revelar o limite exato', big.text);

// ================= 2. Parâmetros inválidos em todas as rotas autenticadas =================
const ROUTES = ['conversations', 'customers', 'channels', 'departments', 'users', 'tags', 'campaigns', 'suppliers', 'knowledge', 'knowledge/unanswered', 'quick-replies',
  'flows', 'automations', 'api-keys', 'webhooks', 'backups', 'audit', 'reports/overview', 'voice/calls', 'settings/inbound', 'settings/queue', 'ai/breaker', 'privacy/requests'];
const BAD = ['zzz', '00000000-0000-0000-0000-000000000000', "'; DROP TABLE users;--", '%27%20OR%201=1--', '${7*7}', '{{7*7}}', '../../x', '%00', '999999999999999999999'];
for (const r of ROUTES) {
  for (const b of BAD) await probe(`GET /${r}/${b}`, raw('GET', `/api/${r}/${b}`, { token: T }));
  await probe(`GET /${r}?limit=abc&page=-1&sort=;--`, raw('GET', `/api/${r}?limit=abc&page=-1&offset=1e99&sort=;--&search=%27&status=%00&from=ontem&to=amanhã`, { token: T }));
  await probe(`GET /${r}?x[]=1&x[a]=2`, raw('GET', `/api/${r}?x[]=1&x[a][b][c]=2&__proto__[x]=1`, { token: T }));
  await probe(`POST /${r} corpo vazio`, json(T, 'POST', `/api/${r}`, {}));
  await probe(`POST /${r} tipos errados`, json(T, 'POST', `/api/${r}`, { name: 123, email: { a: 1 }, id: [], title: null, content: false, departmentId: 'zzz', userId: 42, amount: 'abc' }));
  await probe(`PATCH /${r}/zzz`, json(T, 'PATCH', `/api/${r}/zzz`, { name: 'x' }));
  await probe(`DELETE /${r}/zzz`, json(T, 'DELETE', `/api/${r}/zzz`));
}
// Como atendente (sem permissão) as respostas também não podem entregar nada
for (const r of ROUTES) await probe(`ATENDENTE GET /${r}`, raw('GET', `/api/${r}`, { token: ANA }));

// ================= 3. Erros de banco (duplicidade, referências) =================
const dept = (await json(T, 'GET', '/api/departments')).text;
const d0 = JSON.parse(dept)[0];
await probe('setor duplicado', json(T, 'POST', '/api/departments', { name: d0.name, description: '', distribution: 'round_robin' }));
await probe('usuário duplicado', json(T, 'POST', '/api/users', { name: 'Outro', email: 'ana@teste.invalid', password: 'Senha-Forte-123!', role: 'agent', departmentIds: [] }));
await probe('usuário com setor inexistente', json(T, 'POST', '/api/users', { name: 'X Y', email: 'novo@teste.invalid', password: 'Senha-Forte-123!', role: 'agent', departmentIds: ['00000000-0000-0000-0000-000000000000'] }));
await probe('tag duplicada', (async () => { await json(T, 'POST', '/api/tags', { name: 'dup', color: '#112233' }); return json(T, 'POST', '/api/tags', { name: 'dup', color: '#112233' }); })());
await probe('excluir setor em uso', json(T, 'DELETE', `/api/departments/${d0.id}`));
await probe('transferir para setor inexistente', json(T, 'POST', '/api/conversations/00000000-0000-0000-0000-000000000000/transfer', { departmentId: '00000000-0000-0000-0000-000000000000' }));
await probe('texto com caracteres inválidos para o Postgres', json(T, 'POST', '/api/tags', { name: 'a\u0000b', color: '#112233' }));
await probe('texto enorme em campo', json(T, 'POST', '/api/knowledge', { title: 'x'.repeat(100_000), content: 'y' }));
await probe('número fora do int', json(T, 'POST', '/api/departments', { name: 'Z', description: '', distribution: 'round_robin', slaFirstResponseMin: 99999999999999 }));

// ================= 4. Autenticação: nada que diga se um usuário existe =================
const a = await json(null, 'POST', '/api/auth/login', { email: 'ana@teste.invalid', password: 'senha-errada-123' });
const b = await json(null, 'POST', '/api/auth/login', { email: 'ninguem@teste.invalid', password: 'senha-errada-123' });
const norm = (r) => `${r.status} ${JSON.parse(r.text).message}`;
check(norm(a) === norm(b), 'login: usuário que existe e que não existe recebem exatamente a mesma resposta', `${norm(a)} | ${norm(b)}`);
const t0 = Date.now(); await json(null, 'POST', '/api/auth/login', { email: 'ana@teste.invalid', password: 'x'.repeat(10) }); const tA = Date.now() - t0;
const t1 = Date.now(); await json(null, 'POST', '/api/auth/login', { email: 'ninguem2@teste.invalid', password: 'x'.repeat(10) }); const tB = Date.now() - t1;
check(Math.abs(tA - tB) < 250, `login: tempo de resposta não revela se o usuário existe (${tA} ms × ${tB} ms)`);
await probe('login sem corpo', json(null, 'POST', '/api/auth/login', {}));
await probe('refresh inválido', raw('POST', '/api/auth/refresh', { body: '{"refreshToken":"zzz"}', headers: J }));
await probe('2FA inválido', json(null, 'POST', '/api/auth/2fa/verify', { code: '000000', token: 'zzz' }));
const sa = await json(null, 'POST', '/api/auth/signup', { name: 'A', email: 'ana@teste.invalid', password: 'Senha-Forte-123!', company: 'X' });
check(!/já (existe|cadastrad|está em uso)|exists|already/i.test(sa.text), 'cadastro: não confirma que um e-mail já existe', sa.text);
await probe('cadastro duplicado', Promise.resolve(sa));
await probe('troca de senha com senha atual errada', json(T, 'POST', '/api/auth/change-password', { currentPassword: 'x', newPassword: 'Senha-Forte-123!' }));

// ================= 5. Webhooks e canais públicos =================
const key = JSON.parse((await json(T, 'GET', '/api/channels')).text).find((c) => c.type === 'webchat').publicKey;
await probe('webchat: chave inexistente', json(null, 'POST', '/api/public/webchat/chave-inexistente/session', { name: 'x', email: 'a@b.c' }));
await probe('webchat: sessão sem corpo', json(null, 'POST', `/api/public/webchat/${key}/session`, {}));
await probe('webchat: token inválido', json('lixo', 'POST', '/api/public/webchat/messages', { body: 'oi' }));
await probe('webchat: mensagem gigante', raw('POST', '/api/public/webchat/messages', { body: JSON.stringify({ body: 'x'.repeat(1_000_000) }), headers: J, token: 'lixo' }));
await probe('webhook Telegram: sem segredo', json(null, 'POST', '/api/webhooks/telegram/chave', { update_id: 1 }));
await probe('webhook WhatsApp: assinatura inválida', raw('POST', '/api/webhooks/whatsapp', { body: '{"object":"x"}', headers: { ...J, 'X-Hub-Signature-256': 'sha256=00' } }));
await probe('webhook WhatsApp: verificação errada', raw('GET', '/api/webhooks/whatsapp?hub.mode=subscribe&hub.verify_token=errado&hub.challenge=1'));
await probe('webhook Meta: JSON quebrado', raw('POST', '/api/webhooks/whatsapp', { body: '{"entry":[', headers: { ...J, 'X-Hub-Signature-256': 'sha256=00' } }));
await probe('mídia: link inválido', raw('GET', '/api/media/00000000-0000-0000-0000-000000000000?exp=1&sig=zz'));
await probe('mídia: assinatura expirada', raw('GET', '/api/media/zzz?exp=1&sig=zz'));
await probe('API pública: chave inválida', raw('GET', '/api/v1/conversations', { headers: { 'X-Api-Key': 'odk_zzz' } }));
await probe('API pública: sem chave', raw('GET', '/api/v1/conversations'));

// ================= 6. Erros de integração (o que o servidor viu ao falar com terceiros não pode escorrer) =================
await probe('canal Telegram: token recusado', json(T, 'POST', '/api/channels', { type: 'telegram', name: 'X', secrets: { botToken: '1234:AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA' } }));
await probe('canal WhatsApp: dados inválidos', json(T, 'POST', '/api/channels', { type: 'whatsapp', name: 'W', settings: { phoneNumberId: 'x'.repeat(40) }, secrets: { accessToken: 'abc' } }));
await probe('canal e-mail: servidor inexistente', json(T, 'POST', '/api/channels', { type: 'email', name: 'E', settings: { imapHost: 'host-que-nao-existe.invalid', imapPort: 993, smtpHost: 'host-que-nao-existe.invalid', smtpPort: 587, user: 'a@b.c' }, secrets: { password: 'x' } }));
await probe('IA: provedor inacessível', (async () => {
  await json(T, 'PUT', '/api/settings/ai', { enabled: true, provider: 'custom', model: 'm', baseUrl: 'http://127.0.0.1:1/v1', assistantName: 'Lia', instructions: '', autoClassify: false, autoSummary: false, maskSensitive: true, monthlyTokenLimit: 0, apiKey: 'k' });
  return json(T, 'POST', '/api/ai/test', { question: 'oi, tudo bem?' });
})());
await probe('IA: provedor em rede interna não liberada', json(T, 'PUT', '/api/settings/ai', { enabled: true, provider: 'custom', model: 'm', baseUrl: 'http://169.254.169.254/latest', assistantName: 'Lia', instructions: '', autoClassify: false, autoSummary: false, maskSensitive: true, monthlyTokenLimit: 0, apiKey: 'k' }));
await probe('webhook de saída: URL interna', json(T, 'POST', '/api/webhooks', { name: 'x', url: 'http://127.0.0.1:5432/', events: ['conversation.closed'] }));
await probe('webhook de saída: URL inválida', json(T, 'POST', '/api/webhooks', { name: 'x', url: 'file:///etc/passwd', events: ['conversation.closed'] }));
await probe('backup: destino inacessível', json(T, 'PUT', '/api/backups/settings', { provider: 'other', endpoint: 'http://127.0.0.1:1', bucket: 'x', accessKeyId: 'a', secretAccessKey: 'b', region: 'x' }));
await probe('transcrição: provedor inacessível', json(T, 'PUT', '/api/settings/transcription', { enabled: true, provider: 'custom', model: 'm', baseUrl: 'http://127.0.0.1:1/v1', language: 'pt', autoAudio: false, autoCalls: false, monthlyMinutes: 0, apiKey: 'k' }));
// Fluxo com bloco HTTP apontando para destino interno: o erro não pode voltar para o cliente do webchat
const flowRes = await json(T, 'POST', '/api/flows', { name: 'Fluxo SSRF', graph: { nodes: [{ id: 'start', type: 'start', position: { x: 0, y: 0 }, data: {} }, { id: 'h', type: 'http', position: { x: 0, y: 100 }, data: { url: 'http://127.0.0.1:5432/segredo', method: 'GET', headers: [], body: '', saveAs: 'resp' } }, { id: 'm', type: 'message', position: { x: 0, y: 200 }, data: { text: 'Resultado: {{resp}} / {{resp_erro}}' } }, { id: 'e', type: 'end', position: { x: 0, y: 300 }, data: { text: 'fim' } }], edges: [{ id: 'e1', source: 'start', target: 'h', sourceHandle: 'next' }, { id: 'e2', source: 'h', target: 'm', sourceHandle: 'ok' }, { id: 'e3', source: 'h', target: 'm', sourceHandle: 'error' }, { id: 'e4', source: 'm', target: 'e', sourceHandle: 'next' }] } });
await probe('fluxo com bloco HTTP interno (criação)', Promise.resolve(flowRes));

// ================= 7. Erro 500 de verdade: provocado, deve sair genérico =================
// Estoura o Postgres de propósito (texto com byte nulo dentro de JSON aninhado) e confere o formato da resposta de falha geral.
const r500 = await probe('erro inesperado (byte nulo em jsonb)', json(T, 'PUT', '/api/settings/business-hours', { businessHours: { enabled: true, timezone: 'America/Sao_Paulo', days: { 0: [{ start: '08:00', end: '09:00' }] }, holidays: [], offHoursMessage: 'a\u0000b' } }));
const logText = process.env.API_LOG ? (await import('node:fs')).readFileSync(process.env.API_LOG, 'utf8') : null;
if (logText !== null) check(/\[Erro\].*PUT \/api\/settings\/business-hours/.test(logText.replace(/\x1b\[[0-9;]*m/g, '')), 'o detalhe do erro 500 fica no log do servidor (para depurar), não na resposta');
check(r500.status < 500 || /^\{"statusCode":500,"message":"Internal server error"\}$/.test(r500.text), 'erro inesperado: resposta 500 é genérica', r500.text);

// ================= Resultado =================
const all = [...seen.entries()].filter(([k]) => /^5\d\d /.test(k));
check(all.length === 0 || all.every(([k]) => /^500 \{"statusCode":500,"message":"Internal server error"\}$/.test(k)), 'toda resposta 5xx é a mensagem genérica, sem detalhe', all.map(([k, v]) => `${v}: ${k}`).join('\n     '));
check(failures.length === 0, `nenhuma das ${seen.size > 0 ? 'respostas de erro distintas' : 'respostas'} vaza informação interna (${failures.length} problema(s))`);
for (const f of failures.slice(0, 40)) console.log('     ✗ ' + f);
console.log(`\n(${seen.size} respostas distintas examinadas)`);
if (process.env.SHOW_RESPONSES) for (const [k, v] of seen) console.log(`  ${k}   ← ${v}`);

await db.end();
console.log(fails ? `\n${fails} falha(s)` : '\nTodos os testes de mensagens de erro passaram.');
process.exit(fails ? 1 : 0);
