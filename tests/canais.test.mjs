// Canais Telegram, Messenger, Instagram e e-mail: configuração, mensagens recebidas, respostas e segurança dos webhooks.
// A API precisa rodar com: WHATSAPP_GRAPH_URL=http://localhost:4010 TELEGRAM_API_URL=http://localhost:4010 EMAIL_POLL_MS=1000
import { createHmac } from 'node:crypto';
import { createRequire } from 'node:module';
import { PNG, startMock, TG_TOKEN, tgCalls, calls as metaCalls } from './mock-servers.mjs';

const require = createRequire(import.meta.url);
const apiRequire = createRequire(new URL('../apps/api/package.json', import.meta.url));
const { Client } = apiRequire('pg');
const MailComposer = apiRequire('nodemailer/lib/mail-composer');
const hoodiecrow = require('hoodiecrow-imap');
const { SMTPServer } = require('smtp-server');
const { simpleParser } = apiRequire('mailparser');

const API = process.env.API_URL ?? 'http://localhost:3001';
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
let fails = 0;
const check = (c, l) => { console.log(`${c ? 'OK  ' : 'FALHA'} ${l}`); if (!c) fails++; };

async function http(method, path, body, token, extra = {}) {
  const headers = { ...(token ? { Authorization: `Bearer ${token}` } : {}), ...(extra.headers ?? {}) };
  let payload;
  if (extra.raw !== undefined) payload = extra.raw;
  else if (body instanceof FormData) payload = body;
  else if (body !== undefined && body !== null) { payload = JSON.stringify(body); headers['Content-Type'] = 'application/json'; }
  for (let i = 0; ; i++) {
    const r = await fetch(API + path, { method, headers, body: payload });
    if (r.status === 429 && i < 4) { await sleep((Number(r.headers.get('retry-after')) || 15) * 1000 + 250); continue; }
    const t = await r.text(); let data; try { data = JSON.parse(t); } catch { data = t; }
    return { status: r.status, data };
  }
}
async function until(fn, ms = 10000) {
  const end = Date.now() + ms;
  for (;;) { const v = await fn(); if (v || Date.now() > end) return v; await sleep(200); }
}

await startMock(4010);
const db = new Client({ connectionString: process.env.DATABASE_URL });
await db.connect();
const login = async (email) => (await http('POST', '/api/auth/login', { email, password: process.env.SEED_PASSWORD })).data.accessToken;
const T = await login('admin@teste.invalid');
const ANA = await login('ana@teste.invalid');
const comercial = (await http('GET', '/api/departments', null, T)).data.find((d) => d.name === 'Comercial');
const routing = { departmentMenu: false, defaultDepartmentId: comercial.id };

const convOf = async (channelId) => (await db.query('SELECT id, status, "lastInboundAt" FROM conversations WHERE "channelId" = $1 ORDER BY "createdAt" DESC LIMIT 1', [channelId])).rows[0];
const msgsOf = async (convId) => (await http('GET', `/api/conversations/${convId}/messages`, null, T)).data;
const take = async (convId) => http('POST', `/api/conversations/${convId}/accept`, {}, T);
const reply = (convId, body) => http('POST', `/api/conversations/${convId}/messages`, { body }, T);

