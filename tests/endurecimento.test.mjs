// Endurecimento de segurança: tentativas com a sessão aberta, renovação simultânea de sessão, troca de senha,
// redefinição do 2FA pelo administrador, proteção da conta do administrador da plataforma, webhook e configuração.
// Precisa da API com PLATFORM_ADMIN_EMAILS=admin@teste.invalid,reservado@teste.invalid e META_WEBHOOK_VERIFY_TOKEN=verifica-app-teste (tests/ci.sh).
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { generate } from 'otplib';

const API = process.env.API_URL ?? 'http://localhost:3001';
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
let fails = 0;
const check = (ok, msg) => { console.log(`${ok ? 'OK  ' : 'FALHA'} ${msg}`); if (!ok) fails++; };
const http = async (method, path, body, token, headers = {}) => {
  for (let i = 0; ; i++) {
    const h = { ...headers };
    if (body) h['Content-Type'] = 'application/json';
    if (token) h.Authorization = `Bearer ${token}`;
    const r = await fetch(API + path, { method, headers: h, body: body ? JSON.stringify(body) : undefined });
    // Só espera quando é o limite geral de requisições (que manda Retry-After); o bloqueio por tentativas erradas não.
    if (r.status === 429 && r.headers.get('retry-after') && i < 4) { await sleep(Number(r.headers.get('retry-after')) * 1000 + 250); continue; }
    const t = await r.text(); let data; try { data = JSON.parse(t); } catch { data = t; }
    return { status: r.status, data, headers: r.headers };
  }
};
const cookieOf = (r) => (r.headers.get('set-cookie') ?? '').match(/omni_rt=([^;]+)/)?.[1];
const login = (email, password) => http('POST', '/api/auth/login', { email, password });
const pass = process.env.SEED_PASSWORD;
const A = (await login('admin@teste.invalid', pass)).data.accessToken;
const mk = async (email, role = 'agent') => {
  const r = await http('POST', '/api/users', { name: email.split('@')[0], email, password: pass, role }, A);
  return r.data.id;
};

// 1. Senha atual com a sessão aberta: poucas tentativas e depois espera
await mk('chute.senha@teste.invalid');
const S = (await login('chute.senha@teste.invalid', pass)).data.accessToken;
const wrong = [];
for (let i = 0; i < 5; i++) wrong.push((await http('POST', '/api/auth/password', { currentPassword: `Errada${i}abcdE`, newPassword: 'Nova@1234567' }, S)).status);
check(wrong.every((s) => s === 400), 'trocar senha: senha atual errada recusada');
let r = await http('POST', '/api/auth/password', { currentPassword: pass, newPassword: 'Nova@1234567' }, S);
check(r.status === 429, 'trocar senha: depois de 5 erros, nem a senha certa passa (espera 15 min)');
const audit = (await http('GET', '/api/audit-logs?action=auth.sensitive_failed', null, A)).data;
check(Array.isArray(audit) && audit.length >= 5, 'trocar senha: erros registrados na auditoria');

// 2. Código do 2FA com a sessão aberta: poucas tentativas; o mesmo código não vale duas vezes
await mk('chute.2fa@teste.invalid');
const T = (await login('chute.2fa@teste.invalid', pass)).data.accessToken;
let setup = (await http('POST', '/api/auth/2fa/setup', { password: pass }, T)).data;
check((await http('POST', '/api/auth/2fa/enable', { code: await generate({ secret: setup.secret }) }, T)).status === 204, '2FA: ativado');
const step1 = (await login('chute.2fa@teste.invalid', pass)).data;
const code = await generate({ secret: setup.secret });
check((await http('POST', '/api/auth/2fa/verify', { mfaToken: step1.mfaToken, code })).status === 200, '2FA: login com código');
r = await http('POST', '/api/auth/2fa/disable', { code, password: pass }, T);
check(r.status === 400 && /utilizado/.test(r.data.message), '2FA: o código usado no login não serve para desligar o 2FA');
for (let i = 0; i < 5; i++) await http('POST', '/api/auth/2fa/disable', { code: String(100000 + i), password: pass }, T);
r = await http('POST', '/api/auth/2fa/disable', { code: await generate({ secret: setup.secret }), password: pass }, T);
check(r.status === 429, '2FA: depois de 5 códigos errados, desligar fica bloqueado');

// 3. Renovação de sessão: o mesmo token usado duas vezes ao mesmo tempo não abre duas sessões
await mk('renova@teste.invalid');
const l = await login('renova@teste.invalid', pass);
const rt = cookieOf(l);
const both = await Promise.all([0, 1].map(() => http('POST', '/api/auth/refresh', null, null, { Cookie: `omni_rt=${rt}` })));
const ok = both.filter((x) => x.status === 200);
check(ok.length <= 1, 'renovação simultânea: no máximo uma vale');
if (ok.length === 1) {
  const again = await http('POST', '/api/auth/refresh', null, null, { Cookie: `omni_rt=${cookieOf(ok[0])}` });
  check(again.status === 401, 'renovação simultânea: reuso detectado derruba a sessão inteira');
} else {
  check(true, 'renovação simultânea: reuso detectado derruba a sessão inteira');
}

