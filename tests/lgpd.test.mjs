// LGPD: relatório do titular, anonimização e prazos de guarda.
// A API precisa rodar com: WHATSAPP_GRAPH_URL=http://localhost:4010 ALLOW_SIGNUP=true
import { createHmac } from 'node:crypto';
import { createRequire } from 'node:module';
import { startMock } from './mock-servers.mjs';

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

const mock = await startMock(4010);
const db = new Client({ connectionString: process.env.DATABASE_URL });
await db.connect();
const login = async (email) => (await http('POST', '/api/auth/login', { email, password: process.env.SEED_PASSWORD })).data.accessToken;
const T = await login('admin@teste.invalid');
const ANA = await login('ana@teste.invalid');
const comercial = (await http('GET', '/api/departments', null, T)).data.find((d) => d.name === 'Comercial');

const wa = (await http('POST', '/api/channels', {
  type: 'whatsapp', name: 'WhatsApp LGPD', settings: { phoneNumberId: '998', wabaId: '778', departmentMenu: false, defaultDepartmentId: comercial.id },
  secrets: { accessToken: 'token-teste', appSecret: 'app-secret-lgpd' },
}, T)).data;
const signed = (obj) => {
  const raw = JSON.stringify(obj);
  return { raw, headers: { 'Content-Type': 'application/json', 'X-Hub-Signature-256': 'sha256=' + createHmac('sha256', 'app-secret-lgpd').update(raw).digest('hex') } };
};
let wn = 0;
const hook = (from, name, message) => http('POST', `/api/webhooks/whatsapp/${wa.publicKey}`, undefined, null, signed({ entry: [{ changes: [{ value: {
  metadata: { phone_number_id: '998' }, contacts: [{ wa_id: from, profile: { name } }], messages: [{ id: `wamid.lgpd.${++wn}`, from, ...message }] } }] }] })).then(async (r) => { await sleep(400); return r; }); // confirma antes de processar
const text = (from, name, body) => hook(from, name, { type: 'text', text: { body } });
const voiceNote = (from, name, words) => hook(from, name, { type: 'audio', audio: { id: `audio-${words.replace(/ /g, '-')}`, mime_type: 'audio/ogg; codecs=opus' } });
const convOf = async (phone) => (await db.query(`SELECT c.* FROM conversations c JOIN contacts ct ON ct.id = c."contactId" WHERE ct."externalId" = $1 ORDER BY c."createdAt" DESC`, [phone])).rows[0];
const msgsOf = async (id) => (await http('GET', `/api/conversations/${id}/messages`, null, T)).data;
const fileStatus = async (url) => (await fetch(API + url)).status;
/** Atendimento completo: cliente escreve (e manda áudio), Ana atende, responde, anota e finaliza. */
async function attend(phone, name, words) {
  await text(phone, name, words);
  await voiceNote(phone, name, 'segue meu audio');
  const c = await until(() => convOf(phone));
  await until(async () => (await msgsOf(c.id)).some((m) => m.type === 'audio' && m.media));
  await http('POST', `/api/conversations/${c.id}/accept`, null, ANA);
  await http('POST', `/api/conversations/${c.id}/messages`, { body: `Olá ${name}, tudo certo!` }, ANA);
  await http('POST', `/api/conversations/${c.id}/messages`, { body: 'NOTA-INTERNA-SIGILOSA', internal: true }, ANA);
  await http('POST', `/api/conversations/${c.id}/close`, null, ANA);
  return c;
}

// ================= Configuração =================
const p0 = await http('GET', '/api/settings/privacy', null, T);
check(p0.status === 200 && p0.data.conversationDays === 0 && p0.data.recordingDays === 0 && p0.data.mediaDays === 0 && p0.data.anonymizeContacts === false, 'prazos de guarda: sem prazo por padrão');
check((await http('GET', '/api/settings/privacy', null, ANA)).status === 403, 'prazos: atendente não vê');
check((await http('PUT', '/api/settings/privacy', { conversationDays: -1, recordingDays: 0, mediaDays: 0, anonymizeContacts: false }, T)).status === 400, 'prazos: valor inválido recusado');