// ===================== Telegram =====================
check((await http('POST', '/api/channels', { type: 'telegram', name: 'Bot', secrets: { botToken: 'abc' } }, T)).status === 400, 'telegram: token em formato inválido recusado');
check((await http('POST', '/api/channels', { type: 'telegram', name: 'Bot', secrets: { botToken: '1234:AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA' } }, T)).status === 400, 'telegram: token que o Telegram recusa não salva');
check((await http('POST', '/api/channels', { type: 'telegram', name: 'Bot', settings: { phoneNumberId: '1' } }, ANA)).status === 403, 'canais: atendente não cria canal');
const tg = await http('POST', '/api/channels', { type: 'telegram', name: 'Telegram Loja', settings: routing, secrets: { botToken: TG_TOKEN } }, T);
check(tg.status === 201 && tg.data.settings.botUsername === 'omnidesk_teste_bot' && tg.data.hasBotToken && tg.data.webhookError === null, 'telegram: canal criado, bot reconhecido e webhook configurado');
check(!JSON.stringify(tg.data).includes(TG_TOKEN), 'telegram: token não volta para o navegador');
const setWh = tgCalls.find((c) => c.method === 'setWebhook');
check(setWh?.fields.url === `${API}/api/webhooks/telegram/${tg.data.publicKey}` && /^[A-Za-z0-9_-]{32,}$/.test(setWh.fields.secret_token ?? ''), 'telegram: setWebhook com URL do canal e segredo próprio');
const TG_SECRET = setWh.fields.secret_token;
const [{ secrets: tgRaw }] = (await db.query('SELECT secrets FROM channels WHERE id = $1', [tg.data.id])).rows;
check(!tgRaw.includes(TG_TOKEN) && !tgRaw.includes(TG_SECRET), 'telegram: token e segredo cifrados no banco');

const tgUpdate = (message) => ({ update_id: Math.floor(Math.random() * 1e9), message: { chat: { id: 7001, type: 'private', first_name: 'Carla' }, from: { id: 7001, first_name: 'Carla', last_name: 'Telegram' }, date: 1, ...message } });
const tgPost = (body, secret = TG_SECRET, key = tg.data.publicKey) => http('POST', `/api/webhooks/telegram/${key}`, body, null, { headers: secret ? { 'X-Telegram-Bot-Api-Secret-Token': secret } : {} });
check((await tgPost(tgUpdate({ message_id: 1, text: 'falso' }), null)).status === 403, 'telegram: webhook sem segredo recusado');
check((await tgPost(tgUpdate({ message_id: 1, text: 'falso' }), 'x'.repeat(43))).status === 403, 'telegram: webhook com segredo errado recusado');
check((await tgPost(tgUpdate({ message_id: 1, text: 'falso' }), TG_SECRET, 'chave-inexistente')).status === 404, 'telegram: canal inexistente');
check((await tgPost({ update_id: 1, message: { message_id: 9, chat: { id: -100, type: 'group' }, from: { id: 1 }, text: 'grupo' } })).status === 200, 'telegram: mensagem de grupo aceita e ignorada');

check((await tgPost(tgUpdate({ message_id: 10, text: 'Olá, quero saber do meu pedido' }))).status === 200, 'telegram: mensagem recebida');
await tgPost(tgUpdate({ message_id: 10, text: 'Olá, quero saber do meu pedido' })); // repetida pelo Telegram
const tgConv = await until(() => convOf(tg.data.id));
check(!!tgConv && ['queued', 'open'].includes(tgConv.status), 'telegram: atendimento aberto e na fila do setor');
const [tgContact] = (await db.query(`SELECT * FROM contacts WHERE "channelType" = 'telegram'`)).rows;
check(tgContact?.externalId === '7001' && tgContact.name === 'Carla Telegram', 'telegram: contato criado com o nome do perfil');
await tgPost(tgUpdate({ message_id: 11, caption: 'segue a foto', photo: [{ file_id: 'p-small', file_size: 10 }, { file_id: 'p-big', file_size: PNG.length }] }));
await tgPost(tgUpdate({ message_id: 12, contact: { phone_number: '+55 51 99876-5432', first_name: 'Carla', user_id: 7001 } }));
await tgPost(tgUpdate({ message_id: 13, location: { latitude: -30.03, longitude: -51.2 } }));
let tgMsgs = await until(async () => { const m = await msgsOf(tgConv.id); return m.filter((x) => x.senderType === 'contact').length >= 4 ? m : null; });
const inbound = (tgMsgs ?? []).filter((x) => x.senderType === 'contact');
check(inbound.filter((x) => x.body === 'Olá, quero saber do meu pedido').length === 1, 'telegram: mensagem repetida não duplica');
check(inbound.some((x) => x.type === 'image' && x.body === 'segue a foto' && x.media) && tgCalls.some((c) => c.method === 'getFile' && c.fields.file_id === 'p-big'), 'telegram: foto baixada (maior tamanho) com legenda');
check(inbound.some((x) => x.body.includes('+5551998765432')), 'telegram: telefone compartilhado registrado');
check((await db.query(`SELECT phone FROM contacts WHERE id = $1`, [tgContact.id])).rows[0].phone === '+5551998765432', 'telegram: telefone guardado no contato (reconhece o cliente)');
check(inbound.some((x) => x.body.includes('maps.google.com/?q=-30.03,-51.2')), 'telegram: localização');

