// Painel da plataforma: criar empresa cliente, ver o consumo, suspender e reativar.
// Roda com o seed da Empresa Demo (primeira empresa = dona da plataforma) e ALLOW_SIGNUP=true.
import { createHmac } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { generate } from 'otplib';
import { io } from 'socket.io-client';

const API = process.env.API_URL ?? 'http://localhost:3001';
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
let fails = 0;
const check = (ok, msg) => { console.log(`${ok ? 'OK  ' : 'FALHA'} ${msg}`); if (!ok) fails++; };
const http = async (method, path, body, token, headers = {}) => {
  for (let i = 0; ; i++) {
    const h = { ...headers };
    if (body !== undefined && body !== null && typeof body !== 'string') h['Content-Type'] = 'application/json';
    if (token) h.Authorization = `Bearer ${token}`;
    const r = await fetch(API + path, { method, headers: h, body: typeof body === 'string' ? body : body ? JSON.stringify(body) : undefined });
    if (r.status === 429 && i < 4) { await sleep((Number(r.headers.get('retry-after')) || 15) * 1000 + 250); continue; }
    const t = await r.text(); let data; try { data = JSON.parse(t); } catch { data = t; }
    return { status: r.status, data, headers: r.headers };
  }
};
const login = (email, password) => http('POST', '/api/auth/login', { email, password });
const pass = process.env.SEED_PASSWORD;

const owner = (await login('admin@teste.invalid', pass)).data.accessToken;
const sup = (await login('supervisor@teste.invalid', pass)).data.accessToken;

// Quem é administrador da plataforma
check((await http('GET', '/api/platform/access', null, owner)).data.canManage === true, 'acesso: admin da empresa dona é administrador da plataforma');
check((await http('GET', '/api/platform/tenants', null, sup)).status === 403, 'acesso: supervisor não vê a lista de clientes');
const other = await http('POST', '/api/auth/signup', { companyName: 'Empresa Cadastrada', name: 'Dona', email: 'dona@cadastrada.local', password: 'Outra@123456' });
const otherT = other.data.accessToken;
check((await http('GET', '/api/platform/access', null, otherT)).data.canManage === false, 'acesso: admin de outra empresa não é administrador da plataforma');
check((await http('GET', '/api/platform/tenants', null, otherT)).status === 403, 'acesso: admin de outra empresa não lista clientes');
check((await http('POST', '/api/platform/tenants', { companyName: 'Empresa Intrusa', adminName: 'Intruso', adminEmail: 'intruso@intrusa.local' }, otherT)).status === 403, 'acesso: admin de outra empresa não cria clientes');
check((await http('GET', '/api/backups/access', null, owner)).data.canManage === true, 'backups: continua com o administrador da plataforma');

// Gerenciar clientes exige o 2FA ligado em quem administra a plataforma
let r0 = await http('POST', '/api/platform/tenants', { companyName: 'Sem Dois Fatores', adminName: 'Fulano', adminEmail: 'fulano@semdois.local' }, owner);
check(r0.status === 403 && /2FA/.test(r0.data.message), 'criar: exige 2FA de quem administra a plataforma');
const totp = (await http('POST', '/api/auth/2fa/setup', { password: pass }, owner)).data;
check((await http('POST', '/api/auth/2fa/enable', { code: await generate({ secret: totp.secret }) }, owner)).status === 204, 'administrador da plataforma ativa o 2FA');

// Criar empresa cliente
let r = await http('POST', '/api/platform/tenants', { companyName: 'Padaria Pão Quente', adminName: 'Marta Dona', adminEmail: 'Marta@PaoQuente.local' }, owner);
check(r.status === 201 && r.data.tenant?.id && r.data.admin?.email === 'marta@paoquente.local', 'criar: empresa e administrador criados');
const client = r.data.tenant;
const temp = r.data.admin?.temporaryPassword ?? '';
check(/^(?=.*[a-z])(?=.*[A-Z])(?=.*\d).{16,}$/.test(temp), 'criar: senha provisória forte devolvida uma única vez');
check((await http('POST', '/api/platform/tenants', { companyName: 'Outra', adminName: 'Outra', adminEmail: 'marta@paoquente.local' }, owner)).status === 409, 'criar: e-mail repetido recusado');
check((await http('POST', '/api/platform/tenants', { companyName: '', adminName: 'A', adminEmail: 'nao-e-email' }, owner)).status === 400, 'criar: dados inválidos recusados');