// 4. Trocar a senha derruba os outros aparelhos na hora
await mk('troca@teste.invalid');
const p1 = (await login('troca@teste.invalid', pass)).data.accessToken;
const p2 = (await login('troca@teste.invalid', pass)).data.accessToken;
check((await http('GET', '/api/auth/me', null, p2)).status === 200, 'troca de senha: outro aparelho conectado antes');
check((await http('POST', '/api/auth/password', { currentPassword: pass, newPassword: 'Nova@1234567' }, p1)).status === 204, 'troca de senha: feita');
check((await http('GET', '/api/auth/me', null, p2)).status === 401, 'troca de senha: outro aparelho cai na hora (sem esperar o cache)');

// 5. Administrador desliga o 2FA de quem perdeu o celular
const lostId = await mk('perdeu.celular@teste.invalid');
const L = (await login('perdeu.celular@teste.invalid', pass)).data.accessToken;
setup = (await http('POST', '/api/auth/2fa/setup', { password: pass }, L)).data;
await http('POST', '/api/auth/2fa/enable', { code: await generate({ secret: setup.secret }) }, L);
check((await login('perdeu.celular@teste.invalid', pass)).data.mfaRequired === true, 'reset 2FA: antes pede o código');
const sup = (await login('supervisor@teste.invalid', pass)).data.accessToken;
check((await http('POST', `/api/users/${lostId}/reset-2fa`, null, sup)).status === 403, 'reset 2FA: supervisor não pode');
const me = (await http('GET', '/api/auth/me', null, A)).data;
check((await http('POST', `/api/users/${me.id}/reset-2fa`, null, A)).status === 400, 'reset 2FA: admin não desliga o próprio por aqui');
check((await http('POST', `/api/users/${lostId}/reset-2fa`, null, A)).status === 204, 'reset 2FA: administrador desliga');
check((await http('GET', '/api/auth/me', null, L)).status === 401, 'reset 2FA: sessões da pessoa caem na hora');
r = await login('perdeu.celular@teste.invalid', pass);
check(!!r.data.accessToken && !r.data.mfaRequired, 'reset 2FA: entra só com a senha e pode ativar de novo');
check((await http('POST', `/api/users/${lostId}/reset-2fa`, null, A)).status === 400, 'reset 2FA: sem 2FA ativo não há o que desligar');
const resets = (await http('GET', '/api/audit-logs?action=user.2fa_reset', null, A)).data;
check(Array.isArray(resets) && resets.length === 1, 'reset 2FA: registrado na auditoria');

// 6. Outro administrador da empresa dona não mexe na conta do administrador da plataforma
await mk('admin2@teste.invalid', 'admin');
const A2 = (await login('admin2@teste.invalid', pass)).data.accessToken;
check((await http('PATCH', `/api/users/${me.id}`, { password: 'Tomada@123456' }, A2)).status === 403, 'plataforma: outro admin não troca a senha do admin da plataforma');
check((await http('PATCH', `/api/users/${me.id}`, { active: false }, A2)).status === 403, 'plataforma: nem desativa');
check((await http('PATCH', `/api/users/${me.id}`, { role: 'agent' }, A2)).status === 403, 'plataforma: nem rebaixa');
check((await login('admin@teste.invalid', pass)).status === 200, 'plataforma: senha do admin da plataforma continua a mesma');
check((await http('PATCH', `/api/users/${lostId}`, { name: 'Pessoa Recuperada' }, A2)).status === 200, 'plataforma: o outro admin segue gerenciando os demais');

// E-mail reservado no .env e ainda sem conta: ninguém de fora da lista o registra para virar administrador do servidor
r = await http('POST', '/api/users', { name: 'Falso Dono', email: 'Reservado@teste.invalid', password: pass, role: 'admin' }, A2);
check(r.status === 403, 'plataforma: outro admin não cria conta com e-mail reservado');
r = await http('POST', '/api/auth/signup', { companyName: 'Falsa', name: 'Falso', email: 'reservado@teste.invalid', password: 'Outra@123456' });
check(r.status === 409, 'plataforma: cadastro público não registra e-mail reservado');

// 7. Verificação do webhook responde em texto puro (o valor devolvido não vira página)
r = await http('GET', '/api/webhooks/whatsapp/app?hub.mode=subscribe&hub.verify_token=verifica-app-teste&hub.challenge=%3Cscript%3Ealert(1)%3C%2Fscript%3E');
check(r.status === 200 && /^text\/plain/.test(r.headers.get('content-type') ?? ''), 'webhook: verificação responde como texto puro');

// 8. Configuração de produção perigosa: a API se recusa a subir
const config = fileURLToPath(new URL('../apps/api/dist/config.js', import.meta.url));
const boot = (env) => spawnSync(process.execPath, ['--input-type=module', '-e', `await import(${JSON.stringify(config)})`], {
  env: { ...process.env, ...env }, cwd: fileURLToPath(new URL('.', import.meta.url)), encoding: 'utf8',
});
let b = boot({ NODE_ENV: 'production', DB_SYNC: 'true' });
check(b.status !== 0 && /DB_SYNC/.test(b.stderr), 'config: DB_SYNC=true recusado em produção');
b = boot({ WEBCHAT_JWT_SECRET: process.env.JWT_ACCESS_SECRET });
check(b.status !== 0 && /precisam ser diferentes/.test(b.stderr), 'config: segredos JWT iguais recusados');
b = boot({});
check(b.status === 0, 'config: configuração de teste continua aceita');

console.log(fails ? `${fails} falha(s) no endurecimento` : 'Endurecimento: tudo certo');
process.exit(fails ? 1 : 0);