check((await take(tgConv.id)).status < 300, 'telegram: atendimento assumido');
const tgSent = await reply(tgConv.id, 'Oi Carla! Seu pedido sai hoje.');
const sendMsg = tgCalls.findLast((c) => c.method === 'sendMessage');
check(tgSent.status === 201 && sendMsg?.fields.chat_id === '7001' && sendMsg.fields.text === 'Administrador:\nOi Carla! Seu pedido sai hoje.', 'telegram: resposta enviada pelo bot com o nome do atendente');
const tgOut = await until(async () => (await msgsOf(tgConv.id)).find((m) => m.id === tgSent.data.id && m.deliveryStatus === 'sent'));
check(!!tgOut, 'telegram: resposta marcada como enviada');
const fd = new FormData(); fd.append('file', new Blob([PNG], { type: 'image/png' }), 'comprovante.png'); fd.append('caption', 'Comprovante');
const tgAtt = await http('POST', `/api/conversations/${tgConv.id}/attachments`, fd, T);
const photo = await until(() => tgCalls.findLast((c) => c.method === 'sendPhoto'));
check(tgAtt.status === 201 && photo?.fields.photo?.filename === 'comprovante.png' && String(photo.fields.caption).includes('Comprovante'), 'telegram: imagem enviada como foto com legenda');

// Bloqueado pelo cliente: falha aparece para o atendente
await tgPost({ update_id: 5, message: { message_id: 1, chat: { id: 999, type: 'private', first_name: 'Bloq' }, from: { id: 999, first_name: 'Bloq' }, text: 'oi' } });
const blockConv = await until(async () => (await db.query(`SELECT c.id FROM conversations c JOIN contacts k ON k.id = c."contactId" WHERE k."externalId" = '999'`)).rows[0]);
await take(blockConv.id);
const failed = await reply(blockConv.id, 'teste');
check(!!(await until(async () => (await msgsOf(blockConv.id)).find((m) => m.id === failed.data.id && m.deliveryStatus === 'failed'))), 'telegram: envio recusado (bot bloqueado) marcado como falha');
const test = await http('POST', `/api/channels/${tg.data.id}/test`, {}, T);
check(test.status === 201 && test.data.ok === true, 'telegram: botão testar reconfigura o webhook');