// ================= Titular com cadastro =================
const bruno = (await http('POST', '/api/customers', { name: 'Bruno Titular', document: '529.982.247-25', phone: '(11) 95555-0001' }, T)).data;
const c1 = await attend('5511955550001', 'Bruno Zap', 'Meu endereço é Rua das Flores 123');
const view1 = (await http('GET', `/api/conversations/${c1.id}`, null, T)).data;
check(view1.customer?.id === bruno.id, 'contato do WhatsApp reconhecido como o cliente cadastrado');
const audio1 = (await msgsOf(c1.id)).find((m) => m.type === 'audio');
check(await fileStatus(audio1.media.url) === 200, 'áudio do cliente acessível antes da anonimização');

// Envio de campanha para o mesmo telefone
const [camp] = (await db.query(`INSERT INTO campaigns ("tenantId", name, "channelId", template, audience, status) SELECT "tenantId", 'Promo LGPD', id, '{}', '{}', 'done' FROM channels WHERE id = $1 RETURNING id, "tenantId"`, [wa.id])).rows;
await db.query(`INSERT INTO campaign_sends ("tenantId", "campaignId", run, phone, "phoneKey", fields, status, "sentAt") VALUES ($1, $2, 1, '5511955550001', '551155550001', '{}', 'sent', now())`, [camp.tenantId, camp.id]);

// ================= Relatório (art. 18) =================
check((await http('GET', `/api/privacy/export?customerId=${bruno.id}`, null, ANA)).status === 403, 'relatório: atendente não pode gerar');
const ex = await http('GET', `/api/privacy/export?customerId=${bruno.id}`, null, T);
const exs = JSON.stringify(ex.data);
check(ex.status === 200 && ex.data.cliente.nome === 'Bruno Titular' && ex.data.cliente.documento === '52998224725', 'relatório: cadastro do cliente (nome e documento)');
check(ex.data.contatos?.length === 1 && ex.data.contatos[0].identificador === '5511955550001' && ex.data.contatos[0].nome === 'Bruno Zap', 'relatório: contatos dos canais');
const at = ex.data.atendimentos?.[0];
check(at && at.protocolo && at.mensagens.some((m) => m.de === 'cliente' && m.texto.includes('Rua das Flores')) && at.mensagens.some((m) => m.de === 'atendente'), 'relatório: mensagens do cliente e do atendente');
check(at && at.mensagens.some((m) => m.anexo?.tipo?.startsWith('audio/')), 'relatório: anexos listados');
check(!exs.includes('NOTA-INTERNA-SIGILOSA'), 'relatório: notas internas da equipe não entram');
check(ex.data.campanhas?.length === 1 && ex.data.campanhas[0].campanha === 'Promo LGPD', 'relatório: envios de campanha');
const exC = await http('GET', `/api/privacy/export?contactId=${view1.contact.id}`, null, T);
check(exC.status === 200 && exC.data.cliente?.nome === 'Bruno Titular', 'relatório pelo contato: junta com o cadastro do cliente');
check((await http('GET', '/api/privacy/export', null, T)).status === 400, 'relatório: sem titular recusado');
const aud = (await db.query(`SELECT meta FROM audit_logs WHERE action = 'privacy.export' ORDER BY "createdAt" DESC LIMIT 1`)).rows[0];
check(!!aud, 'relatório registrado na auditoria');

// Outra empresa não alcança o titular
const other = await http('POST', '/api/auth/signup', { companyName: 'Outra LGPD', name: 'Dona', email: `dona-lgpd-${Date.now()}@example.com`, password: 'Outra@123456789' });
const OT = other.data.accessToken;
check((await http('GET', `/api/privacy/export?customerId=${bruno.id}`, null, OT)).status === 404, 'isolamento: outra empresa não gera relatório');
check((await http('POST', '/api/privacy/anonymize', { customerId: bruno.id, confirm: 'ANONIMIZAR' }, OT)).status === 404, 'isolamento: outra empresa não anonimiza');

