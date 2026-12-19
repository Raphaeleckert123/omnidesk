import { generate } from 'otplib';
import { createHmac } from 'node:crypto';
const API = process.env.API_URL ?? 'http://localhost:3001';
let fails = 0;
const check = (c, l) => { console.log(`${c ? 'OK  ' : 'FALHA'} ${l}`); if (!c) fails++; };
// Respeita o rate limit da API (proteção contra força bruta): ao receber 429, espera o Retry-After e tenta de novo.
async function fetchRL(url, opts) {
  for (let i = 0; ; i++) {
    const r = await fetch(url, opts);
    if (r.status !== 429 || i >= 4) return r;
    const wait = Number(r.headers.get('retry-after')) || 15;
    console.log(`     (limite de requisições atingido, aguardando ${wait}s)`);
    await new Promise((ok) => setTimeout(ok, wait * 1000 + 250));
  }
}
async function http(method, path, body, { token, cookie, headers = {}, raw } = {}) {
  const h = { ...headers };
  if (body !== undefined) h['Content-Type'] = 'application/json';
  if (token) h.Authorization = `Bearer ${token}`;
  if (cookie) h.Cookie = cookie;
  const r = await fetchRL(API + path, { method, headers: h, body: raw ?? (body !== undefined ? JSON.stringify(body) : undefined) });
  const t = await r.text(); let data; try { data = JSON.parse(t); } catch { data = t; }
  return { status: r.status, data, setCookie: r.headers.get('set-cookie') };
}
const cookieOf = (sc) => sc?.split(';')[0];

// ---- Refresh token: rotação e detecção de reuso
const login = await http('POST', '/api/auth/login', { email: 'bruno@teste.invalid', password: process.env.SEED_PASSWORD });
const c1 = cookieOf(login.setCookie);
check(login.setCookie.includes('HttpOnly') && login.setCookie.includes('SameSite=Strict'), 'cookie de sessão HttpOnly + SameSite=Strict');
const r1 = await http('POST', '/api/auth/refresh', undefined, { cookie: c1 });
const c2 = cookieOf(r1.setCookie);
check(r1.status === 200 && c2 !== c1, 'refresh gera novo token (rotação)');
const reuse = await http('POST', '/api/auth/refresh', undefined, { cookie: c1 });
check(reuse.status === 401, 'reuso de token antigo é recusado');
const afterReuse = await http('POST', '/api/auth/refresh', undefined, { cookie: c2 });
check(afterReuse.status === 401, 'após reuso, a sessão inteira é revogada (proteção contra roubo)');

// ---- 2FA
const s = (await http('POST', '/api/auth/login', { email: 'supervisor@teste.invalid', password: process.env.SEED_PASSWORD })).data;
check((await http('POST', '/api/auth/2fa/setup', {}, { token: s.accessToken })).status === 400, '2FA: ativar sem a senha atual é recusado');
check((await http('POST', '/api/auth/2fa/setup', { password: 'Errada@12345' }, { token: s.accessToken })).status === 400, '2FA: ativar com senha errada é recusado');
const setup = (await http('POST', '/api/auth/2fa/setup', { password: process.env.SEED_PASSWORD }, { token: s.accessToken })).data;
check(setup.qrCode?.startsWith('data:image/png'), '2FA: QR code gerado');
check((await http('POST', '/api/auth/2fa/enable', { code: '000000' }, { token: s.accessToken })).status === 400, '2FA: código errado recusado');
const en = await http('POST', '/api/auth/2fa/enable', { code: await generate({ secret: setup.secret }) }, { token: s.accessToken });
check(en.status === 204, '2FA: ativado');
const step1 = (await http('POST', '/api/auth/login', { email: 'supervisor@teste.invalid', password: process.env.SEED_PASSWORD })).data;
check(step1.mfaRequired && !step1.accessToken, '2FA: login exige código e não entrega token');
check((await http('GET', '/api/auth/me', undefined, { token: step1.mfaToken })).status === 401, '2FA: token intermediário não dá acesso');
check((await http('POST', '/api/auth/2fa/verify', { mfaToken: step1.mfaToken, code: '123456' })).status === 401, '2FA: código errado no login recusado');
const step2 = await http('POST', '/api/auth/2fa/verify', { mfaToken: step1.mfaToken, code: await generate({ secret: setup.secret }) });
check(!!step2.data.accessToken, '2FA: login concluído com código válido');
check((await http('POST', '/api/auth/2fa/disable', { code: await generate({ secret: setup.secret }) }, { token: step2.data.accessToken })).status === 400, '2FA: desativar sem a senha é recusado');
await http('POST', '/api/auth/2fa/disable', { code: await generate({ secret: setup.secret }), password: process.env.SEED_PASSWORD }, { token: step2.data.accessToken });