// ===================== Messenger =====================
const APP_SECRET = 'segredo-do-app-meta';
const ms = await http('POST', '/api/channels', { type: 'messenger', name: 'Página Loja', settings: { ...routing, pageId: '1122' }, secrets: { accessToken: 'token-teste', appSecret: APP_SECRET } }, T);
check(ms.status === 201 && ms.data.webhookUrl.endsWith(`/api/webhooks/messenger/${ms.data.publicKey}`) && ms.data.verifyToken && ms.data.hasAccessToken && ms.data.hasAppSecret, 'messenger: canal criado com URL e token de verificação');
check(!JSON.stringify(ms.data).includes(APP_SECRET), 'messenger: segredo do app não volta');
const verify = await http('GET', `/api/webhooks/messenger/${ms.data.publicKey}?hub.mode=subscribe&hub.verify_token=${ms.data.verifyToken}&hub.challenge=desafio123`);
check(verify.status === 200 && String(verify.data) === 'desafio123', 'messenger: verificação do webhook pela Meta');
check((await http('GET', `/api/webhooks/messenger/${ms.data.publicKey}?hub.mode=subscribe&hub.verify_token=errado&hub.challenge=x`)).status === 403, 'messenger: verificação com token errado recusada');
const metaPost = (type, key, payload, secret = APP_SECRET) => {
  const raw = JSON.stringify(payload);
  return http('POST', `/api/webhooks/${type}/${key}`, null, null, { raw, headers: { 'Content-Type': 'application/json', 'X-Hub-Signature-256': 'sha256=' + createHmac('sha256', secret).update(raw).digest('hex') } });
};
const msEvent = (ev, pageId = '1122') => ({ object: 'page', entry: [{ id: pageId, time: Date.now(), messaging: [{ sender: { id: 'psid-1' }, recipient: { id: pageId }, timestamp: Date.now(), ...ev }] }] });
check((await metaPost('messenger', ms.data.publicKey, msEvent({ message: { mid: 'm_1', text: 'falso' } }), 'outro-segredo')).status === 403, 'messenger: assinatura errada recusada');
check((await metaPost('instagram', ms.data.publicKey, msEvent({ message: { mid: 'm_1', text: 'x' } }))).status === 404, 'messenger: chave do canal não vale na URL do Instagram');
await metaPost('messenger', ms.data.publicKey, msEvent({ message: { mid: 'm_outra', text: 'outra página' } }, '9999'));
await metaPost('messenger', ms.data.publicKey, msEvent({ message: { mid: 'm_echo', text: 'eco', is_echo: true } }));
check((await metaPost('messenger', ms.data.publicKey, msEvent({ message: { mid: 'm_1', text: 'Oi, vocês entregam em Canoas?' } }))).status === 200, 'messenger: mensagem recebida');
await metaPost('messenger', ms.data.publicKey, msEvent({ message: { mid: 'm_2', attachments: [{ type: 'image', payload: { url: 'http://localhost:4010/cdn/redirect' } }] } }));
await metaPost('messenger', ms.data.publicKey, msEvent({ message: { mid: 'm_3', attachments: [{ type: 'image', payload: { url: 'http://localhost:4010/cdn/fora' } }] } }));
const msConv = await until(() => convOf(ms.data.id));
const msIn = await until(async () => { const m = (await msgsOf(msConv.id)).filter((x) => x.senderType === 'contact'); return m.length >= 3 ? m : null; });
check(msIn?.[0]?.body === 'Oi, vocês entregam em Canoas?' && msIn.length === 3, 'messenger: só a mensagem do cliente (sem eco nem outra página)');
const [msContact] = (await db.query(`SELECT name FROM contacts WHERE "channelType" = 'messenger'`)).rows;
check(msContact?.name === 'Marcos Messenger', 'messenger: nome buscado no perfil');
check(msIn?.some((m) => m.type === 'image' && m.media), 'messenger: anexo baixado (seguindo redirecionamento)');
check(msIn?.some((m) => m.body.includes('não foi possível baixar')), 'messenger: redirecionamento para endereço inseguro não é seguido');
await take(msConv.id);
const msSent = await reply(msConv.id, 'Entregamos sim!');
const msCall = metaCalls.findLast((c) => c.path.endsWith('/me/messages'));
const msBody = JSON.parse(msCall?.body ?? '{}');
check(msSent.status === 201 && msBody.recipient?.id === 'psid-1' && msBody.messaging_type === 'RESPONSE' && msBody.message?.text === 'Administrador: Entregamos sim!' && msCall.auth === 'Bearer token-teste', 'messenger: resposta enviada (dentro de 24h, RESPONSE)');
await metaPost('messenger', ms.data.publicKey, msEvent({ read: { watermark: Date.now() + 1000 } }));
check(!!(await until(async () => (await msgsOf(msConv.id)).find((m) => m.id === msSent.data.id && m.deliveryStatus === 'read'))), 'messenger: confirmação de leitura');
const fd2 = new FormData(); fd2.append('file', new Blob([PNG], { type: 'image/png' }), 'catalogo.png');
await http('POST', `/api/conversations/${msConv.id}/attachments`, fd2, T);
const att = await until(() => metaCalls.findLast((c) => c.path.endsWith('/me/messages') && c.body.includes('"attachment"')));
const attBody = JSON.parse(att?.body ?? '{}');
check(attBody.message?.attachment?.type === 'image' && /\/api\/media\/[0-9a-f-]+\?exp=\d+&sig=/.test(attBody.message.attachment.payload.url), 'messenger: imagem enviada por link assinado');
await db.query(`UPDATE conversations SET "lastInboundAt" = now() - interval '3 days' WHERE id = $1`, [msConv.id]);
await reply(msConv.id, 'Ainda precisa de ajuda?');
const late = JSON.parse(metaCalls.findLast((c) => c.path.endsWith('/me/messages'))?.body ?? '{}');
check(late.messaging_type === 'MESSAGE_TAG' && late.tag === 'HUMAN_AGENT', 'messenger: depois de 24h usa a marcação de atendimento humano');
await db.query(`UPDATE conversations SET "lastInboundAt" = now() - interval '8 days' WHERE id = $1`, [msConv.id]);
const closedWin = await reply(msConv.id, 'Oi?');
check(closedWin.status === 400 && /7 dias/.test(closedWin.data.message), 'messenger: depois de 7 dias não deixa responder');