// ================= Anonimização =================
check((await http('POST', '/api/privacy/anonymize', { customerId: bruno.id }, T)).status === 400, 'anonimizar: exige confirmação');
check((await http('POST', '/api/privacy/anonymize', { customerId: bruno.id, confirm: 'ANONIMIZAR' }, ANA)).status === 403, 'anonimizar: atendente não pode');
// Um retorno pedido na fila do telefone, ainda esperando atendente.
const cbId = (await db.query(`INSERT INTO voice_callbacks (id, "tenantId", "channelId", "queueId", "contactId", "originCallId", number, "requestedAt")
  SELECT gen_random_uuid(), "tenantId", gen_random_uuid(), gen_random_uuid(), id, gen_random_uuid(), '5511955550001', now() FROM contacts WHERE id = $1 RETURNING id`, [view1.contact.id])).rows[0].id;
const an = await http('POST', '/api/privacy/anonymize', { customerId: bruno.id, confirm: 'ANONIMIZAR' }, T);
check(an.status === 200 && an.data.conversations === 1 && an.data.customer === true && an.data.files >= 1, 'anonimizar: conversa, arquivos e cadastro');
check((await http('GET', `/api/customers/${bruno.id}`, null, T)).status === 404, 'cadastro do cliente excluído');
const [ct] = (await db.query('SELECT * FROM contacts WHERE id = $1', [view1.contact.id])).rows;
check(ct.name === 'Titular anonimizado' && ct.phone === null && ct.email === null && ct.externalId.startsWith('anon-') && ct.customerId === null, 'contato anonimizado (nome, telefone e identificador)');
const [cb] = (await db.query('SELECT number, status FROM voice_callbacks WHERE id = $1', [cbId])).rows;
check(cb.number === 'anonimizado' && cb.status === 'cancelled', 'retorno pendente é cancelado e o número dele é apagado');
const after = await msgsOf(c1.id);
check(after.length === 1 && after[0].senderType === 'system' && after[0].body.includes('LGPD'), 'mensagens apagadas, fica só o aviso');
check(await fileStatus(audio1.media.url) === 404, 'arquivo de áudio apagado');
const [crow] = (await db.query('SELECT "purgedAt", "aiInsights", "csatComment", status, number FROM conversations WHERE id = $1', [c1.id])).rows;
check(crow.purgedAt && crow.aiInsights === null && crow.status === 'closed' && crow.number > 0, 'conversa fica só com os números (protocolo e datas)');
const [send] = (await db.query('SELECT phone, "phoneKey" FROM campaign_sends WHERE "campaignId" = $1', [camp.id])).rows;
check(send.phone === 'anonimizado' && send.phoneKey === '', 'campanha: telefone removido do envio');
const audA = (await db.query(`SELECT meta::text FROM audit_logs WHERE action = 'privacy.anonymize'`)).rows;
check(audA.length === 1 && !audA[0].meta.includes('Bruno') && !audA[0].meta.includes('5511955550001'), 'auditoria da anonimização sem dados pessoais');
const raw = (await db.query(`SELECT count(*)::int AS n FROM messages WHERE "conversationId" = $1`, [c1.id])).rows[0].n;
check(raw === 1, 'nenhuma mensagem antiga sobra no banco');
// O mesmo número volta a escrever: é tratado como pessoa nova, sem ligação com o histórico apagado
await text('5511955550001', 'Bruno Zap', 'Oi de novo');
const cNew = await until(() => convOf('5511955550001'));
check(cNew && cNew.id !== c1.id && cNew.contactId !== view1.contact.id, 'mesmo número depois: contato novo, histórico apagado não volta');