const marta = await login('marta@paoquente.local', temp);
check(marta.status === 201 || marta.status === 200, 'cliente: administrador entra com a senha provisória');
const M = marta.data.accessToken;
const me = (await http('GET', '/api/auth/me', null, M)).data;
check(me.tenantName === 'Padaria Pão Quente' && me.role === 'admin', 'cliente: entra na própria empresa como administrador');
check((await http('GET', '/api/departments', null, M)).data.length === 1, 'cliente: já vem com o setor Atendimento');
check((await http('GET', '/api/platform/access', null, M)).data.canManage === false, 'cliente: não vira administrador da plataforma');

// O cliente usa o sistema: webchat e WhatsApp
const webchat = (await http('POST', '/api/channels', { type: 'webchat', name: 'Chat da padaria' }, M)).data;
const visitor = (await http('POST', `/api/public/webchat/${webchat.publicKey}/session`, { name: 'Cliente do Pão' })).data;
const V = visitor.token;
check((await http('POST', '/api/public/webchat/messages', { body: 'Tem pão de queijo?' }, V)).status === 201, 'cliente: webchat recebe mensagem');
const wa = (await http('POST', '/api/channels', {
  type: 'whatsapp', name: 'WhatsApp da padaria', settings: { phoneNumberId: '555001', wabaId: '555777', departmentMenu: false },
  secrets: { accessToken: 'token-padaria', appSecret: 'segredo-padaria' },
}, M)).data;
const waMsg = (id, body) => {
  const raw = JSON.stringify({ entry: [{ changes: [{ value: { metadata: { phone_number_id: '555001' }, contacts: [{ wa_id: '5511911112222', profile: { name: 'Cliente Zap' } }],
    messages: [{ id, from: '5511911112222', type: 'text', text: { body } }] } }] }] });
  return http('POST', `/api/webhooks/whatsapp/${wa.publicKey}`, raw, null, {
    'Content-Type': 'application/json', 'X-Hub-Signature-256': 'sha256=' + createHmac('sha256', 'segredo-padaria').update(raw).digest('hex'),
  });
};
await waMsg('wamid.PAD1', 'Bom dia');
await sleep(400);

// Consumo por cliente
let list = (await http('GET', '/api/platform/tenants?days=30', null, owner)).data;
let row = list.tenants.find((t) => t.id === client.id);
check(list.days === 30 && list.tenants.length >= 3, 'consumo: lista todas as empresas');
check(list.tenants.find((t) => t.owner)?.name === 'Empresa Demo', 'consumo: empresa dona marcada');
check(row && row.usage.users === 1 && row.usage.channels === 2, 'consumo: usuários e canais do cliente');
check(row?.usage.conversations === 2 && row?.usage.messagesIn === 2, 'consumo: conversas e mensagens recebidas no período');
check(row?.usage.messagesOut >= 1, 'consumo: respostas enviadas contadas (menu automático)');
check(row?.usage.lastMessageAt && Date.now() - new Date(row.usage.lastMessageAt).getTime() < 60_000, 'consumo: última atividade');
check(row?.suspended === false, 'consumo: cliente ativo');

// Telefone e chave de API do cliente (o telefone só quando há PABX no ambiente, como no CI).
const apiKey = (await http('POST', '/api/integrations/api-keys', { name: 'sistema da padaria', scopes: ['conversations:read'] }, M)).data.key;
const viaKey = async () => (await http('GET', '/api/v1/conversations', null, apiKey)).status;
check((await viaKey()) === 200, 'cliente: chave de API funciona');
const confDir = process.env.VOIP_CONFIG_DIR;
let trunk = null;
const hasTrunk = () => readFileSync(join(confDir, 'pjsip_omnidesk.conf'), 'utf8').includes(`[${trunk}]`);
const trunkIs = async (want) => { for (let i = 0; i < 40; i++) { try { if (hasTrunk() === want) return true; } catch { /* arquivo ainda não gerado */ } await sleep(250); } return false; };
if (confDir) {
  const line = await http('POST', '/api/channels', { type: 'voice', name: 'Telefone da padaria', settings: { trunk: { host: 'sip.operadora-teste.com.br', username: 'padaria', register: true } }, secrets: { sipPassword: 'SenhaDoTronco.Pad1' } }, M);
  trunk = `t_${String(line.data.id).replace(/-/g, '')}`;
  check(line.status === 201 && (await trunkIs(true)), 'telefone: linha do cliente entra na central');
} else console.log('--  PABX não configurado neste ambiente: verificação do telefone pulada');

