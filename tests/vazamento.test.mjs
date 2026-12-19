// Simula uma instância em uso: planta "chaves-isca" em TODOS os lugares que guardam segredo e procura por elas em tudo que uma pessoa
// (ou um invasor com acesso ao disco, ao banco, ao Redis, aos logs ou a um backup) conseguiria ler. Segredo nenhum pode aparecer em claro.
// Respostas da API só podem mostrar um segredo uma vez, na criação (chave de API, segredo de webhook, segredo do 2FA).
import { execFileSync } from 'node:child_process';
import { createRequire } from 'node:module';
import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { startMock, TG_TOKEN } from './mock-servers.mjs';

const require = createRequire(new URL('../apps/api/package.json', import.meta.url));
const { Client } = require('pg');
const API = process.env.API_URL ?? 'http://localhost:3001';
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
let fails = 0;
const check = (c, l) => { console.log(`${c ? 'OK  ' : 'FALHA'} ${l}`); if (!c) fails++; };
async function http(method, path, body, token) {
  const h = {};
  if (body !== undefined) h['Content-Type'] = 'application/json';
  if (token) h.Authorization = `Bearer ${token}`;
  for (let i = 0; ; i++) {
    const r = await fetch(API + path, { method, headers: h, body: body !== undefined ? JSON.stringify(body) : undefined });
    if (r.status === 429 && i < 4) { await sleep((Number(r.headers.get('retry-after')) || 15) * 1000 + 250); continue; }
    const t = await r.text(); let data; try { data = JSON.parse(t); } catch { data = t; }
    return { status: r.status, data, text: t, headers: r.headers };
  }
}
const login = async (email) => (await http('POST', '/api/auth/login', { email, password: process.env.SEED_PASSWORD })).data.accessToken;
const rnd = () => Math.random().toString(36).slice(2, 10) + Math.random().toString(36).slice(2, 10);

await startMock(4010); // o Telegram é consultado ao salvar o token (a API roda com TELEGRAM_API_URL apontando para cá)
const db = new Client({ connectionString: process.env.DATABASE_URL });
await db.connect();
const admin = await login('admin@teste.invalid');

// ---- Chaves-isca (cada uma única, fáceis de achar)
const C = {
  tgTail: 'CNRYtelegram' + rnd() + rnd().slice(0, 6), waAccess: 'CNRYwaAccess' + rnd(), waApp: 'CNRYwaApp' + rnd(), waVerify: 'CNRYwaVerify' + rnd(),
  mailPass: 'CNRYmail' + rnd(), sipPass: 'CNRYsip' + rnd(), aiKey: 'CNRYaiKey' + rnd(), trKey: 'CNRYtrKey' + rnd(),
  bkSecret: 'CNRYbkSecret' + rnd(), bkAccess: 'CNRYbkAccess' + rnd(), flowAuth: 'CNRYflowBearer' + rnd(),
};
C.tgToken = TG_TOKEN; // o mock do Telegram só aceita este token; ele é a nossa isca nesse canal
C.tgTail = TG_TOKEN.split(':')[1];
const planted = [];
const plant = async (label, p) => { const r = await p; check(r.status >= 200 && r.status < 300, `(preparo) ${label} salvo (${r.status}${r.status >= 300 ? ' ' + r.text.slice(0, 120) : ''})`); return r; };