// ===================== Instagram =====================
const ig = await http('POST', '/api/channels', { type: 'instagram', name: 'Instagram Loja', settings: { ...routing, igAccountId: '1789' }, secrets: { accessToken: 'token-teste', appSecret: APP_SECRET } }, T);
check(ig.status === 201 && ig.data.webhookUrl.includes('/api/webhooks/instagram/'), 'instagram: canal criado');
const igEvent = (ev) => ({ object: 'instagram', entry: [{ id: '1789', time: Date.now(), messaging: [{ sender: { id: 'igsid-1' }, recipient: { id: '1789' }, timestamp: Date.now(), ...ev }] }] });
check((await metaPost('instagram', ig.data.publicKey, { ...igEvent({ message: { mid: 'ig_0', text: 'objeto errado' } }), object: 'page' })).status === 200, 'instagram: evento de outro produto ignorado');
await metaPost('instagram', ig.data.publicKey, igEvent({ message: { mid: 'ig_1', text: 'Tem no tamanho M?' } }));
await metaPost('instagram', ig.data.publicKey, igEvent({ message: { mid: 'ig_2', attachments: [{ type: 'story_mention', payload: { url: 'https://cdn.exemplo/story' } }] } }));
const igConv = await until(() => convOf(ig.data.id));
const igIn = await until(async () => { const m = (await msgsOf(igConv.id)).filter((x) => x.senderType === 'contact'); return m.length >= 2 ? m : null; });
check(igIn?.length === 2 && igIn[0].body === 'Tem no tamanho M?' && igIn[1].body.includes('Mencionou você no story'), 'instagram: mensagens e menção no story');
check((await db.query(`SELECT name FROM contacts WHERE "channelType" = 'instagram'`)).rows[0]?.name === 'Bia Insta', 'instagram: nome do perfil');
await take(igConv.id);
await reply(igConv.id, 'Tem sim!');
const igOut = JSON.parse(metaCalls.findLast((c) => c.path.endsWith('/me/messages'))?.body ?? '{}');
check(igOut.recipient?.id === 'igsid-1' && igOut.message?.text === 'Administrador: Tem sim!', 'instagram: resposta enviada');