// Suspender
const sock = io(`${API}/agents`, { auth: { token: M }, transports: ['websocket'], reconnection: false });
await new Promise((res) => { sock.on('connect', res); setTimeout(res, 3000); });
check(sock.connected, 'tempo real do cliente conectado antes da suspensão');
const ownerTenant = list.tenants.find((t) => t.owner).id;
check((await http('POST', `/api/platform/tenants/${ownerTenant}/suspend`, {}, owner)).status === 400, 'suspender: a empresa dona não pode ser suspensa');
check((await http('POST', '/api/platform/tenants/00000000-0000-4000-8000-000000000000/suspend', {}, owner)).status === 404, 'suspender: empresa inexistente');
check((await http('POST', `/api/platform/tenants/${client.id}/suspend`, { reason: 'Mensalidade em atraso' }, otherT)).status === 403, 'suspender: só o administrador da plataforma');
r = await http('POST', `/api/platform/tenants/${client.id}/suspend`, { reason: 'Mensalidade em atraso' }, owner);
check(r.status === 200 && r.data.ok, 'suspender: cliente suspenso');
await sleep(300);
check(!sock.connected, 'suspensão: tempo real do cliente derrubado na hora');
sock.close();
check((await http('GET', '/api/conversations?view=all', null, M)).status === 401, 'suspensão: token do cliente deixa de valer na hora');
r = await login('marta@paoquente.local', temp);
check(r.status === 403 && /suspenso/.test(r.data.message), 'suspensão: login recusado com aviso de empresa suspensa');
r = await login('marta@paoquente.local', 'senha-errada');
check(r.status === 401, 'suspensão: senha errada continua "senha inválida" (não revela a suspensão)');
check((await http('GET', `/api/public/webchat/${webchat.publicKey}/config`)).status === 503, 'suspensão: webchat indisponível (o botão some do site)');
check((await http('POST', '/api/public/webchat/messages', { body: 'Alô?' }, V)).status === 503, 'suspensão: visitante não consegue mandar mensagem');
check((await viaKey()) === 403, 'suspensão: chave de API do cliente deixa de valer');
if (confDir) check(await trunkIs(false), 'suspensão: linha do cliente sai da central (não recebe nem liga)');
check((await waMsg('wamid.PAD2', 'Estão aí?')).status === 200, 'suspensão: webhook do WhatsApp responde 200 para a Meta não reenviar');
await sleep(300);
list = (await http('GET', '/api/platform/tenants', null, owner)).data;
row = list.tenants.find((t) => t.id === client.id);
check(row.suspended && row.suspendReason === 'Mensalidade em atraso', 'lista: mostra suspensa e o motivo');
check(row.usage.messagesIn === 2, 'suspensão: mensagens do WhatsApp não entram enquanto suspensa');
check((await http('GET', '/api/conversations?view=all', null, owner)).status === 200, 'suspensão: outras empresas seguem normais');

// Reativar
r = await http('POST', `/api/platform/tenants/${client.id}/reactivate`, null, owner);
check(r.status === 200 && r.data.ok, 'reativar: cliente reativado');
await sleep(100);
const back = await login('marta@paoquente.local', temp);
check(back.status === 201 || back.status === 200, 'reativar: login volta a funcionar');
check((await viaKey()) === 200, 'reativar: chave de API volta');
if (confDir) check(await trunkIs(true), 'reativar: linha volta para a central');
check((await http('GET', `/api/public/webchat/${webchat.publicKey}/config`)).status === 200, 'reativar: webchat volta');
await sleep(10_500); // cache curto do estado da empresa nos canais
await waMsg('wamid.PAD3', 'Agora sim');
await sleep(400);
row = (await http('GET', '/api/platform/tenants', null, owner)).data.tenants.find((t) => t.id === client.id);
check(!row.suspended && row.usage.messagesIn === 3, 'reativar: WhatsApp volta a receber');

// Auditoria nas duas pontas
const audited = async (token, action) => {
  const rows = (await http('GET', `/api/audit-logs?action=${action}`, null, token)).data;
  return Array.isArray(rows) && rows.some((x) => x.action === action);
};
for (const a of ['platform.tenant_created', 'platform.tenant_suspended', 'platform.tenant_reactivated']) {
  check(await audited(owner, a), `auditoria da plataforma: ${a}`);
}
const B = back.data.accessToken;
check(await audited(B, 'platform.tenant_suspended') && await audited(B, 'auth.tenant_suspended'), 'auditoria do cliente: suspensão e tentativa de login registradas');
const clientAudit = (await http('GET', '/api/audit-logs?action=platform.tenant_suspended', null, B)).data;
check(Array.isArray(clientAudit) && clientAudit.every((x) => !JSON.stringify(x.meta ?? {}).includes('atraso')), 'auditoria do cliente: motivo da suspensão não aparece para ele');

console.log(fails ? `${fails} falha(s) no painel da plataforma` : 'Painel da plataforma: tudo certo');
process.exit(fails ? 1 : 0);
