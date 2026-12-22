// Conexão rápida do WhatsApp (Embedded Signup da Meta), contra o servidor que imita a Meta.
// Precisa da API com WHATSAPP_GRAPH_URL=http://localhost:4010 e META_APP_ID/META_APP_SECRET/META_SIGNUP_CONFIG_ID de teste.
import { createHmac } from 'node:crypto';
import { calls, registrations, startMock, subscriptions } from './mock-servers.mjs';

const API = process.env.API_URL ?? 'http://localhost:3001';
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
let fails = 0;
const check = (cond, label) => { console.log(`${cond ? 'OK  ' : 'FALHA'} ${label}`); if (!cond) fails++; };

async function http(method, path, body, token, raw) {
  for (let i = 0; ; i++) {
    const r = await fetch(API + path, {
      method,
      headers: raw?.headers ?? { 'Content-Type': 'application/json', ...(token ? { Authorization: `Bearer ${token}` } : {}) },
      body: raw?.raw ?? (body ? JSON.stringify(body) : undefined),
    });
    if (r.status === 429 && i < 4) { await sleep((Number(r.headers.get('retry-after')) || 15) * 1000 + 250); continue; }
    const text = await r.text();
    let data; try { data = JSON.parse(text); } catch { data = text; }
    return { status: r.status, data };
  }
}

const mock = await startMock(4010);
const login = async (email, password = process.env.SEED_PASSWORD) => (await http('POST', '/api/auth/login', { email, password })).data.accessToken;
const T = await login('admin@teste.invalid');
const ANA = await login('ana@teste.invalid');

// Configuração pública: o painel recebe só o necessário para abrir a janela da Meta.
const cfg = await http('GET', '/api/channels/whatsapp/signup-config', null, T);
check(cfg.status === 200 && cfg.data.enabled === true && cfg.data.appId === 'meta-app-teste' && cfg.data.configId === 'cfg-teste' && /^v\d/.test(cfg.data.graphVersion), 'config: botão liberado com app e configuração da Meta');
check(!JSON.stringify(cfg.data).includes('meta-secret-teste'), 'config: app secret nunca vai para o painel');
check((await http('GET', '/api/channels/whatsapp/signup-config', null, ANA)).status === 403, 'config: atendente não acessa');

const good = { code: 'codigo-bom-123456', phoneNumberId: '109900000001', wabaId: '209900000001' };
check((await http('POST', '/api/channels/whatsapp/embedded-signup', good, ANA)).status === 403, 'conexão: atendente não conecta números');
const before = (await http('GET', '/api/channels', null, T)).data.length;

let r = await http('POST', '/api/channels/whatsapp/embedded-signup', { ...good, code: 'codigo-ruim-000000' }, T);
check(r.status === 400 && /Meta recusou/.test(r.data.message), 'conexão: código inválido da Meta é recusado');
r = await http('POST', '/api/channels/whatsapp/embedded-signup', { ...good, phoneNumberId: '555000000999' }, T);
check(r.status === 400 && /não pertence/.test(r.data.message), 'conexão: número fora da conta autorizada é recusado');
r = await http('POST', '/api/channels/whatsapp/embedded-signup', { ...good, wabaId: '../me' }, T);
check(r.status === 400, 'conexão: IDs só com números');
check((await http('GET', '/api/channels', null, T)).data.length === before, 'conexão: tentativas recusadas não criam canal');

// Conexão certa: cria o canal, liga o webhook (a "Meta" confere a URL na hora) e registra o número.
r = await http('POST', '/api/channels/whatsapp/embedded-signup', { ...good, name: 'WhatsApp Loja' }, T);
const ch = r.data.channel;
check(r.status === 201 && ch?.type === 'whatsapp' && ch.name === 'WhatsApp Loja' && ch.settings.onboarding === 'embedded', 'conexão: canal criado pela conexão rápida');
check(ch?.settings.phoneNumberId === '109900000001' && ch.settings.wabaId === '209900000001' && ch.settings.displayPhone === '+55 11 99999-0001', 'conexão: número, conta e telefone exibido preenchidos sozinhos');
check(ch?.hasAccessToken && ch.hasAppSecret && !ch.settings.setupPending && r.data.warnings.length === 0, 'conexão: token guardado, assinatura do webhook pronta, sem pendências');
const sub = subscriptions.find((s) => s.callback === ch?.webhookUrl);
check(!!sub?.verified, 'conexão: webhook inscrito na conta com a URL deste canal e verificado pela Meta');
check(registrations.some((x) => x.phone === '109900000001' && /^\d{6}$/.test(x.pin)), 'conexão: número registrado na Cloud API com PIN de 6 dígitos');
check(!JSON.stringify(r.data).includes('token-es-teste') && !JSON.stringify(r.data).includes(registrations.at(-1)?.pin ?? '—'), 'conexão: resposta não expõe token nem PIN');