// ===================== E-mail =====================
const imap = hoodiecrow({ plugins: ['IDLE', 'ID', 'UNSELECT', 'ENABLE', 'CONDSTORE', 'UIDPLUS', 'SPECIAL-USE', 'NAMESPACE', 'LITERALPLUS', 'ESEARCH'], users: { 'suporte@loja.test': { password: 'senha-da-caixa' } }, storage: { INBOX: { messages: [] } } });
await new Promise((r) => imap.listen(1143, r));
const sent = [];
const smtp = new SMTPServer({
  authOptional: false, disabledCommands: ['STARTTLS'], allowInsecureAuth: true,
  onAuth(auth, _s, cb) { auth.username === 'suporte@loja.test' && auth.password === 'senha-da-caixa' ? cb(null, { user: 'ok' }) : cb(new Error('Senha errada')); },
  onData(stream, s, cb) { const ch = []; stream.on('data', (c) => ch.push(c)); stream.on('end', async () => { sent.push({ env: s.envelope, mail: await simpleParser(Buffer.concat(ch)) }); cb(); }); },
});
await new Promise((r) => smtp.listen(2525, r));
const deliver = async (opts) => {
  const raw = await new Promise((res, rej) => new MailComposer(opts).compile().build((e, m) => (e ? rej(e) : res(m))));
  imap.appendMessage('INBOX', [], false, raw.toString('binary'));
};
const emailSettings = { address: 'suporte@loja.test', fromName: 'Loja Suporte', imapHost: 'localhost', imapPort: 1143, imapSecure: false, smtpHost: 'localhost', smtpPort: 2525, smtpSecurity: 'none' };
check((await http('POST', '/api/channels', { type: 'email', name: 'E-mail', settings: routing }, T)).status === 400, 'e-mail: sem servidores recusado');
check((await http('POST', '/api/channels', { type: 'email', name: 'E-mail', settings: { ...routing, email: { ...emailSettings, imapHost: 'imap;rm -rf' } } }, T)).status === 400, 'e-mail: servidor inválido recusado');
const em = await http('POST', '/api/channels', { type: 'email', name: 'E-mail Suporte', settings: { ...routing, email: emailSettings }, secrets: { password: 'senha-errada' } }, T);
check(em.status === 201 && em.data.hasPassword && !JSON.stringify(em.data).includes('senha-errada'), 'e-mail: canal criado sem devolver a senha');
const bad = await http('POST', `/api/channels/${em.data.id}/test`, {}, T);
check(bad.data.ok === false && !!bad.data.smtp, 'e-mail: testar conexão aponta senha errada');
await http('PATCH', `/api/channels/${em.data.id}`, { secrets: { password: 'senha-da-caixa' } }, T);
const good = await http('POST', `/api/channels/${em.data.id}/test`, {}, T);
check(good.data.ok === true, 'e-mail: testar conexão IMAP e SMTP');

await deliver({ from: 'Paula Cliente <paula@cliente.test>', to: 'suporte@loja.test', subject: 'Nota fiscal do pedido 123', messageId: '<pedido123@cliente.test>', text: 'Bom dia, preciso da nota fiscal.\n\nObrigada' });
await deliver({ from: 'Robô <noreply@banco.test>', to: 'suporte@loja.test', subject: 'Aviso', text: 'automático' });
await deliver({ from: 'Ausente <ausente@cliente.test>', to: 'suporte@loja.test', subject: 'Fora do escritório', text: 'volto segunda', headers: { 'Auto-Submitted': 'auto-replied' } });
const emConv = await until(() => convOf(em.data.id), 15000);
check(!!emConv, 'e-mail: lido pelo IMAP e atendimento aberto');
const emIn = emConv ? await until(async () => (await msgsOf(emConv.id)).find((m) => m.senderType === 'contact')) : null;
check(emIn?.body.startsWith('Assunto: Nota fiscal do pedido 123') && emIn.body.includes('preciso da nota fiscal'), 'e-mail: assunto e texto na conversa');
const [emContact] = (await db.query(`SELECT * FROM contacts WHERE "channelType" = 'email'`)).rows;
check(emContact?.externalId === 'paula@cliente.test' && emContact.email === 'paula@cliente.test' && emContact.name === 'Paula Cliente', 'e-mail: contato com nome e endereço');
check((await db.query(`SELECT count(*)::int AS n FROM contacts WHERE "channelType" = 'email'`)).rows[0].n === 1, 'e-mail: respostas automáticas e no-reply não abrem atendimento');
const box = imap.folderCache?.INBOX ?? imap.storage?.INBOX;
check(await until(() => box?.messages?.length === 3 && box.messages.every((m) => m.flags.includes('\\Seen'))), 'e-mail: mensagens marcadas como lidas na caixa (inclusive as ignoradas)');