// ---- Desativar usuário derruba o acesso
const admin = (await http('POST', '/api/auth/login', { email: 'admin@teste.invalid', password: process.env.SEED_PASSWORD })).data;
const newUser = await http('POST', '/api/users', { name: 'Temp', email: 'temp@teste.invalid', password: 'Temp@123456', role: 'agent' }, { token: admin.accessToken });
check(newUser.status === 201, 'admin cria usuário');
check((await http('POST', '/api/users', { name: 'X', email: 'x2@teste.invalid', password: 'fraca', role: 'agent' }, { token: admin.accessToken })).status === 400, 'senha fraca recusada');
const tmp = (await http('POST', '/api/auth/login', { email: 'temp@teste.invalid', password: 'Temp@123456' })).data;
check((await http('GET', '/api/auth/me', undefined, { token: tmp.accessToken })).status === 200, 'usuário novo acessa');
await http('PATCH', `/api/users/${newUser.data.id}`, { active: false }, { token: admin.accessToken });
check((await http('GET', '/api/auth/me', undefined, { token: tmp.accessToken })).status === 401, 'usuário desativado perde acesso imediatamente');
check((await http('PATCH', `/api/users/${admin.user.id}`, { active: false }, { token: admin.accessToken })).status === 400, 'admin não pode se desativar');

// ---- Isolamento entre empresas
const other = await http('POST', '/api/auth/signup', { companyName: 'Outra Empresa', name: 'Dono', email: 'dono@outra.local', password: 'Outra@123456' });
check(other.status === 201, 'nova empresa cadastrada');
const otherConvs = (await http('GET', '/api/conversations?view=all', undefined, { token: other.data.accessToken })).data;
check(Array.isArray(otherConvs) && otherConvs.length === 0, 'outra empresa não vê conversas da Empresa Demo');
const demoConv = (await http('GET', '/api/conversations?view=all', undefined, { token: admin.accessToken })).data[0];
check((await http('GET', `/api/conversations/${demoConv.id}`, undefined, { token: other.data.accessToken })).status === 404, 'outra empresa não acessa conversa por ID');
check((await http('PATCH', `/api/users/${tmp.user.id}`, { active: true }, { token: other.data.accessToken })).status === 404, 'outra empresa não altera usuário da Demo');

// ---- Bloqueio por tentativas
for (let i = 0; i < 5; i++) await http('POST', '/api/auth/login', { email: 'temp2@teste.invalid', password: 'x' });
await http('POST', '/api/users', { name: 'Lock', email: 'lock@teste.invalid', password: 'Lock@123456', role: 'agent' }, { token: admin.accessToken });
const atk = { headers: { 'X-Forwarded-For': '10.0.0.66' } };
for (let i = 0; i < 5; i++) await http('POST', '/api/auth/login', { email: 'lock@teste.invalid', password: 'errada' }, atk);
const locked = await http('POST', '/api/auth/login', { email: 'lock@teste.invalid', password: 'Lock@123456' }, atk);
check(locked.status === 403 || locked.status === 429, `IP do atacante bloqueado após 5 tentativas (status ${locked.status})`);
const owner = await http('POST', '/api/auth/login', { email: 'lock@teste.invalid', password: 'Lock@123456' }, { headers: { 'X-Forwarded-For': '10.0.0.77' } });
check(owner.status === 200, `estranho não tranca a conta: dono entra de outro local (status ${owner.status})`);
for (let i = 0; i < 31; i++) await http('POST', '/api/auth/login', { email: 'lock@teste.invalid', password: 'x' + i }, { headers: { 'X-Forwarded-For': `10.1.0.${i}` } });
const fresh = await http('POST', '/api/auth/login', { email: 'lock@teste.invalid', password: 'Lock@123456' }, { headers: { 'X-Forwarded-For': '10.2.0.1' } });
check(fresh.status === 403, `ataque distribuído: aparelho desconhecido barrado (status ${fresh.status})`);
const ownerCookie = cookieOf(owner.setCookie);
const known = await http('POST', '/api/auth/login', { email: 'lock@teste.invalid', password: 'Lock@123456' }, { cookie: ownerCookie, headers: { 'X-Forwarded-For': '10.2.0.2' } });
check(known.status === 200, `ataque distribuído: aparelho já conectado continua entrando (status ${known.status})`);