r = await http('POST', '/api/channels/whatsapp/embedded-signup', good, T);
check(r.status === 409, 'conexão: o mesmo número não é conectado duas vezes');

// Mensagens chegam assinadas pelo app da Meta do servidor.
const signed = (obj, secret) => {
  const raw = JSON.stringify(obj);
  return { raw, headers: { 'Content-Type': 'application/json', 'X-Hub-Signature-256': 'sha256=' + createHmac('sha256', secret).update(raw).digest('hex') } };
};
const phone = '5551977776666';
const inbound = (id) => ({ entry: [{ changes: [{ value: { metadata: { phone_number_id: '109900000001' }, contacts: [{ wa_id: phone, profile: { name: 'Cliente Conexão Rápida' } }],
  messages: [{ id, from: phone, type: 'text', text: { body: 'Oi, vim pelo número novo' } }] } }] }] });
check((await http('POST', `/api/webhooks/whatsapp/${ch.publicKey}`, undefined, null, signed(inbound('wamid.ES1'), 'outro-segredo'))).status === 403, 'webhook: assinatura com segredo errado recusada');
check((await http('POST', `/api/webhooks/whatsapp/${ch.publicKey}`, undefined, null, signed(inbound('wamid.ES2'), 'meta-secret-teste'))).status === 200, 'webhook: assinatura do app do servidor aceita');
await sleep(500);
const conv = (await http('GET', '/api/conversations?view=all&search=Cliente%20Conex%C3%A3o', null, T)).data[0];
check(!!conv && conv.channel.id === ch.id, 'webhook: conversa criada no canal conectado');
calls.length = 0;
await http('POST', `/api/conversations/${conv.id}/accept`, null, T);
await http('POST', `/api/conversations/${conv.id}/messages`, { body: 'Olá! Recebido.' }, T);
await sleep(400);
check(calls.some((c) => c.path.endsWith('/109900000001/messages') && c.auth === 'Bearer token-es-teste'), 'envio: resposta sai pelo número conectado com o token da conexão');

// O webhook do app entrega pelo ID do número: num canal conectado pelo Facebook ele não pode ser trocado à mão.
r = await http('PATCH', `/api/channels/${ch.id}`, { settings: { phoneNumberId: '109900000002' } }, T);
check(r.status === 400 && /não podem ser trocados/.test(r.data.message), 'segurança: canal conectado pelo Facebook não troca de número à mão');
check((await http('PATCH', `/api/channels/${ch.id}`, { settings: { phoneNumberId: ch.settings.phoneNumberId, wabaId: ch.settings.wabaId, greeting: 'Olá!' } }, T)).status === 200, 'segurança: salvar o canal sem trocar o número continua funcionando');

// Canal manual não pode "virar" conexão rápida para usar o segredo do servidor.
const manual = (await http('POST', '/api/channels', { type: 'whatsapp', name: 'Manual', settings: { phoneNumberId: '888' } }, T)).data;
check((await http('PATCH', `/api/channels/${manual.id}`, { settings: { onboarding: 'embedded' } }, T)).status === 400, 'segurança: canal manual não se passa por conexão rápida');
check((await http('POST', `/api/webhooks/whatsapp/${manual.publicKey}`, undefined, null, signed(inbound('wamid.ES3'), 'meta-secret-teste'))).status === 403, 'segurança: segredo do servidor não vale para canal manual');