await take(emConv.id);
await reply(emConv.id, 'Olá Paula, segue a nota em anexo.');
const out = await until(() => sent.find((x) => x.mail.text?.includes('segue a nota')));
check(sent[0]?.mail.text?.includes('Encaminhamos você'), 'e-mail: mensagem automática do atendimento também vai por e-mail');
check(out?.mail.subject === 'Re: Nota fiscal do pedido 123' && out.mail.inReplyTo === '<pedido123@cliente.test>' && out.env.rcptTo[0].address === 'paula@cliente.test', 'e-mail: resposta na mesma conversa (Re: e In-Reply-To)');
check(out?.mail.from.value[0].address === 'suporte@loja.test' && out.mail.from.value[0].name === 'Loja Suporte' && out.mail.text.includes('Administrador') && /Protocolo: \d/.test(out.mail.text), 'e-mail: remetente da empresa, assinatura do atendente e protocolo');
const fd3 = new FormData(); fd3.append('file', new Blob([PNG], { type: 'image/png' }), 'nota.png');
await http('POST', `/api/conversations/${emConv.id}/attachments`, fd3, T);
const withAtt = await until(() => sent.find((x) => x.mail.attachments?.length));
check(withAtt?.mail.attachments?.[0]?.filename === 'nota.png' && withAtt.mail.attachments[0].size === PNG.length, 'e-mail: anexo enviado');

const outMsgId = out?.mail.messageId;
await deliver({ from: 'Paula Cliente <paula@cliente.test>', to: 'suporte@loja.test', subject: 'Re: Nota fiscal do pedido 123', inReplyTo: outMsgId, references: ['<pedido123@cliente.test>', outMsgId],
  text: 'Recebi, obrigada!\n\nEm qui., 17 de dez. de 2026 às 10:00, Loja Suporte <suporte@loja.test> escreveu:\n> Olá Paula, segue a nota em anexo.',
  attachments: [{ filename: 'confirmacao.png', content: PNG, contentType: 'image/png' }] });
const second = await until(async () => (await msgsOf(emConv.id)).filter((m) => m.senderType === 'contact')[1], 15000);
check(second?.body === 'Recebi, obrigada!' && second.type === 'image', 'e-mail: resposta do cliente sem a citação e com anexo, no mesmo atendimento');

// ===================== Isolamento e UI =====================
const list = (await http('GET', '/api/channels', null, T)).data;
check(['telegram', 'messenger', 'instagram', 'email'].every((t) => list.some((c) => c.type === t)), 'lista de canais com os novos tipos');
check(!JSON.stringify(list).match(/senha-da-caixa|token-teste|segredo-do-app/), 'lista de canais sem nenhum segredo');
const signup = await http('POST', '/api/auth/signup', { companyName: 'Outra Empresa', name: 'Dona', email: `dona-canais-${Date.now()}@example.com`, password: 'Outra@123456789' });
const OUT = signup.data.accessToken;
check((await http('POST', `/api/channels/${tg.data.id}/test`, {}, OUT)).status === 404, 'isolamento: outra empresa não testa nem vê o canal');

smtp.close(); imap.server?.close?.(); await db.end();
console.log(fails ? `\n${fails} falha(s).` : '\nTudo certo.');
process.exit(fails ? 1 : 0);