// ---- IPv6: o atacante não foge do bloqueio trocando de endereço dentro da própria faixa /64
await http('POST', '/api/users', { name: 'Seis', email: 'v6@teste.invalid', password: 'Seis@123456', role: 'agent' }, { token: admin.accessToken });
for (let i = 1; i <= 5; i++) await http('POST', '/api/auth/login', { email: 'v6@teste.invalid', password: 'v6-' + i }, { headers: { 'X-Forwarded-For': `2001:db8:abcd:12::${i}` } });
const v6same = await http('POST', '/api/auth/login', { email: 'v6@teste.invalid', password: 'Seis@123456' }, { headers: { 'X-Forwarded-For': '2001:db8:abcd:12:ffff:1:2:3' } });
check(v6same.status === 403, `IPv6: endereços da mesma faixa /64 contam como o mesmo cliente (status ${v6same.status})`);
const v6other = await http('POST', '/api/auth/login', { email: 'v6@teste.invalid', password: 'Seis@123456' }, { headers: { 'X-Forwarded-For': '2001:db8:abcd:13::1' } });
check(v6other.status === 200, `IPv6: outra faixa /64 não é afetada (status ${v6other.status})`);

// ---- Logout encerra o token de acesso na hora
const lo = await http('POST', '/api/auth/login', { email: 'lock@teste.invalid', password: 'Lock@123456' }, { cookie: ownerCookie, headers: { 'X-Forwarded-For': '10.0.0.77' } });
await http('POST', '/api/auth/logout', undefined, { cookie: cookieOf(lo.setCookie) });
check((await http('GET', '/api/auth/me', undefined, { token: lo.data.accessToken })).status === 401, 'token de acesso deixa de valer após logout');

// ---- WhatsApp webhook
const wa = (await http('POST', '/api/channels', { type: 'whatsapp', name: 'WhatsApp Teste', settings: { phoneNumberId: '123', departmentMenu: false }, secrets: { accessToken: 'fake', appSecret: 'segredo-app' } }, { token: admin.accessToken })).data;
check(!!wa.webhookUrl && !JSON.stringify(wa).includes('segredo-app') && !JSON.stringify(wa).includes('"fake"'), 'canal WhatsApp criado sem expor segredos');
const ver = await http('GET', `/api/webhooks/whatsapp/${wa.publicKey}?hub.mode=subscribe&hub.verify_token=${wa.verifyToken}&hub.challenge=abc123`);
check(ver.status === 200 && ver.data === 'abc123', 'verificação do webhook (Meta) responde o challenge');
check((await http('GET', `/api/webhooks/whatsapp/${wa.publicKey}?hub.mode=subscribe&hub.verify_token=errado&hub.challenge=x`)).status === 403, 'verify token errado recusado');
const payload = JSON.stringify({ entry: [{ changes: [{ value: { metadata: { phone_number_id: '123' }, contacts: [{ wa_id: '5511999990000', profile: { name: 'João WhatsApp' } }], messages: [{ id: 'wamid.TEST1', from: '5511999990000', type: 'text', text: { body: 'Olá pelo WhatsApp' } }] } }] }] });
const forged = await http('POST', `/api/webhooks/whatsapp/${wa.publicKey}`, undefined, { raw: payload, headers: { 'Content-Type': 'application/json', 'X-Hub-Signature-256': 'sha256=deadbeef' } });
check(forged.status === 403, 'webhook com assinatura falsa recusado');
const sig = 'sha256=' + createHmac('sha256', 'segredo-app').update(payload).digest('hex');
const okHook = await http('POST', `/api/webhooks/whatsapp/${wa.publicKey}`, undefined, { raw: payload, headers: { 'Content-Type': 'application/json', 'X-Hub-Signature-256': sig } });
check(okHook.status === 200, 'webhook com assinatura válida aceito');
await http('POST', `/api/webhooks/whatsapp/${wa.publicKey}`, undefined, { raw: payload, headers: { 'Content-Type': 'application/json', 'X-Hub-Signature-256': sig } });
await new Promise((r) => setTimeout(r, 600)); // o webhook confirma antes de processar
const waConvs = (await http('GET', '/api/conversations?view=all&search=Jo%C3%A3o', undefined, { token: admin.accessToken })).data;
check(waConvs.length === 1 && waConvs[0].channel.type === 'whatsapp', 'mensagem do WhatsApp virou conversa (e duplicada foi ignorada)');
const waMsgs = (await http('GET', `/api/conversations/${waConvs[0].id}/messages`, undefined, { token: admin.accessToken })).data;
check(waMsgs.filter((m) => m.senderType === 'contact').length === 1, 'evento repetido da Meta não duplica mensagem');
check(waMsgs.some((m) => m.senderType === 'bot' && m.deliveryStatus === 'failed'), 'envio para Meta falha de forma controlada (sem rede/credencial real)');

// ---- Auditoria
const audit = (await http('GET', '/api/audit-logs', undefined, { token: admin.accessToken })).data;
check(audit.some((a) => a.action === 'auth.locked') && audit.some((a) => a.action === 'user.update'), 'auditoria registra bloqueio e alterações');

console.log(fails ? `\n${fails} FALHA(S)` : '\nTodos os testes de segurança passaram');
process.exit(fails ? 1 : 0);