// Webhook padrão do app da Meta: encaminha pelo número para o canal certo (só canais da conexão rápida).
const appVerify = (tok) => fetch(`${API}/api/webhooks/whatsapp/app?hub.mode=subscribe&hub.verify_token=${tok}&hub.challenge=ola123`);
let vr = await appVerify('verifica-app-teste');
check(vr.status === 200 && (await vr.text()) === 'ola123', 'webhook do app: verificação da Meta com o token certo');
check((await appVerify('errado')).status === 403, 'webhook do app: token errado recusado');
const viaApp = (pnid, name, id) => ({ entry: [{ changes: [{ value: { metadata: { phone_number_id: pnid }, contacts: [{ wa_id: '5551966665555', profile: { name } }],
  messages: [{ id, from: '5551966665555', type: 'text', text: { body: 'pelo webhook do app' } }] } }] }] });
check((await http('POST', '/api/webhooks/whatsapp/app', undefined, null, signed(viaApp('109900000001', 'Cliente Via App', 'wamid.APP1'), 'errado'))).status === 403, 'webhook do app: assinatura errada recusada');
check((await http('POST', '/api/webhooks/whatsapp/app', undefined, null, signed(viaApp('109900000001', 'Cliente Via App', 'wamid.APP2'), 'meta-secret-teste'))).status === 200, 'webhook do app: evento assinado aceito');
await http('POST', '/api/webhooks/whatsapp/app', undefined, null, signed(viaApp('888', 'Cliente Manual Intruso', 'wamid.APP3'), 'meta-secret-teste'));
await sleep(500);
const viaAppConv = (await http('GET', '/api/conversations?view=all&search=Cliente%20Via%20App', null, T)).data[0];
check(viaAppConv?.channel.id === ch.id, 'webhook do app: mensagem entregue no canal do número');
check(!(await http('GET', '/api/conversations?view=all&search=Intruso', null, T)).data.length, 'webhook do app: não entrega em canal manual');

// Outra empresa digitar o ID num canal manual não impede o dono verdadeiro de conectar.
const squatter = await http('POST', '/api/auth/signup', { companyName: 'Intrusa', name: 'Intruso', email: 'intruso@conexao.local', password: 'Outra@123456' });
await http('POST', '/api/channels', { type: 'whatsapp', name: 'Falso', settings: { phoneNumberId: '109900000002' } }, squatter.data.accessToken ?? await login('intruso@conexao.local', 'Outra@123456'));

// Número que já tinha PIN de confirmação em duas etapas: canal fica pendente até informar o PIN.
r = await http('POST', '/api/channels/whatsapp/embedded-signup', { ...good, phoneNumberId: '109900000002' }, T);
const pinCh = r.data.channel;
check(r.status === 201 && pinCh.settings.setupPending?.includes('register') && r.data.warnings.some((w) => /PIN/.test(w)), 'PIN: pendência avisada quando o número já tinha PIN');
r = await http('POST', `/api/channels/${pinCh.id}/whatsapp/retry-setup`, { pin: '12' }, T);
check(r.status === 400, 'PIN: formato inválido recusado');
const other = await http('POST', '/api/auth/signup', { companyName: 'Outra Conexão', name: 'Dona', email: 'dona@conexao.local', password: 'Outra@123456' });
const OT = other.data.accessToken ?? await login('dona@conexao.local', 'Outra@123456');
check((await http('POST', `/api/channels/${pinCh.id}/whatsapp/retry-setup`, { pin: '123456' }, OT)).status === 404, 'PIN: outra empresa não mexe no canal');
r = await http('POST', `/api/channels/${pinCh.id}/whatsapp/retry-setup`, { pin: '123456' }, T);
const after = (await http('GET', '/api/channels', null, T)).data.find((c) => c.id === pinCh.id);
check(r.status === 201 && r.data.warnings.length === 0 && !after.settings.setupPending, 'PIN: com o PIN certo o número é ativado');
check((await http('POST', `/api/channels/${manual.id}/whatsapp/retry-setup`, {}, T)).status === 404, 'PIN: canal manual não tem essa etapa');

const audit = (await http('GET', '/api/audit-logs', null, T)).data;
const rows = Array.isArray(audit) ? audit : audit.items ?? audit.rows ?? [];
check(rows.some((a) => a.meta?.via === 'embedded_signup'), 'auditoria: conexão rápida registrada');

mock.close();
console.log(fails ? `\n${fails} verificação(ões) falharam.` : '\nConexão rápida do WhatsApp: tudo certo.');
process.exit(fails ? 1 : 0);
