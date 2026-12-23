// Backup completo e restauração (rode depois de fase2/fase3/cripto, que geram conversas, anexos e chaves).
// Precisa de DATABASE_URL, MEDIA_DIR, LOG_DIR e BACKUP_DIR iguais aos da API, e do age instalado (tests/ci.sh exporta).
import { spawn, spawnSync } from 'node:child_process';
import { createHash, randomBytes } from 'node:crypto';
import { cpSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, utimesSync, writeFileSync } from 'node:fs';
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
check(dataFiles.length === 4 && dataFiles.every((f) => f.endsWith('.age')), `todos os arquivos de dados cifrados (${dataFiles.length})`);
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
  const r = spawnSync('sh', ['-c', `age -d -i "$1" "$2" | tar -t${f.includes('.gz') ? 'z' : ''}f -`, 'sh', join(work, 'backup.key'), join(BACKUP_DIR, f)], { encoding: 'utf8', maxBuffer: 64 << 20 });
  return r.stdout.split('\n').filter(Boolean);
};
const mediaFiles = readdirSync(MEDIA_DIR, { recursive: true, withFileTypes: true }).filter((f) => f.isFile()).length;
check(list_('media').length === mediaFiles && mediaFiles > 0, `anexos no backup (${mediaFiles} arquivos na pasta)`);
check(/media: \d+ anexos em 1 parte/.test(t1.stdout), 'e o teste de restauração confere cada um');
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
  const names = f ? run('sh', ['-c', 'age -d -i "$1" "$2" | tar -tf -', 'sh', join(work, 'backup.key'), join(out, f)]).stdout : '';
  check(r.status === 0 && names.includes('pronta.wav') && names.includes('gravando.wav'), `backup termina com gravação sendo escrita durante a cópia (${r.status}${r.stdout.includes('FALHOU') ? `: ${r.stdout.trim().split('\n').pop()}` : ''})`);
  // Erro de verdade do tar (código 2, ex.: disco com defeito) continua sendo falha.
  const bin = join(work, 'bin'); mkdirSync(bin);
  writeFileSync(join(bin, 'tar'), '#!/bin/sh\n[ "$1" = --version ] && { echo "tar (GNU tar)"; exit 0; }\nexit 2\n', { mode: 0o755 });
  check(/FALHOU \(anexos\)/.test(backup(['now'], { ...live, PATH: `${bin}:${process.env.PATH}` }).stdout), 'erro de leitura nos anexos ainda derruba o backup');
}