// ================= Prazo de guarda das conversas =================
const c2 = await attend('5511955550002', 'Carla Antiga', 'Pedido antigo');
const c3 = await attend('5511955550003', 'Davi Recente', 'Pedido recente');
await db.query(`UPDATE conversations SET "closedAt" = now() - interval '40 days' WHERE id = $1`, [c2.id]);
const p1 = await http('PUT', '/api/settings/privacy', { conversationDays: 30, recordingDays: 0, mediaDays: 0, anonymizeContacts: true }, T);
check(p1.status === 200 && p1.data.conversationDays === 30 && p1.data.pending.conversations === 1, 'prazo de 30 dias: mostra 1 conversa para apagar');
check((await http('POST', '/api/privacy/retention/run', null, ANA)).status === 403, 'aplicar prazo: atendente não pode');
const r1 = (await http('POST', '/api/privacy/retention/run', null, T)).data;
check(r1.conversations === 1 && r1.contacts === 1, 'prazo aplicado: conversa antiga apagada e contato anonimizado');
const m2 = await msgsOf(c2.id);
check(m2.length === 1 && m2[0].body.includes('prazo de guarda'), 'conversa antiga: só o aviso do prazo de guarda');
check((await msgsOf(c3.id)).length > 3, 'conversa recente intacta');
const [ct2] = (await db.query('SELECT name FROM contacts WHERE id = $1', [c2.contactId])).rows;
check(ct2.name === 'Titular anonimizado', 'contato sem cadastro e sem conversas guardadas anonimizado');
const [ct3] = (await db.query('SELECT name FROM contacts WHERE id = $1', [c3.contactId])).rows;
check(ct3.name === 'Davi Recente', 'contato com conversa recente mantido');
check((await http('POST', '/api/privacy/retention/run', null, T)).data.conversations === 0, 'prazo: não apaga de novo');

// ================= Prazo de guarda dos anexos =================
const a3 = (await msgsOf(c3.id)).find((m) => m.type === 'audio');
await db.query(`UPDATE media SET "createdAt" = now() - interval '100 days' WHERE id = $1`, [a3.media.id]);
const p2 = await http('PUT', '/api/settings/privacy', { conversationDays: 0, recordingDays: 0, mediaDays: 90, anonymizeContacts: false }, T);
check(p2.data.pending.media === 1, 'prazo de anexos: mostra 1 arquivo');
const r2 = (await http('POST', '/api/privacy/retention/run', null, T)).data;
check(r2.media === 1 && r2.conversations === 0, 'anexo antigo apagado');
const a3b = (await msgsOf(c3.id)).find((m) => m.id === a3.id);
check(a3b && a3b.media === null && a3b.body.includes('Anexo apagado'), 'mensagem avisa que o anexo foi apagado');
check(await fileStatus(a3.media.url) === 404, 'arquivo do anexo apagado');

// ================= Prazo de guarda das gravações =================
const c4 = await attend('5511955550004', 'Eva Ligação', 'Quero falar por telefone');
const a4 = (await msgsOf(c4.id)).find((m) => m.type === 'audio');
await db.query(`UPDATE messages SET meta = '{"recording": true}' WHERE id = $1`, [a4.id]);
await db.query(`INSERT INTO voice_calls (id, "tenantId", "channelId", "conversationId", "contactId", direction, "fromNumber", "toNumber", status, "startedAt", "recordingMediaId")
  VALUES (gen_random_uuid(), $1, $2, $3, $4, 'in', '5511955550004', '1133334444', 'completed', now() - interval '60 days', $5)`, [c4.tenantId, wa.id, c4.id, c4.contactId, a4.media.id]);
const p3 = await http('PUT', '/api/settings/privacy', { conversationDays: 0, recordingDays: 30, mediaDays: 90, anonymizeContacts: false }, T);
check(p3.data.pending.recordings === 1 && p3.data.pending.media === 0, 'prazo de gravações: mostra 1 gravação (não conta como anexo)');
const r3 = (await http('POST', '/api/privacy/retention/run', null, T)).data;
check(r3.recordings === 1, 'gravação antiga apagada');
const [vc] = (await db.query('SELECT "recordingMediaId" FROM voice_calls WHERE "conversationId" = $1', [c4.id])).rows;
check(vc.recordingMediaId === null, 'ligação continua no histórico, sem a gravação');
const a4b = (await msgsOf(c4.id)).find((m) => m.id === a4.id);
check(a4b.type === 'call' && a4b.media === null && a4b.body.includes('Gravação apagada'), 'mensagem da gravação vira registro da chamada');

const audR = (await db.query(`SELECT count(*)::int AS n FROM audit_logs WHERE action = 'privacy.retention'`)).rows[0].n;
check(audR >= 3, 'prazos de guarda registrados na auditoria');

await db.end();
mock.close();
console.log(fails ? `\n${fails} FALHA(S)` : '\nTudo certo.');
process.exit(fails ? 1 : 0);