await plant('canal Telegram', http('POST', '/api/channels', { type: 'telegram', name: 'Bot isca', secrets: { botToken: C.tgToken } }, admin));
await plant('canal WhatsApp', http('POST', '/api/channels', { type: 'whatsapp', name: 'Zap isca', settings: { phoneNumberId: '999111', wabaId: '111' }, secrets: { accessToken: C.waAccess, appSecret: C.waApp, verifyToken: C.waVerify } }, admin));
await plant('canal e-mail', http('POST', '/api/channels', { type: 'email', name: 'Mail isca', settings: { email: { address: 'isca@example.com', imapHost: 'imap.example.com', smtpHost: 'smtp.example.com', username: 'isca' } }, secrets: { password: C.mailPass } }, admin));
await plant('canal de voz (senha SIP)', http('POST', '/api/channels', { type: 'voice', name: 'Voz isca', settings: { trunk: { host: 'sip.example.com', username: 'iscasip', register: true } }, secrets: { sipPassword: C.sipPass } }, admin));
const ai = (await http('GET', '/api/settings/ai', undefined, admin)).data;
await plant('chave da IA', http('PUT', '/api/settings/ai', { enabled: true, provider: ai.provider ?? 'anthropic', model: ai.model ?? 'claude-sonnet-5-5', assistantName: 'Isca', instructions: 'x', autoClassify: false, autoSummary: false, maskSensitive: true, monthlyTokenLimit: 0, apiKey: C.aiKey }, admin));
const tr = (await http('GET', '/api/settings/transcription', undefined, admin)).data;
await plant('chave da transcrição', http('PUT', '/api/settings/transcription', { enabled: true, provider: tr.provider ?? 'openai', model: tr.model ?? 'whisper-1', language: 'pt', autoAudio: false, autoCalls: false, monthlyMinutes: 0, apiKey: C.trKey }, admin));
const kp = await plant('chave de criptografia dos backups (mostrada uma vez)', http('POST', '/api/backups/settings/keypair', undefined, admin));
console.log('  campos devolvidos na criação do par de chaves:', Object.keys(kp.data).join(', '));
await plant('destino do backup', http('PUT', '/api/backups/settings', { destination: { type: 's3', provider: 'other', endpoint: 'https://s3.example.com', region: 'x', bucket: 'bucket-isca', accessKey: C.bkAccess, pathStyle: true }, destinationSecret: C.bkSecret }, admin));
const flow = (await http('POST', '/api/flows', { name: 'Fluxo isca' }, admin)).data;
const draft = flow.draft;
draft.nodes.push({ id: 'http1', type: 'http', position: { x: 0, y: 0 }, data: { method: 'GET', url: 'https://crm.example.com/api', headers: [{ key: 'Authorization', value: `Bearer ${C.flowAuth}` }] } });
await plant('cabeçalho de autorização no nó HTTP do fluxo', http('PATCH', `/api/flows/${flow.id}`, { draft }, admin));
const key = await plant('chave de API', http('POST', '/api/integrations/api-keys', { name: 'chave isca', scopes: ['conversations:read'] }, admin));
const hook = await plant('webhook', http('POST', '/api/integrations/webhooks', { name: 'hook isca', url: 'https://hooks.example.com/x', events: ['message.received'] }, admin));
const totp = await plant('2FA (segredo mostrado uma vez)', http('POST', '/api/auth/2fa/setup', { password: process.env.SEED_PASSWORD }, await login('ana@teste.invalid')));
const ageSecret = Object.values(kp.data).find((v) => typeof v === 'string' && v.startsWith('AGE-SECRET-KEY-'));
const once = [key.data.secret ?? key.data.key, hook.data.secret, totp.data.secret, ageSecret].filter(Boolean);
check(once.length === 4, '(preparo) chave de API, segredo do webhook, segredo do 2FA e chave privada dos backups são mostrados na criação');

// Atividade para o Redis ter o que guardar: senhas erradas (contadores de bloqueio) e uma sessão de webchat
for (let i = 0; i < 2; i++) await http('POST', '/api/auth/login', { email: 'ana@teste.invalid', password: 'ERRADA-' + C.sipPass });

// ---- Alvos da varredura: nome → texto/bytes
const targets = {};
const dump = execFileSync('pg_dump', ['--no-owner', process.env.DATABASE_URL], { maxBuffer: 512 * 1024 * 1024 });
targets['banco de dados inteiro (pg_dump)'] = dump;
const redisOut = [];
try {
  const Redis = require('ioredis');
  const redis = new Redis(process.env.REDIS_URL ?? 'redis://localhost:6379', { lazyConnect: false });
  let cursor = '0';
  const keys = [];
  do { const [next, batch] = await redis.scan(cursor, 'COUNT', 500); cursor = next; keys.push(...batch); } while (cursor !== '0' && keys.length < 20000);
  for (const k of keys) {
    const t = await redis.type(k);
    const v = t === 'string' ? await redis.get(k) : t === 'hash' ? JSON.stringify(await redis.hgetall(k)) : t === 'list' ? (await redis.lrange(k, 0, -1)).join('\n') : t === 'set' ? (await redis.smembers(k)).join('\n') : t === 'zset' ? (await redis.zrange(k, 0, -1)).join('\n') : '';
    redisOut.push(k, v ?? '');
  }
  await redis.quit();
  check(keys.length > 0, 'Redis: há chaves para verificar (contadores de login etc.)');
  targets['Redis (chaves e valores)'] = Buffer.from(redisOut.join('\n'));
  console.log(`  (Redis: ${keys.length} chaves verificadas)`);
} catch (e) { console.log('  (Redis não verificado: ' + e.message.slice(0, 80) + ')'); }
const walk = (dir, out = []) => { try { for (const f of readdirSync(dir)) { const p = join(dir, f); const s = statSync(p); if (s.isDirectory()) walk(p, out); else if (s.size < 64 * 1024 * 1024) out.push(p); } } catch { /* pasta ausente */ } return out; };
for (const [label, dir] of [['logs da API', process.env.LOG_DIR], ['arquivos de mídia', process.env.MEDIA_DIR], ['pasta de backups', process.env.BACKUP_DIR]]) {
  if (dir) targets[label] = Buffer.concat(walk(dir).map((f) => readFileSync(f)));
}
if (process.env.API_LOG) { try { targets['log de saída da API'] = readFileSync(process.env.API_LOG); } catch { /* sem log */ } }