// ---- Anexos: cada backup copia só os novos, e cada um continua restaurando sozinho
{
  const dir = join(work, 'inc'), med = join(dir, 'anexos'), out = join(dir, 'saida'), volta = join(dir, 'volta'), bin = join(dir, 'bin');
  for (const d of [med, out, volta, bin]) mkdirSync(d, { recursive: true });
  const env = { BACKUP_OUT: out, BACKUP_MEDIA_DIR: med }, K = join(work, 'backup.key');
  const grava = (nome, bytes = 3000) => { mkdirSync(join(med, nome, '..'), { recursive: true }); writeFileSync(join(med, nome), randomBytes(bytes)); };
  const foto = (raiz) => Object.fromEntries(readdirSync(raiz, { recursive: true, withFileTypes: true }).filter((f) => f.isFile()).map((f) => join(f.parentPath, f.name)).sort().map((f) => [f.slice(raiz.length + 1), createHash('sha256').update(readFileSync(f)).digest('hex')]));
  const igual = (a, b) => JSON.stringify(a) === JSON.stringify(b);
  const partes = () => readdirSync(out).filter((f) => /^media_.*-\d+\.tar/.test(f)).sort();
  const dentro = (f, chave = K) => run('sh', ['-c', f.endsWith('.age') ? 'age -d -i "$1" "$2" | tar -tf -' : 'tar -tf "$2"', 'sh', chave, join(out, f)]).stdout.split('\n').filter(Boolean).sort();
  const faz = (over = {}) => {
    const antes = new Set(readdirSync(out)), r = backup(['now'], { ...env, ...over });
    const m = readdirSync(out).find((f) => f.startsWith('manifest_') && !antes.has(f));
    return { ok: r.status === 0, saida: r.stdout + r.stderr, ...(m ? JSON.parse(readFileSync(join(out, m), 'utf8')) : {}), foto: foto(med) };
  };
  const restaura = (label, chave = K) => run('sh', ['deploy/restore.sh', '--anexos', label], { BACKUP_DIR: out, AGE_KEY: chave, RESTORE_LOCAL: '1', RESTORE_MEDIA_DIR: volta }, 'RESTAURAR\n');
  const volta_ = (b, chave) => { const r = restaura(b.label, chave); return r.status === 0 && igual(foto(volta), b.foto); };
  const novas = (b) => b.mediaParts.filter((p) => p.new).map((p) => p.file);

  for (const n of ['t1/2026/11/a', 't1/2026/11/b', 't1/2026/12/c', 't2/2026/12/d', 'solto']) grava(n);
  writeFileSync(join(med, 't1/2026/12/meio.tmp'), 'anexo ainda sendo gravado');
  const b1 = faz();
  check(b1.ok && b1.mediaParts.length === 1 && dentro(novas(b1)[0]).join() === 'solto,t1/2026/11/a,t1/2026/11/b,t1/2026/12/c,t2/2026/12/d', `primeiro backup: todos os anexos, e nenhum pela metade${b1.ok ? '' : `: ${b1.saida}`}`);
  delete b1.foto['t1/2026/12/meio.tmp']; rmSync(join(med, 't1/2026/12/meio.tmp'));
  const b2 = faz();
  check(b2.ok && novas(b2).length === 0 && b2.mediaParts[0].file === b1.mediaParts[0].file && partes().length === 1, 'sem anexo novo: nada é copiado de novo');
  rmSync(join(med, 't1/2026/11/b')); grava('t1/2026/12/e'); grava('t3/2027/01/f');
  const b3 = faz();
  check(b3.ok && b3.mediaParts.length === 2 && dentro(novas(b3)[0]).join() === 't1/2026/12/e,t3/2027/01/f', 'com dois anexos novos: só os dois são copiados');
  check(volta_(b3) && !('t1/2026/11/b' in foto(volta)), 'restaurado com as duas partes: anexos idênticos, e o que foi apagado do sistema não volta');
  check(volta_(b1) && 't1/2026/11/b' in foto(volta), 'o backup de antes ainda restaura como era naquele dia');
  const teste = run('sh', ['deploy/restore.sh', '--teste', b3.label], { BACKUP_DIR: out, AGE_KEY: K, RESTORE_LOCAL: '1' });
  check(teste.status === 0 && /media: 6 anexos em 2 parte/.test(teste.stdout), `teste de restauração abre as duas partes${teste.status ? `: ${teste.stdout}${teste.stderr}` : ''}`);
  check(backup(['verify', b3.label], env).status === 0, 'conferência de integridade inclui as partes');

  // Arquivo que mudou de tamanho (não deveria acontecer): vale a versão nova.
  grava('solto', 5000);
  const b4 = faz();
  check(b4.ok && dentro(novas(b4)[0]).join() === 'solto' && volta_(b4), 'anexo alterado é copiado de novo e a versão nova é a que volta');

  // Parte sumida ou adulterada
  const p1 = b1.mediaParts[0].file, guardada = readFileSync(join(out, p1)); rmSync(join(out, p1));
  const falta = restaura(b3.label);
  check(falta.status !== 0 && falta.stdout.includes(p1) && /anexos\//.test(falta.stdout) && igual(foto(volta), b4.foto), 'restaurar com parte faltando: para antes de apagar qualquer coisa e diz qual falta');
  const b5 = faz();
  check(b5.ok && dentro(novas(b5)[0]).join() === 't1/2026/11/a,t1/2026/12/c,t2/2026/12/d' && volta_(b5), 'parte que sumiu do servidor: o backup seguinte copia de novo o que estava nela');
  writeFileSync(join(out, p1), guardada);
  const p3 = novas(b3)[0], boa = readFileSync(join(out, p3)), ruim = Buffer.from(boa); ruim[ruim.length - 20] ^= 0xff; writeFileSync(join(out, p3), ruim);
  check(restaura(b3.label).status !== 0 && igual(foto(volta), b5.foto) && backup(['verify', b3.label], env).status !== 0, 'parte adulterada: a restauração recusa e não mexe em nada');
  writeFileSync(join(out, p3), boa);

  // Falha no meio não pode fazer o próximo achar que já copiou.
  grava('t4/2027/02/g');
  const real = run('sh', ['-c', 'command -v tar']).stdout.trim();
  const falso = (corpo) => writeFileSync(join(bin, 'tar'), `#!/bin/sh\n[ "$1" = --version ] && exec ${real} --version\n${corpo}\n`, { mode: 0o755 });
  falso('exit 2');
  const antes = partes(), PATH = `${bin}:${process.env.PATH}`, b6 = faz({ PATH });
  check(!b6.ok && igual(partes(), antes), 'cópia que falha não deixa parte para trás');
  writeFileSync(join(bin, 'tar'), `#!/bin/sh\nexec ${real} "$@"\n`, { mode: 0o755 });
  writeFileSync(join(bin, 'find'), '#!/bin/sh\ncase "$*" in *stat*2027*|*2027*stat*) exit 1;; esac\nexec /usr/bin/find "$@"\n', { mode: 0o755 });
  const b7 = faz({ PATH });
  check(!b7.ok, 'pasta que não dá para ler: o backup falha, em vez de tratar os anexos como apagados');
  rmSync(join(bin, 'find'));
  // Anexo apagado do sistema bem na hora da cópia.
  grava('t4/2027/02/h');
  falso(`rm -f -- "${join(med, 't4/2027/02/h')}"\nexec ${real} "$@"`);
  const b8 = faz({ PATH });
  check(b8.ok && dentro(novas(b8)[0]).join() === 't4/2027/02/g' && volta_({ ...b8, foto: foto(med) }), `anexo apagado durante a cópia não derruba o backup${b8.ok ? '' : `: ${b8.saida}`}`);

  // O mesmo no instante exato em que o tar vai abrir o arquivo: ele só avisa e segue, sem o anexo.
  const pula = (nome, apaga) => falso(`case "$*" in *--index-file*) ;; *) exec ${real} "$@";; esac
for a; do ultimo=$a; done; grep -v "${nome}" "$ultimo" > "$ultimo.x"; ${apaga ? `rm -f -- "${join(med, nome)}"` : ':'}
n=$#; i=0; for a; do i=$((i + 1)); [ $i -gt 1 ] || set --; [ $i -lt $n ] || a=$ultimo.x; set -- "$@" "$a"; done
${real} "$@"; exit 1`);
  grava('t4/2027/02/j'); grava('t4/2027/02/k'); pula('t4/2027/02/j', true);
  const b8b = faz({ PATH });
  check(b8b.ok && dentro(novas(b8b)[0]).join() === 't4/2027/02/k' && volta_({ ...b8b, foto: foto(med) }), `anexo que some quando o tar vai abrir não fica na lista${b8b.ok ? '' : `: ${b8b.saida}`}`);
  grava('t4/2027/02/l'); grava('t4/2027/02/m'); pula('t4/2027/02/l', false);
  const b8c = faz({ PATH });
  check(!b8c.ok && /não entraram/.test(b8c.saida), 'anexo que existe e não entrou na cópia: o backup falha');
  check(faz().ok, 'e o seguinte copia normalmente');

  // Defeito no disco: o tamanho é o mesmo, só o conteúdo estragou
  {
    const alvo = novas(b8b)[0], cheia = readFileSync(join(out, alvo)), estragada = Buffer.from(cheia); estragada[600] ^= 0xff; writeFileSync(join(out, alvo), estragada);
    const cedo = faz();
    check(cedo.ok && cedo.mediaParts.some((p) => p.file === alvo), '(parte copiada há pouco não é relida)');
    const b = faz({ BACKUP_MEDIA_CHECK_DAYS: '0' });
    const aviso = (await one(`SELECT error FROM backup_runs WHERE label = $1`, [b.label]))[0].error;
    check(b.ok && !b.mediaParts.some((p) => p.file === alvo) && volta_(b) && aviso.includes(alvo) && /defeito/.test(aviso), 'parte estragada no disco: descoberta na releitura, os anexos vão de novo e o painel avisa');
    writeFileSync(join(out, alvo), cheia);
  }

  // Dois ao mesmo tempo (painel e atualização, por exemplo)
  grava('t5/2027/03/i');
  const dois = await Promise.all([0, 1].map(() => new Promise((r) => { const p = spawn('sh', ['deploy/backup.sh', 'now'], { cwd: ROOT, env: { ...process.env, ...PG, ...BK, ...env } }); p.on('exit', r); })));
  const donos = partes().filter((p) => dentro(p).includes('t5/2027/03/i'));
  check(dois.every((c) => c === 0) && donos.length === 1, 'dois backups ao mesmo tempo: um espera o outro, e o anexo é copiado uma vez só');

  // Arquivos grandes: a cópia é dividida em partes
  for (const n of ['x', 'y', 'z']) grava(`t6/2027/04/${n}`, 700_000);
  const b9 = faz({ BACKUP_MEDIA_PART_MB: '1' });
  check(b9.ok && novas(b9).length === 3 && volta_(b9), 'muita coisa nova: dividida em partes do tamanho configurado');

  // LGPD: passado o prazo, a parte com anexo apagado é refeita sem ele
  const alvo = novas(b9)[0]; const some = dentro(alvo)[0]; rmSync(join(med, some)); grava('t6/2027/04/w'); // apagado agora
  const b10 = faz(), usa = b10.mediaParts.map((p) => p.file);
  check(b10.ok && !usa.includes(alvo), 'parte em que não sobrou nenhum anexo vivo sai do backup');
  rmSync(join(med, 't1/2026/11/a')); faz();
  const b11 = faz({ BACKUP_MEDIA_REWRITE_DAYS: '0' });
  check(b11.ok && b11.mediaParts.every((p) => !dentro(p.file).includes('t1/2026/11/a')) && b11.mediaParts.some((p) => dentro(p.file).includes('t1/2026/12/c')) && volta_(b11), 'passado o prazo, a parte com anexo apagado é refeita sem ele');
  const b12 = faz({ BACKUP_MEDIA_REWRITE_DAYS: '0' });
  check(b12.ok && novas(b12).length === 0, 'e só uma vez');

  // Chave nova: os próximos têm de abrir só com ela
  const outra = join(work, 'outra.key'), pub2 = /age1[0-9a-z]+/.exec((({ stdout, stderr }) => stderr + stdout)(run('age-keygen', ['-o', outra])))[0];
  const b13 = faz({ BACKUP_AGE_RECIPIENT: pub2 });
  check(b13.ok && b13.mediaParts.every((p) => p.new) && volta_(b13, outra), 'troca da chave de criptografia: tudo é copiado de novo com a chave nova');
  check(volta_(b12), 'e os backups anteriores seguem abrindo com a antiga');

  // Prazo de guarda: a data da parte não importa, importa se alguém ainda usa
  const velho = new Date(Date.now() - 40 * 86_400_000), m13 = `manifest_${b13.label}.json`;
  for (const f of readdirSync(out)) utimesSync(join(out, f), velho, velho);
  grava('t7/2027/05/k');
  const b14 = faz({ BACKUP_AGE_RECIPIENT: pub2 });
  check(b14.ok && !existsSync(join(out, m13)) && igual(partes(), b14.mediaParts.map((p) => p.file).sort()) && b14.mediaParts.length === 2 && volta_(b14, outra), 'backups vencidos saem, com as partes que só eles usavam; as que ainda servem ficam, mesmo antigas');
  // Controle perdido: copia tudo de novo, sem perder nada
  rmSync(join(out, '.anexos'));
  const b15 = faz({ BACKUP_AGE_RECIPIENT: pub2 });
  check(b15.ok && b15.mediaParts.every((p) => p.new) && volta_(b15, outra), 'sem o controle do que já foi copiado: copia tudo de novo');
  // Sem criptografia também
  const b16 = faz({ BACKUP_AGE_RECIPIENT: '' });
  check(b16.ok && b16.mediaParts.every((p) => p.new && p.file.endsWith('.tar')) && volta_(b16), 'sem criptografia: mesmas regras');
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
const sleepMs = (ms) => new Promise((r) => setTimeout(r, ms));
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
const fileOf = (n) => localFiles.find((f) => f.startsWith(`${n === 'media' ? 'medialist' : n}_`));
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

// anexos na nuvem: as partes ficam numa pasta só e não sobem de novo a cada backup
const naNuvem = async () => (await objs()).objects.filter((o) => o.key.startsWith('/bkp/omni/anexos/')).map((o) => o.key.split('/').pop()).sort();
const partesDe = (l) => JSON.parse(readFileSync(join(BACKUP_DIR, `manifest_${l}.json`), 'utf8')).mediaParts.map((p) => p.file).sort();
const nuvem1 = await naNuvem(); let envios = mock.puts.length;
check(nuvem1.length > 0 && JSON.stringify(nuvem1) === JSON.stringify(partesDe(lab2)), `partes dos anexos em omni/anexos/ (${nuvem1.length})`);
writeFileSync(join(MEDIA_DIR, 'anexo-novo'), randomBytes(5000));
const rn = await http('POST', '/api/backups', {}, admin); backup(['once']);
const seg = await until(async () => { const x = (await http('GET', '/api/backups', undefined, admin)).data.runs.find((r) => r.id === rn.data.id); return x?.upload?.status === 'done' ? x : null; });
const enviados = mock.puts.slice(envios).filter((k) => k.includes('/anexos/'));
check(!!seg && enviados.length === 1 && enviados[0].includes(seg.label), `o segundo backup envia só a parte nova (${enviados.length} de ${partesDe(seg?.label).length})`);
check(seg?.media?.newBytes > 5000 && seg.media.allBytes > seg.media.newBytes && seg.totalBytes < up1.totalBytes + 10_000_000, 'painel separa o que é novo do total de anexos');
// baixado da nuvem numa pasta vazia, como num servidor novo
const baixado = mkdtempSync(join(tmpdir(), 'omni-nuvem-')), destino = mkdtempSync(join(tmpdir(), 'omni-destino-'));
for (const [k, v] of mock.objects) if (k.includes(`/${seg.label}/`) || k.includes('/anexos/')) writeFileSync(join(baixado, k.split('/').pop()), v);
const daNuvem = run('sh', ['deploy/restore.sh', '--anexos', seg.label], { BACKUP_DIR: baixado, AGE_KEY: idFile, RESTORE_LOCAL: '1', RESTORE_MEDIA_DIR: destino }, 'RESTAURAR\n');
const arvore = (d) => readdirSync(d, { recursive: true, withFileTypes: true }).filter((f) => f.isFile()).map((f) => join(f.parentPath, f.name).slice(d.length)).sort();
check(daNuvem.status === 0 && JSON.stringify(arvore(destino)) === JSON.stringify(arvore(MEDIA_DIR)) && arvore(destino).every((f) => readFileSync(join(destino, f)).equals(readFileSync(join(MEDIA_DIR, f)))), `restaurado só com o que está na nuvem: todos os ${arvore(destino).length} anexos idênticos${daNuvem.status ? `: ${daNuvem.stdout}${daNuvem.stderr}` : ''}`);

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
const ficaram = await naNuvem();
check(partesDe(fixed.label).every((p) => ficaram.includes(p)), 'e as partes de anexos que eles usam também, mesmo as que vieram do backup vencido');
await one(`UPDATE backup_runs SET "uploadedAt" = now() - interval '40 days' WHERE "uploadStatus" = 'done'`);
await new Promise((r) => setTimeout(r, 3000));
const restou = (await http('GET', '/api/backups', undefined, admin)).data.runs.filter((r) => r.upload?.status === 'done');
check(restou.length === 1 && (await objs()).objects.some((o) => o.key.includes(`/${restou[0].label}/`)), 'se os backups pararem, a última cópia da nuvem não é apagada pelo prazo');

// ---- Cópia contínua do banco: cada trecho do diário vai para a nuvem assim que fica pronto. (O serviço que os gera é
// testado com o Postgres de verdade em continuo.test.sh; aqui a pasta é preenchida à mão.)
{
  const SYS = '7000000000000000001', OLD = '6999999999999999999', dir = join(BACKUP_DIR, 'continuo'), here = join(dir, SYS), N = `/bkp/omni/continuo/${SYS}/`;
  mkdirSync(here, { recursive: true });
  const seg = (n) => `0000000100000000${n.toString(16).toUpperCase().padStart(8, '0')}`;
  const trecho = (n) => writeFileSync(join(here, `${seg(n)}.gz.age`), randomBytes(9000));
  const estado = (over = {}) => writeFileSync(join(dir, 'estado.json'), JSON.stringify({ on: true, system: SYS, checkedAt: new Date().toISOString(), from: '2026-01-02T03:00:00Z', until: new Date().toISOString(), base: null, makingBase: false, encrypted: true, days: 7, error: '', ...over }));
  const base = (label, n) => { writeFileSync(join(here, `base_${label}.tar.gz.age`), randomBytes(50_000)); writeFileSync(join(here, `base_${label}.json`), JSON.stringify({ label, file: `base_${label}.tar.gz.age`, startWal: seg(n) })); };
  const nuvem = () => [...mock.objects.keys()].filter((k) => k.startsWith('/bkp/omni/continuo/') && !k.includes('/anexos/')).sort(); // o diário e as cópias-base
  const situacao = async () => (await http('GET', '/api/backups', undefined, admin)).data.continuous;
  check((await situacao()) === null, 'instalação sem o serviço da cópia contínua: painel não mostra nada');

  trecho(1); trecho(2); base('2026-01-02_030000', 1);
  writeFileSync(join(here, `${seg(3)}.gz`), 'em claro'); writeFileSync(join(here, `${seg(4)}.gz.age.tmp`), 'pela metade'); writeFileSync(join(here, 'base_2026-01-03_030000.tar.gz.age'), 'ainda sem o diário dela');
  estado();
  check(!!(await until(() => nuvem().length === 4)), `cópia-base e trechos na nuvem, e só o que está pronto e cifrado (${nuvem().length})`);
  check(nuvem().every((k) => mock.objects.get(k).equals(readFileSync(join(here, k.split('/').pop())))), 'conteúdo idêntico ao do servidor');
  const ordem = mock.puts.filter((k) => k.includes('/continuo/')).map((k) => k.slice(N.length));
  check(ordem.indexOf('base_2026-01-02_030000.json') > ordem.indexOf('base_2026-01-02_030000.tar.gz.age'), 'o .json da cópia-base vai depois dela: se está lá, está completa');
  const v = await until(async () => { const x = await situacao(); return x?.cloud?.until ? x : null; });
  check(v?.on && !v.stopped && v.from === '2026-01-02T03:00:00Z' && Date.now() - Date.parse(v.cloud.until) < 60_000, 'painel mostra desde quando dá para voltar e até onde a nuvem está');
  check((await http('GET', '/api/backups', undefined, colega)).status === 403, 'outro administrador não vê');
  let t = Date.now(); trecho(5); estado();
  check(!!(await until(() => mock.objects.has(`${N}${seg(5)}.gz.age`))) && Date.now() - t < 5000, `trecho novo na nuvem em ${((Date.now() - t) / 1000).toFixed(1)} s`);
  const vezes = mock.puts.filter((k) => k.endsWith(`${seg(1)}.gz.age`)).length;
  check(vezes === 1, 'o que já está lá não vai de novo');

  // Nuvem fora do ar: avisa e recupera sozinha
  await put({ destinationSecret: 'errado' }); trecho(6); estado();
  check(!!(await until(async () => (await situacao())?.cloud?.error)), 'nuvem recusando: painel mostra o erro');
  await put({ destinationSecret: S3.secretKey });
  check(!!(await until(async () => mock.objects.has(`${N}${seg(6)}.gz.age`) && !(await situacao()).cloud.error)), 'volta a enviar sozinha, com o que ficou para trás');

  // Prazo: fica a cópia-base mais nova de antes do prazo e tudo dali para frente
  rmSync(join(here, 'base_2026-01-03_030000.tar.gz.age'));
  base('2026-01-09_030000', 5); base('2026-01-16_030000', 7); trecho(7); estado();
  await until(() => mock.objects.has(`${N}base_2026-01-16_030000.json`) && mock.objects.has(`${N}base_2026-01-09_030000.json`));
  const dia = 86_400_000, idade = (k, d) => mock.modified.set(k, Date.now() - d * dia);
  for (const n of [1, 2]) idade(`${N}${seg(n)}.gz.age`, 15);
  for (const x of ['tar.gz.age', 'json']) { idade(`${N}base_2026-01-02_030000.${x}`, 15); idade(`${N}base_2026-01-09_030000.${x}`, 8); }
  for (const [d, idd] of [[OLD, 9], ['6888888888888888888', 2]]) { const k = `/bkp/omni/continuo/${d}/${seg(1)}.gz.age`; mock.objects.set(k, Buffer.from('x')); idade(k, idd); }
  // Venceram também no servidor
  for (const f of [`${seg(1)}.gz.age`, `${seg(2)}.gz.age`, 'base_2026-01-02_030000.json', 'base_2026-01-02_030000.tar.gz.age']) rmSync(join(here, f));
  const limpa = await until(() => !nuvem().some((k) => k.includes('2026-01-02') || k.includes(OLD) || k.endsWith(`${seg(1)}.gz.age`) && k.startsWith(N)));
  check(!!limpa && !nuvem().some((k) => k === `${N}${seg(2)}.gz.age`), 'o que passou do prazo sai da nuvem, inclusive o banco de um servidor antigo');
  const sobra = nuvem().map((k) => k.slice('/bkp/omni/continuo/'.length));
  check([5, 6, 7].every((n) => sobra.includes(`${SYS}/${seg(n)}.gz.age`)) && sobra.includes(`${SYS}/base_2026-01-09_030000.json`) && sobra.includes(`6888888888888888888/${seg(1)}.gz.age`), 'fica o necessário para voltar a qualquer instante do prazo, e o banco anterior ainda recente');

  // Anexos que chegam entre um backup e outro
  const A = '/bkp/omni/continuo/anexos/', doDia = () => [...mock.objects.keys()].filter((k) => k.startsWith(A));
  const conv = (await db.query('SELECT id, "tenantId" FROM conversations LIMIT 1')).rows[0];
  const anexo = async (nome, { quando = 'now()', conteudo = Buffer.concat([Buffer.from('OMNIENC1'), randomBytes(7000)]) } = {}) => {
    const key = `${conv.tenantId}/2026/12/${nome}`;
    if (conteudo) { mkdirSync(join(MEDIA_DIR, conv.tenantId, '2026/12'), { recursive: true }); writeFileSync(join(MEDIA_DIR, key), conteudo); }
    await db.query(`INSERT INTO media ("tenantId", "conversationId", "fileName", "mimeType", size, "storageKey", sha256) VALUES ($1, $2, 'x.pdf', 'application/pdf', 1, $3, 'x')`, [conv.tenantId, conv.id, key]);
    if (quando !== 'now()') await db.query(`UPDATE media SET "createdAt" = ${quando} WHERE "storageKey" = $1`, [key]);
    return key;
  };
  t = Date.now(); const novo = await anexo('novo');
  check(!!(await until(() => mock.objects.has(A + novo))) && mock.objects.get(A + novo).equals(readFileSync(join(MEDIA_DIR, novo))), `anexo novo na nuvem em ${((Date.now() - t) / 1000).toFixed(1)} s, como está no disco`);
  const claro = await anexo('sem-cifra', { conteudo: Buffer.from('%PDF antigo em claro') }), some = await anexo('sumiu', { conteudo: null }), fora = await anexo('../../../fora', { conteudo: null });
  const outro = await anexo('outro'); await until(() => mock.objects.has(A + outro));
  check(![claro, some, fora].some((k) => mock.objects.has(A + k)), 'anexo antigo sem cifra não sai do servidor, e arquivo que sumiu não atrapalha os outros');
  const m = await until(async () => { const x = (await situacao()).cloud.media; return x && !x.error && !x.pending ? x : null; });
  check(m?.complete === true, 'painel sabe que os anexos do dia também estão lá, e os antigos num backup');
  await db.query('DELETE FROM media WHERE "storageKey" = $1', [outro]);
  check(!!(await until(() => !mock.objects.has(A + outro))) && mock.objects.has(A + novo), 'anexo apagado do sistema (LGPD) sai também da nuvem');
  await db.query(`UPDATE backup_runs SET "startedAt" = now() + interval '1 hour' WHERE id = (SELECT id FROM backup_runs WHERE status = 'ok' AND "uploadStatus" = 'done' AND "mediaParts" IS NOT NULL ORDER BY "startedAt" DESC LIMIT 1)`);
  check(!!(await until(() => doDia().length === 0)), 'depois que um backup os leva para a nuvem, a cópia avulsa sai');
  await db.query(`UPDATE backup_runs SET "startedAt" = now() - interval '1 hour' WHERE "startedAt" > now()`);
  check(!!(await until(() => mock.objects.has(A + novo))), 'e volta a mandar o que nenhum backup tem');
  await put({ includeMedia: false });
  check(!!(await until(() => doDia().length === 0)) && !(await situacao()).cloud.media, 'anexos desligados no painel: nada de anexo na nuvem');
  await put({ includeMedia: true });
  await db.query(`DELETE FROM media WHERE "storageKey" LIKE '%/2026/12/%' AND sha256 = 'x'`);

  // Chave de acesso que não pode listar: envia mesmo assim e avisa
  mock.flags.denyList = true; await sleepMs(1500); trecho(8); estado();
  check(!!(await until(async () => mock.objects.has(`${N}${seg(8)}.gz.age`) && /não pode listar/.test((await situacao()).cloud.error ?? ''))), 'chave sem permissão de listar: envia e avisa que não apaga os antigos');
  check(mock.puts.filter((k) => k === `${N}${seg(5)}.gz.age`).length === 1, 'e mesmo sem listar não reenvia o que já está lá');
  mock.flags.denyList = false;

  estado({ checkedAt: new Date(Date.now() - 600_000).toISOString() });
  check((await situacao()).stopped === true, 'serviço parado: o painel percebe');
  estado({ on: false }); check((await situacao()).on === false, 'desligada: o painel mostra');
  rmSync(dir, { recursive: true });
}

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
