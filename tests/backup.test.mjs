// Backup completo e restauração (rode depois de fase2/fase3/cripto, que geram conversas, anexos e chaves).
// Precisa de DATABASE_URL, MEDIA_DIR, LOG_DIR e BACKUP_DIR iguais aos da API, e do age instalado (tests/ci.sh exporta).
import { spawnSync } from 'node:child_process';
import { cpSync, existsSync, mkdtempSync, readdirSync, readFileSync, utimesSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = fileURLToPath(new URL('..', import.meta.url));
const require = createRequire(new URL('../apps/api/package.json', import.meta.url));
const { Client } = require('pg');
const API = process.env.API_URL ?? 'http://localhost:3001';
const { DATABASE_URL, MEDIA_DIR, LOG_DIR, BACKUP_DIR, DATA_ENCRYPTION_KEY } = process.env;
for (const [k, v] of Object.entries({ DATABASE_URL, MEDIA_DIR, LOG_DIR, BACKUP_DIR, DATA_ENCRYPTION_KEY })) {
  if (!v) { console.error(`Defina ${k}`); process.exit(1); }
}
let fails = 0;
const check = (ok, msg) => { console.log(`${ok ? 'OK  ' : 'FALHA'} ${msg}`); if (!ok) fails++; };

async function fetchRL(url, opts) {
  for (let i = 0; ; i++) {
    const r = await fetch(url, opts);
    if (r.status !== 429 || i >= 4) return r;
    const wait = Number(r.headers.get('retry-after')) || 15;
    console.log(`     (limite de requisições atingido, aguardando ${wait}s)`);
    await new Promise((ok) => setTimeout(ok, wait * 1000));
  }
}
async function http(method, path, body, token) {
  const h = {};
  if (body !== undefined) h['Content-Type'] = 'application/json';
  if (token) h.Authorization = `Bearer ${token}`;
  const r = await fetchRL(API + path, { method, headers: h, body: body !== undefined ? JSON.stringify(body) : undefined });
  const t = await r.text(); let data; try { data = JSON.parse(t); } catch { data = t; }
  return { status: r.status, data };
}
const login = async (email, password) => (await http('POST', '/api/auth/login', { email, password })).data.accessToken;

// Variáveis do Postgres para os scripts (pg_dump/psql/pg_restore)
const u = new URL(DATABASE_URL);
const PG = { PGHOST: u.hostname, PGPORT: u.port || '5432', PGUSER: decodeURIComponent(u.username), PGPASSWORD: decodeURIComponent(u.password), PGDATABASE: u.pathname.slice(1) };
const work = mkdtempSync(join(tmpdir(), 'omni-backup-'));
const run = (cmd, args, env = {}, input) =>
  spawnSync(cmd, args, { cwd: ROOT, env: { ...process.env, ...PG, ...env }, encoding: 'utf8', input, maxBuffer: 64 << 20 });

// Chaves de teste: par do age (a privada ficaria fora do servidor) e um .env como o do servidor.
const keygen = run('age-keygen', ['-o', join(work, 'backup.key')]);
const pub = /age1[0-9a-z]+/.exec(keygen.stderr + keygen.stdout)?.[0];
check(!!pub, 'chave do age gerada');
const envFile = join(work, 'omnidesk.env');
writeFileSync(envFile, `DATA_ENCRYPTION_KEY=${DATA_ENCRYPTION_KEY}\nJWT_ACCESS_SECRET=${process.env.JWT_ACCESS_SECRET}\n`);
const BK = {
  BACKUP_OUT: BACKUP_DIR, BACKUP_MEDIA_DIR: MEDIA_DIR, BACKUP_LOG_DIRS: LOG_DIR, BACKUP_ENV_FILE: envFile,
  BACKUP_APP_DIR: ROOT, BACKUP_AGE_RECIPIENT: pub,
};
const backup = (args, env = {}) => run('sh', ['deploy/backup.sh', ...args], { ...BK, ...env });

// ---- Quem pode ver e pedir backups
const admin = await login('admin@teste.invalid', 'SENHA-REMOVIDA');
const agent = await login('ana@teste.invalid', 'SENHA-REMOVIDA');
const other = await login('dona@ia.local', 'Outra@123456'); // administradora de outra empresa (criada no teste da fase 3)
check((await http('GET', '/api/backups/access', undefined, admin)).data.canManage === true, 'admin da primeira empresa (dona do servidor) gerencia backups');
check((await http('GET', '/api/backups', undefined, agent)).status === 403, 'atendente não vê backups');
check((await http('GET', '/api/backups/access', undefined, other)).data.canManage === false, 'admin de outra empresa não gerencia backups');
check((await http('GET', '/api/backups', undefined, other)).status === 403, 'admin de outra empresa não lista backups do servidor');
check((await http('POST', '/api/backups', {}, other)).status === 403, 'admin de outra empresa não pede backup');

// ---- Pedido pelo painel, atendido pelo serviço de backup
const req = await http('POST', '/api/backups', {}, admin);
check(req.status === 202 && req.data.status === 'requested', 'painel pede backup (fica na fila)');
const again = await http('POST', '/api/backups', {}, admin);
check(again.data.alreadyPending && again.data.id === req.data.id, 'segundo pedido com um na fila não cria outro');

const db = new Client({ connectionString: DATABASE_URL });
await db.connect();
const one = async (sql, p) => (await db.query(sql, p)).rows;
const counts = async () => Object.fromEntries((await one(
  `SELECT 'messages' t, count(*)::int n FROM messages UNION ALL SELECT 'conversations', count(*)::int FROM conversations
   UNION ALL SELECT 'contacts', count(*)::int FROM contacts`)).map((r) => [r.t, r.n]));
const before = await counts();

const r1 = backup(['once']);
check(r1.status === 0, `serviço de backup atende o pedido${r1.status ? `: ${r1.stdout}${r1.stderr}` : ''}`);
const list = (await http('GET', '/api/backups', undefined, admin)).data;
const run1 = list.runs.find((x) => x.id === req.data.id);
check(run1?.status === 'ok' && run1.trigger === 'manual', 'painel mostra o backup concluído');
check(run1?.encrypted === true && run1?.keysIncluded === true, 'backup cifrado e com as chaves');
const names = (run1?.components ?? []).map((c) => c.name).sort().join(',');
check(names === 'app,database,keys,logs,media', `conteúdo completo: ${names}`);
check(run1?.available === true && run1.totalBytes > 0, 'painel confirma que os arquivos estão no servidor');
check(/^\d+\.\d+\.\d+/.test(run1?.appVersion ?? ''), `versão da aplicação registrada (${run1?.appVersion})`);
check(list.lastOk?.id === run1?.id, 'último backup concluído aparece no resumo');
const label = run1.label;

// ---- Nada em claro no servidor
const files = readdirSync(BACKUP_DIR).filter((f) => f.includes(label));
const dataFiles = files.filter((f) => !/^(manifest|checksums)_/.test(f));
check(dataFiles.length === 5 && dataFiles.every((f) => f.endsWith('.age')), `todos os arquivos de dados cifrados (${dataFiles.length})`);
const leaks = files.filter((f) => readFileSync(join(BACKUP_DIR, f)).includes(Buffer.from(DATA_ENCRYPTION_KEY)));
check(leaks.length === 0, 'a DATA_ENCRYPTION_KEY não aparece em claro em nenhum arquivo do backup');
const manifest = JSON.parse(readFileSync(join(BACKUP_DIR, `manifest_${label}.json`), 'utf8'));
check(manifest.counts?.messages === before.messages && manifest.counts.messages > 0, `manifesto registra ${manifest.counts?.messages} mensagens`);

// ---- Integridade
check(backup(['verify', label]).status === 0, 'conferência de integridade passa');
const tampered = mkdtempSync(join(tmpdir(), 'omni-adulterado-'));
cpSync(BACKUP_DIR, tampered, { recursive: true });
const dumpName = dataFiles.find((f) => f.startsWith('omni_'));
const buf = readFileSync(join(tampered, dumpName)); buf[buf.length - 10] ^= 0xff; writeFileSync(join(tampered, dumpName), buf);
check(backup(['verify', label], { BACKUP_OUT: tampered }).status !== 0, 'arquivo adulterado é detectado');

// ---- Teste de restauração (script do servidor, com base temporária)
const restoreEnv = { BACKUP_DIR, AGE_KEY: join(work, 'backup.key'), RESTORE_LOCAL: '1' };
const t1 = run('sh', ['deploy/restore.sh', '--teste', label], restoreEnv);
check(t1.status === 0 && /messages: \d+ \(confere\)/.test(t1.stdout) && /concluído/.test(t1.stdout),
  `restore.sh --teste restaura e confere as contagens${t1.status ? `: ${t1.stdout}${t1.stderr}` : ''}`);
const t2 = run('sh', ['deploy/restore.sh', '--teste', label], { ...restoreEnv, AGE_KEY: envFile });
check(t2.status !== 0, 'teste de restauração falha com a chave errada');

// ---- Recuperação de desastre: servidor novo só com o backup e a chave privada do age
const keysOut = join(work, 'env.restaurado');
const k = run('sh', ['deploy/restore.sh', '--chaves', label, keysOut], restoreEnv);
const restoredEnv = existsSync(keysOut) ? readFileSync(keysOut, 'utf8') : '';
check(k.status === 0 && restoredEnv.includes(`DATA_ENCRYPTION_KEY=${DATA_ENCRYPTION_KEY}`), 'chaves recuperadas do backup');
const restoredKey = /DATA_ENCRYPTION_KEY=(.+)/.exec(restoredEnv)?.[1] ?? '';

const drDb = 'omni_recuperacao';
await one(`DROP DATABASE IF EXISTS ${drDb}`).catch(() => {});
await one(`CREATE DATABASE ${drDb}`);
const age = spawnSync('age', ['-d', '-i', join(work, 'backup.key'), join(BACKUP_DIR, dumpName)], { maxBuffer: 256 << 20 });
// Mesmo caminho do restore.sh: dump → SQL (sem o SET que clientes 17+ gravam e o Postgres 16 recusa) → psql.
const sql = spawnSync('pg_restore', ['--no-owner', '--no-comments', '-f', '-'], { input: age.stdout, maxBuffer: 256 << 20, encoding: 'utf8' }).stdout
  .split('\n').filter((l) => !l.startsWith('SET transaction_timeout')).join('\n');
const pr = spawnSync('psql', ['-d', drDb, '-q', '-v', 'ON_ERROR_STOP=1', '-o', '/dev/null'], { env: { ...process.env, ...PG }, input: sql, encoding: 'utf8', maxBuffer: 256 << 20 });
check(age.status === 0 && pr.status === 0, `banco restaurado numa base nova${pr.status ? `: ${pr.stderr}` : ''}`);
const drUrl = new URL(DATABASE_URL); drUrl.pathname = `/${drDb}`;
const dr = new Client({ connectionString: drUrl.toString() });
await dr.connect();
const drCounts = Object.fromEntries((await dr.query(
  `SELECT 'messages' t, count(*)::int n FROM messages UNION ALL SELECT 'conversations', count(*)::int FROM conversations
   UNION ALL SELECT 'contacts', count(*)::int FROM contacts`)).rows.map((r) => [r.t, r.n]));
check(JSON.stringify(drCounts) === JSON.stringify(before), `mesmas conversas, mensagens e contatos (${JSON.stringify(drCounts)})`);
const sample = (await dr.query(`SELECT body FROM messages WHERE body LIKE 'enc1:%' ORDER BY "createdAt" LIMIT 5`)).rows.map((r) => r.body);
await dr.end();
await one(`DROP DATABASE ${drDb}`);
// Abre as mensagens restauradas só com a chave que veio do backup (processo separado, como num servidor novo).
const decrypt = spawnSync(process.execPath, ['--input-type=module', '-e', `
  const { openText } = await import(${JSON.stringify(new URL('../apps/api/dist/common/crypto.js', import.meta.url).href)});
  const bodies = JSON.parse(process.argv[1]);
  console.log(JSON.stringify(bodies.map((b) => openText(b))));`, JSON.stringify(sample)],
{ env: { PATH: process.env.PATH, DATABASE_URL: 'postgres://x@localhost/x', DATA_ENCRYPTION_KEY: restoredKey,
  JWT_ACCESS_SECRET: process.env.JWT_ACCESS_SECRET, WEBCHAT_JWT_SECRET: process.env.WEBCHAT_JWT_SECRET }, encoding: 'utf8' });
let plain = [];
try { plain = JSON.parse(decrypt.stdout.trim().split('\n').pop()); } catch { /* falha abaixo */ }
check(sample.length > 0 && plain.length === sample.length && plain.every((p) => typeof p === 'string' && !p.startsWith('enc1:')),
  `mensagens restauradas abrem com a chave do backup (${plain.length}/${sample.length})${decrypt.status ? `: ${decrypt.stderr}` : ''}`);

// ---- Anexos, logs e aplicação
const list_ = (name) => {
  const f = dataFiles.find((x) => x.startsWith(`${name}_`));
  const r = spawnSync('sh', ['-c', `age -d -i "$1" "$2" | tar -tzf -`, 'sh', join(work, 'backup.key'), join(BACKUP_DIR, f)], { encoding: 'utf8', maxBuffer: 64 << 20 });
  return r.stdout.split('\n').filter(Boolean);
};
const mediaFiles = readdirSync(MEDIA_DIR, { recursive: true }).length;
check(list_('media').length >= mediaFiles && mediaFiles > 0, `anexos no backup (${mediaFiles} itens na pasta)`);
const logs = list_('logs');
check(logs.some((f) => /api-\d{4}-\d{2}-\d{2}\.log$/.test(f)), 'logs da API (arquivo do dia) no backup');
check(logs.some((f) => f.endsWith('auditoria.csv')), 'trilha de auditoria (CSV) no backup');
const audit = spawnSync('sh', ['-c', `age -d -i "$1" "$2" | tar -xzOf - ./auditoria.csv`, 'sh', join(work, 'backup.key'),
  join(BACKUP_DIR, dataFiles.find((x) => x.startsWith('logs_')))], { encoding: 'utf8', maxBuffer: 64 << 20 }).stdout;
check(audit.includes('backup.requested'), 'auditoria registra o pedido de backup');
const app = list_('app');
check(['./README.md', './deploy/backup.sh', './apps/api/src/main.ts', './apps/api/src/backups/backups.service.ts', './docker-compose.yml'].every((f) => app.includes(f)), `aplicação no backup (${app.length} arquivos)`);
check(!app.some((f) => /(^|\/)\.env(\.local)?$/.test(f) || f.includes('node_modules/') || f.includes('/dist/')), 'aplicação sem .env, dependências ou compilados');
check(list_('keys').includes('omnidesk.env'), 'arquivo de chaves no backup cifrado');

// ---- Sem criptografia: chaves ficam de fora
const plainRun = backup(['now'], { BACKUP_AGE_RECIPIENT: '' });
const latest = (await http('GET', '/api/backups', undefined, admin)).data.runs[0];
check(plainRun.status === 0 && latest.status === 'ok' && latest.encrypted === false, 'backup sem age funciona (em claro)');
check(latest.keysIncluded === false && !latest.components.some((c) => c.name === 'keys') && /chaves fora/i.test(latest.error ?? ''),
  'sem criptografia, as chaves nunca entram (e o painel avisa)');
check(!readdirSync(BACKUP_DIR).filter((f) => f.includes(latest.label)).some((f) => readFileSync(join(BACKUP_DIR, f)).includes(Buffer.from(DATA_ENCRYPTION_KEY))),
  'backup em claro não contém a DATA_ENCRYPTION_KEY');

// ---- Falha: registra o erro e não deixa arquivo pela metade
const failRun = backup(['now'], { BACKUP_AGE_RECIPIENT: 'age1chaveinvalida' });
const failed = (await http('GET', '/api/backups', undefined, admin)).data.runs[0];
check(failRun.status !== 0 && failed.status === 'failed' && /banco de dados/.test(failed.error ?? ''), 'falha aparece no painel com o motivo');
check(!readdirSync(BACKUP_DIR).some((f) => /\.(tmp|fail)$/.test(f)), 'falha não deixa arquivos pela metade');

// ---- Retenção
const old = join(BACKUP_DIR, 'omni_2020-01-01_030000.dump.age');
writeFileSync(old, 'antigo');
const past = new Date(Date.now() - 40 * 86_400_000);
utimesSync(old, past, past);
backup(['now'], { BACKUP_KEEP_DAYS: '14' });
check(!existsSync(old), 'backups mais antigos que BACKUP_KEEP_DAYS são apagados');
check(existsSync(join(BACKUP_DIR, `manifest_${label}.json`)), 'backups recentes continuam');

await db.end();
if (fails) { console.error(`\n${fails} verificação(ões) falharam`); process.exit(1); }
console.log('\nTodos os testes de backup passaram');
