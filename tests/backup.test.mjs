// Backup completo e restauração (rode depois de fase2/fase3/cripto, que geram conversas, anexos e chaves).
// Precisa de DATABASE_URL, MEDIA_DIR, LOG_DIR e BACKUP_DIR iguais aos da API, e do age instalado (tests/ci.sh exporta).
import { spawn, spawnSync } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { cpSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, utimesSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { startMockS3 } from './mock-s3.mjs';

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
const admin = await login('admin@teste.invalid', process.env.SEED_PASSWORD);
const agent = await login('ana@teste.invalid', process.env.SEED_PASSWORD);
const other = await login('dona@ia.local', 'Outra@123456'); // administradora de outra empresa (criada no teste da fase 3)
check((await http('GET', '/api/backups/access', undefined, admin)).data.canManage === true, 'só o e-mail listado em BACKUP_ADMIN_EMAILS gerencia backups');
check((await http('GET', '/api/backups', undefined, agent)).status === 403, 'atendente não vê backups');
check((await http('GET', '/api/backups/access', undefined, other)).data.canManage === false, 'admin de outra empresa não gerencia backups');
check((await http('GET', '/api/backups', undefined, other)).status === 403, 'admin de outra empresa não lista backups do servidor');
await http('POST', '/api/users', { name: 'Admin Colega', email: 'colega@teste.invalid', password: 'Colega@123456', role: 'admin' }, admin);
const colega = await login('colega@teste.invalid', 'Colega@123456');
check((await http('GET', '/api/backups/access', undefined, colega)).data.canManage === false && (await http('PUT', '/api/backups/settings', { includeLogs: true }, colega)).status === 403, 'outro admin da MESMA empresa (fora da lista) não gerencia nem troca chave/destino');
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
check(names === 'database,keys,media', `conteúdo padrão: banco, chaves e anexos, sem aplicação nem logs (${names})`);
check(run1?.available === true && run1.totalBytes > 0, 'painel confirma que os arquivos estão no servidor');
check(/^\d+\.\d+\.\d+/.test(run1?.appVersion ?? ''), `versão da aplicação registrada (${run1?.appVersion})`);
check(list.lastOk?.id === run1?.id, 'último backup concluído aparece no resumo');
const label = run1.label;

// ---- Nada em claro no servidor
const files = readdirSync(BACKUP_DIR).filter((f) => f.includes(label));
const dataFiles = files.filter((f) => !/^(manifest|checksums)_/.test(f));
check(dataFiles.length === 3 && dataFiles.every((f) => f.endsWith('.age')), `todos os arquivos de dados cifrados (${dataFiles.length})`);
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

// ---- Anexos e chaves
const list_ = (name) => {
  const f = dataFiles.find((x) => x.startsWith(`${name}_`));
  const r = spawnSync('sh', ['-c', `age -d -i "$1" "$2" | tar -tzf -`, 'sh', join(work, 'backup.key'), join(BACKUP_DIR, f)], { encoding: 'utf8', maxBuffer: 64 << 20 });
  return r.stdout.split('\n').filter(Boolean);
};
const mediaFiles = readdirSync(MEDIA_DIR, { recursive: true }).length;
check(list_('media').length >= mediaFiles && mediaFiles > 0, `anexos no backup (${mediaFiles} itens na pasta)`);
check(list_('keys').includes('omnidesk.env'), 'arquivo de chaves no backup cifrado');

// ---- Operação rodando: uma gravação cresce enquanto os anexos são copiados
{
  const busy = join(work, 'anexos-em-uso'); mkdirSync(busy);
  writeFileSync(join(busy, 'pronta.wav'), 'pronta');
  writeFileSync(join(busy, 'gravando.wav'), randomBytes(48 << 20));
  const writer = spawn('sh', ['-c', 'while :; do echo x >> "$1"; done', 'sh', join(busy, 'gravando.wav')], { stdio: 'ignore' });
  const out = join(work, 'saida-em-uso'); mkdirSync(out);
  const live = { BACKUP_OUT: out, BACKUP_MEDIA_DIR: busy };
  const r = backup(['now'], live);
  writer.kill();
  const f = readdirSync(out).find((x) => x.startsWith('media_'));
  const names = f ? run('sh', ['-c', 'age -d -i "$1" "$2" | tar -tzf -', 'sh', join(work, 'backup.key'), join(out, f)]).stdout : '';
  check(r.status === 0 && names.includes('pronta.wav') && names.includes('gravando.wav'), `backup termina com gravação sendo escrita durante a cópia (${r.status}${r.stdout.includes('FALHOU') ? `: ${r.stdout.trim().split('\n').pop()}` : ''})`);
  // Erro de verdade do tar (código 2, ex.: disco com defeito) continua sendo falha.
  const bin = join(work, 'bin'); mkdirSync(bin);
  writeFileSync(join(bin, 'tar'), '#!/bin/sh\n[ "$1" = --version ] && { echo "tar (GNU tar)"; exit 0; }\nexit 2\n', { mode: 0o755 });
  check(/FALHOU \(anexos\)/.test(backup(['now'], { ...live, PATH: `${bin}:${process.env.PATH}` }).stdout), 'erro de leitura nos anexos ainda derruba o backup');
}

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

// ---- Configuração pelo painel e envio para a nuvem
const S3 = { port: 4050, accessKey: 'bk-access', secretKey: 'bk-secret' };
const mock = await startMockS3(S3);
const objs = async () => (await (await fetch(`http://127.0.0.1:${S3.port}/_control/objects`)).json());
const until = async (fn, ms = 30000) => { const t = Date.now(); for (;;) { const v = await fn(); if (v) return v; if (Date.now() - t > ms) return null; await new Promise((r) => setTimeout(r, 300)); } };
const dest = (over = {}) => ({ type: 's3', provider: 'other', endpoint: `http://localhost:${S3.port}`, region: 'us-east-1', bucket: 'bkp', prefix: 'omni', accessKey: S3.accessKey, pathStyle: true, keepDays: 30, ...over });
const put = (body, tk = admin) => http('PUT', '/api/backups/settings', body, tk);

check((await http('GET', '/api/backups/settings', undefined, agent)).status === 403, 'atendente não vê a configuração de backup');
check((await put({ includeLogs: true }, other)).status === 403, 'admin de outra empresa não altera a configuração');
check((await put({ ageRecipient: 'age1curta' })).status === 400, 'chave pública inválida é recusada');
check((await put({ destination: dest(), destinationSecret: S3.secretKey })).status === 400, 'nuvem sem criptografia configurada é recusada');
const kp = (await http('POST', '/api/backups/settings/keypair', {}, admin)).data;
check(/^age1/.test(kp.recipient ?? '') && /^AGE-SECRET-KEY-/.test(kp.identity ?? ''), 'painel gera par de chaves (privada devolvida uma vez)');
const idFile = join(work, 'gerada.key'); writeFileSync(idFile, kp.identity + '\n', { mode: 0o600 });
const s1 = await put({ ageRecipient: kp.recipient, includeLogs: true, hour: 4, keepDays: 7 });
check(s1.status === 200 && s1.data.ageRecipient === kp.recipient && s1.data.includeLogs === true, 'configuração salva');
check(!JSON.stringify(s1.data).includes(kp.identity), 'a chave privada não fica no servidor');
check((await put({ destination: dest({ endpoint: 'http://example.com' }), destinationSecret: S3.secretKey })).status === 400, 'endereço http fora da lista é recusado');
check((await put({ destination: dest({ endpoint: 'https://s3.{region}.amazonaws.com' }), destinationSecret: S3.secretKey })).status === 400, 'endereço com {region} sem trocar é recusado');
check((await put({ destination: dest() })).status === 400, 'nuvem sem secret key é recusada');

const t0 = await put({ destination: dest(), destinationSecret: 'errado' });
check(t0.status === 200 && t0.data.hasDestinationSecret === true && !JSON.stringify(t0.data).includes('errado'), 'secret salva e nunca devolvida');
const tBad = (await http('POST', '/api/backups/settings/test', {}, admin)).data;
check(tBad.ok === false && !!tBad.error, `teste do destino acusa credencial errada (${tBad.error})`);
const stored = (await one(`SELECT "destinationSecret" s FROM backup_settings`))[0].s;
check(stored.startsWith('enc1:') && !stored.includes('errado'), 'secret fica cifrada no banco');

await put({ destinationSecret: S3.secretKey });
check((await http('POST', '/api/backups/settings/test', {}, admin)).data.ok === true, 'teste do destino passa (grava, lê e apaga um arquivo)');
check((await objs()).objects.length === 0, 'teste não deixa lixo no bucket');

// backup com as opções do painel (logs ligados), cifrado com a chave gerada, e envio em partes
const r2 = await http('POST', '/api/backups', {}, admin);
check(backup(['once'], { BACKUP_AGE_RECIPIENT: '' }).status === 0, 'serviço faz o backup usando a configuração do painel');
const up1 = await until(async () => { const x = (await http('GET', '/api/backups', undefined, admin)).data.runs.find((r) => r.id === r2.data.id); return x?.upload?.status === 'done' ? x : null; });
check(!!up1, 'backup enviado para a nuvem');
const lab2 = up1?.label;
check(['database', 'keys', 'logs', 'media'].join() === up1.components.map((c) => c.name).sort().join(), 'painel manda incluir logs: banco, chaves, logs e anexos');
const o1 = (await objs());
const mine = o1.objects.filter((o) => o.key.startsWith(`/bkp/omni/${lab2}/`));
const localFiles = readdirSync(BACKUP_DIR).filter((f) => f.includes(lab2));
const fileOf = (n) => localFiles.find((f) => f.startsWith(`${n}_`));
const expectedFiles = [...up1.components.map((c) => fileOf(c.name)), `manifest_${lab2}.json`, `checksums_${lab2}.sha256`];
check(mine.length === expectedFiles.length, `todos os arquivos estão no bucket em omni/${lab2}/ (${mine.length})`);
check(mine.filter((o) => o.key.endsWith('.age')).every((o) => o.head.startsWith('age-')), 'na nuvem só chega conteúdo cifrado');
check(o1.multipart > 0, `arquivos grandes foram em partes (${o1.multipart} envio(s) multipart)`);
check(mine.every((o) => o.size === readFileSync(join(BACKUP_DIR, o.key.split('/').pop())).length), 'tamanhos na nuvem iguais aos locais');
check(/omni\/.*\//.test(up1.upload.remote ?? '') && up1.upload.attempts === 1, `painel mostra onde está (${up1.upload.remote})`);
check(backup(['verify', lab2]).status === 0, 'integridade do backup enviado confere');
const idKeys = spawnSync('sh', ['-c', `age -d -i "$1" "$2" | tar -tzf -`, 'sh', idFile, join(BACKUP_DIR, fileOf('keys'))], { encoding: 'utf8' });
check(idKeys.stdout.includes('omnidesk.env'), 'a chave privada gerada pelo painel abre o backup');
const logs = spawnSync('sh', ['-c', `age -d -i "$1" "$2" | tar -tzf -`, 'sh', idFile, join(BACKUP_DIR, fileOf('logs'))], { encoding: 'utf8', maxBuffer: 64 << 20 }).stdout;
check(/api-\d{4}-\d{2}-\d{2}\.log$/m.test(logs) && /auditoria\.csv/.test(logs), 'logs da API e auditoria entram quando ligados');
check(!/\.(sh|ts|tsx)$/m.test(logs) && up1.components.every((c) => c.name !== 'app'), 'a aplicação não entra no backup');

// falha no envio: tenta de novo, depois marca como falho; corrigir e reenviar funciona
await put({ destinationSecret: 'errado' });
await new Promise((r) => setTimeout(r, 1500)); // rótulos são por segundo: garante rótulo diferente
const r3 = await http('POST', '/api/backups', {}, admin);
backup(['once']);
const bad = await until(async () => { const x = (await http('GET', '/api/backups', undefined, admin)).data.runs.find((r) => r.id === r3.data.id); return x?.upload?.status === 'failed' ? x : null; });
check(!!bad && bad.upload.attempts >= 2 && !!bad.upload.error, `envio com erro tenta de novo e depois marca falha (${bad?.upload?.attempts} tentativas)`);
check(bad?.status === 'ok', 'o backup local continua válido mesmo com a nuvem falhando');
await put({ destinationSecret: S3.secretKey });
check((await http('POST', `/api/backups/${r3.data.id}/upload`, {}, admin)).status === 202, 'painel pede para reenviar');
const fixed = await until(async () => { const x = (await http('GET', '/api/backups', undefined, admin)).data.runs.find((r) => r.id === r3.data.id); return x?.upload?.status === 'done' ? x : null; });
check(!!fixed, 'reenvio funciona depois de corrigir a credencial');
check((await http('POST', `/api/backups/${r3.data.id}/upload`, {}, agent)).status === 403, 'atendente não reenvia');

// prazo na nuvem: apaga os arquivos antigos do bucket
await one(`UPDATE backup_runs SET "uploadedAt" = now() - interval '40 days' WHERE id = $1`, [r2.data.id]);
const gone = await until(async () => (await objs()).objects.every((o) => !o.key.includes(`/${lab2}/`)));
const expired = (await http('GET', '/api/backups', undefined, admin)).data.runs.find((r) => r.id === r2.data.id);
check(!!gone && expired.upload.status === 'expired', 'backups além do prazo são apagados da nuvem');
check((await objs()).objects.some((o) => o.key.includes(`/${fixed?.label}/`)), 'os mais novos continuam na nuvem');

// sem criptografia nada vai para a nuvem
await one(`UPDATE backup_settings SET "ageRecipient" = NULL`);
await new Promise((r) => setTimeout(r, 1500));
const r4 = await http('POST', '/api/backups', {}, admin);
backup(['once'], { BACKUP_AGE_RECIPIENT: '' });
await new Promise((r) => setTimeout(r, 2500));
const plain4 = (await http('GET', '/api/backups', undefined, admin)).data.runs.find((r) => r.id === r4.data.id);
check(plain4?.status === 'ok' && plain4.encrypted === false && !plain4.upload, 'backup sem criptografia não é enviado à nuvem');
check((await put({ ageRecipient: '' })).status === 400, 'não dá para tirar a criptografia com a nuvem ligada');
await mock.server.close();

await db.end();
if (fails) { console.error(`\n${fails} verificação(ões) falharam`); process.exit(1); }
console.log('\nTodos os testes de backup passaram');