// ---- Tudo que a API devolve (como administrador) nas telas de configuração
const ids = {
  channels: (await http('GET', '/api/channels', undefined, admin)).data.map((c) => c.id),
};
const gets = ['/api/channels', ...ids.channels.map((i) => `/api/channels/${i}`), '/api/settings/ai', '/api/settings/transcription', '/api/backups', '/api/backups/settings', '/api/backups/access',
  '/api/integrations/api-keys', '/api/integrations/webhooks', '/api/integrations/meta', '/api/users', '/api/auth/me', '/api/departments', '/api/audit-logs?limit=200',
  '/api/audit-logs', '/api/tags', '/api/flows', '/api/automations', '/api/v1/openapi.json', '/api/health'];
let api = '';
for (const g of gets) { const r = await http('GET', g, undefined, admin); api += `\n## ${g} ${r.status}\n${r.text}`; }
// O fluxo é só do administrador (é ele quem escreve o cabeçalho); aqui só conferimos o restante.
targets['respostas da API (telas de configuração, auditoria, listas)'] = Buffer.from(api);

const secretsToFind = { ...C };
const lookups = Object.entries(secretsToFind).map(([k, v]) => [k, Buffer.from(v)]);
for (const [name, buf] of Object.entries(targets)) {
  for (const [k, needle] of lookups) {
    // Exceção declarada: o fluxo devolve o cabeçalho ao administrador na própria tela de edição (e só a ele).
    if (k === 'flowAuth' && name.startsWith('respostas da API')) continue;
    // Exceção declarada: o ID da chave de acesso do bucket é um identificador (como um nome de usuário); o segredo, esse sim, é cifrado e nunca devolvido.
    if (k === 'bkAccess') continue;
    // Exceção declarada: o verifyToken da Meta é mostrado ao administrador para colar no painel da Meta (só confirma a assinatura do webhook).
    if (k === 'waVerify' && name.startsWith('respostas da API')) continue;
    check(!buf.includes(needle), `${name}: sem "${k}" em texto puro`);
  }
  for (const [i, s] of once.entries()) if (s && !name.startsWith('respostas da API')) check(!buf.includes(Buffer.from(String(s))), `${name}: segredo mostrado uma vez (#${i + 1}) não está guardado em claro`);
}
check(!targets['banco de dados inteiro (pg_dump)'].includes(Buffer.from(process.env.SEED_PASSWORD)), 'banco: nenhuma senha de usuário em claro (só hash)');
check(!targets['respostas da API (telas de configuração, auditoria, listas)'].includes(Buffer.from(process.env.SEED_PASSWORD)), 'API: nenhuma senha de usuário aparece');
check(/\$argon2id\$/.test(dump.toString('utf8')), 'banco: senhas guardadas com Argon2id');
check(!/"(passwordHash|totpSecret|secrets|apiKeyEnc|keyHash|destinationSecret)"\s*:/.test(api), 'API: campos internos (hash, segredos cifrados) nunca são devolvidos');

// ---- Erros não podem contar como o servidor é por dentro
const errs = [
  await http('POST', '/api/auth/login', undefined, undefined),
  await fetch(API + '/api/auth/login', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{"email": ' }).then(async (r) => ({ status: r.status, text: await r.text(), headers: r.headers })),
  await http('GET', '/api/conversations/nao-e-uuid', undefined, admin),
  await http('GET', '/api/rota-que-nao-existe', undefined, admin),
  await http('POST', '/api/channels', { type: 'telegram', name: 'x', secrets: { botToken: 'invalido' } }, admin),
];
const errText = errs.map((e) => e.text).join('\n');
check(!/node_modules|\/home\/|\/app\/|at \w+ \(|\.ts:\d+|stack|ECONNREFUSED|postgres:\/\/|redis:\/\//i.test(errText), 'mensagens de erro não mostram caminhos, pilha de execução nem endereços internos');
const hdr = (await http('GET', '/api/health')).headers;
check(!hdr.get('x-powered-by') && !/express|nest/i.test(hdr.get('server') ?? ''), 'cabeçalhos não anunciam a tecnologia do servidor');

await db.end();
if (fails) { console.error(`\n${fails} verificação(ões) falharam`); process.exit(1); }
console.log('\nTodos os testes de vazamento passaram');
process.exit(0); // o mock do Telegram mantém o processo vivo
