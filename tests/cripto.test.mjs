// Confere que o conteúdo fica cifrado no banco e no disco (rode depois de fase2/fase3, que geram mensagens e anexos).
// Precisa de DATABASE_URL e MEDIA_DIR iguais aos da API (tests/ci.sh já exporta).
import { createRequire } from 'node:module';
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
const require = createRequire(new URL('../apps/api/package.json', import.meta.url));
const { Client } = require('pg');
const API = process.env.API_URL ?? 'http://localhost:3001';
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

const db = new Client({ connectionString: process.env.DATABASE_URL });
await db.connect();
const one = async (sql, p) => (await db.query(sql, p)).rows;

const msgs = await one(`SELECT body FROM messages`);
check(msgs.length > 0 && msgs.every((m) => m.body.startsWith('enc1:')), `banco: ${msgs.length} mensagens, todas cifradas`);
check(!msgs.some((m) => /comprovante|Proposta/i.test(m.body)), 'banco: texto das mensagens não aparece em claro');
const conv = await one(`SELECT "lastMessagePreview" p, "aiInsights" a, "botState" b FROM conversations`);
check(conv.every((c) => c.p == null || c.p.startsWith('enc1:')), 'banco: prévia da última mensagem cifrada');
check(conv.every((c) => c.a == null || (typeof c.a === 'string' && c.a.startsWith('enc1:'))), 'banco: análises da IA cifradas');
check(conv.every((c) => c.b == null || (typeof c.b === 'string' && c.b.startsWith('enc1:'))), 'banco: estado do robô cifrado');
const media = await one(`SELECT "fileName", "storageKey" FROM media`);
check(media.length > 0 && media.every((m) => m.fileName.startsWith('enc1:')), `banco: nomes de ${media.length} anexos cifrados`);
let sealed = 0;
for (const m of media) {
  const buf = await readFile(join(process.env.MEDIA_DIR, m.storageKey));
  if (buf.subarray(0, 8).toString() === 'OMNIENC1' && !buf.includes(Buffer.from('%PDF'))) sealed++;
}
check(sealed === media.length, `disco: ${sealed}/${media.length} arquivos de anexo cifrados`);

// A API continua entregando tudo em claro para quem tem acesso
const login = await (await fetchRL(`${API}/api/auth/login`, { method: 'POST', headers: { 'Content-Type': 'application/json' },
  body: JSON.stringify({ email: 'admin@teste.invalid', password: process.env.SEED_PASSWORD }) })).json();
const H = { Authorization: `Bearer ${login.accessToken}` };
const list = await (await fetchRL(`${API}/api/conversations?view=all`, { headers: H })).json();
const items = list.items ?? list;
check(items.some((c) => c.lastMessagePreview && !c.lastMessagePreview.startsWith('enc1:')), 'API: prévias decifradas na lista de conversas');
const withMedia = (await one(`SELECT "conversationId" id FROM media LIMIT 1`))[0];
const msgList = await (await fetchRL(`${API}/api/conversations/${withMedia.id}/messages`, { headers: H })).json();
const arr = msgList.items ?? msgList;
const att = arr.find((m) => m.media);
check(arr.every((m) => !m.body?.startsWith('enc1:')) && att && !att.media.fileName.startsWith('enc1:'), 'API: mensagens e nomes de anexo decifrados');
const file = Buffer.from(await (await fetchRL(API + att.media.url)).arrayBuffer());
check(file.length > 0 && file.subarray(0, 8).toString() !== 'OMNIENC1', 'API: download do anexo vem decifrado');

// Dados antigos (gravados antes da criptografia) continuam legíveis
const anyConv = items[0].id;
const tenant = (await one(`SELECT "tenantId" t FROM conversations WHERE id = $1`, [anyConv]))[0].t;
await one(`INSERT INTO messages ("tenantId","conversationId",type,body,"senderType")
  SELECT "tenantId", id, 'text', 'mensagem antiga em claro', 'contact' FROM conversations WHERE id = $1`, [anyConv]).catch((e) => { console.log('insert legado:', e.message); });
const legacy = await (await fetchRL(`${API}/api/conversations/${anyConv}/messages`, { headers: H })).json();
check((legacy.items ?? legacy).some((m) => m.body === 'mensagem antiga em claro'), `API: mensagem antiga sem cifra ainda é lida (tenant ${tenant.slice(0, 8)}…)`);

await db.end();
if (fails) { console.log(`\n${fails} falha(s)`); process.exit(1); }
console.log('\nCriptografia em repouso: tudo certo.');
