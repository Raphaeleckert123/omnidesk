// Painel só pela rede da empresa / VPN. Precisa da API com PANEL_ALLOWED_NETWORKS="10.99.0.0/16 fd99::/16"
// (tests/ci.sh já sobe assim). Simula clientes de fora e de dentro pelo X-Forwarded-For.
import { io } from 'socket.io-client';
const API = process.env.API_URL ?? 'http://localhost:3001';
let fails = 0;
const check = (ok, msg) => { console.log(`${ok ? 'OK  ' : 'FALHA'} ${msg}`); if (!ok) fails++; };
const http = async (method, path, body, { ip, token } = {}) => {
  const h = { 'X-Forwarded-For': ip };
  if (body) h['Content-Type'] = 'application/json';
  if (token) h.Authorization = `Bearer ${token}`;
  const r = await fetch(API + path, { method, headers: h, body: body ? JSON.stringify(body) : undefined });
  const t = await r.text(); let data; try { data = JSON.parse(t); } catch { data = t; }
  return { status: r.status, data };
};
const FORA4 = '203.0.113.5', FORA6 = '2001:db8:1::5', DENTRO4 = '10.99.1.2', DENTRO6 = 'fd99::7';
const cred = { email: 'admin@teste.invalid', password: process.env.SEED_PASSWORD };

for (const ip of [FORA4, FORA6]) {
  const r = await http('POST', '/api/auth/login', cred, { ip });
  check(r.status === 403 && /rede da empresa/.test(r.data.message), `de fora (${ip}): login bloqueado`);
}
const inside = await http('POST', '/api/auth/login', cred, { ip: DENTRO4 });
check(inside.status === 200, 'rede da empresa (IPv4): login funciona');
check((await http('POST', '/api/auth/login', cred, { ip: DENTRO6 })).status === 200, 'VPN (IPv6): login funciona');
const T = inside.data.accessToken;
check((await http('GET', '/api/users', null, { ip: FORA4, token: T })).status === 403, 'de fora: token válido roubado não abre a API interna');
check((await http('GET', '/api/users', null, { ip: DENTRO4, token: T })).status === 200, 'de dentro: API interna funciona');
check((await http('GET', '/api/voice/me', null, { ip: FORA4, token: T })).status === 403, 'de fora: PABX (ramal e senha SIP) também bloqueado');

// O que precisa continuar aberto para a internet
const web = (await http('GET', '/api/channels', null, { ip: DENTRO4, token: T })).data.find((c) => c.type === 'webchat');
check((await http('GET', `/api/public/webchat/${web.publicKey}/config`, null, { ip: FORA4 })).status === 200, 'de fora: webchat do site continua funcionando');
const s = await http('POST', `/api/public/webchat/${web.publicKey}/session`, { name: 'Visitante' }, { ip: FORA6 });
check(s.status === 201, 'de fora (IPv6): visitante abre conversa');
check((await http('GET', '/api/health', null, { ip: FORA4 })).status === 200, 'de fora: verificação de saúde aberta');
const wh = await http('GET', `/api/webhooks/whatsapp/${web.publicKey}?hub.mode=subscribe&hub.verify_token=errado&hub.challenge=1`, null, { ip: FORA4 });
check([403, 404].includes(wh.status) && !/rede da empresa/.test(JSON.stringify(wh.data)), `de fora: webhook do WhatsApp alcançável, sem bloqueio de rede (status ${wh.status}: ${wh.data.message})`);

// Tempo real dos atendentes
const sock = (ip) => new Promise((resolve) => {
  const c = io(`${API}/agents`, { auth: { token: T }, extraHeaders: { 'X-Forwarded-For': ip }, transports: ['polling'], reconnection: false });
  let done = false;
  const end = (v) => { if (!done) { done = true; c.close(); resolve(v); } };
  c.on('auth_error', () => end('recusado'));
  c.on('disconnect', () => end('recusado'));
  c.on('connect', () => setTimeout(() => end(c.connected ? 'conectado' : 'recusado'), 700));
  setTimeout(() => end('sem resposta'), 4000);
});
check((await sock(FORA4)) === 'recusado', 'de fora: tempo real dos atendentes recusado');
check((await sock(DENTRO4)) === 'conectado', 'de dentro: tempo real dos atendentes funciona');
const vs = await new Promise((resolve) => {
  const c = io(`${API}/webchat`, { auth: { token: s.data.token }, extraHeaders: { 'X-Forwarded-For': FORA4 }, transports: ['polling'], reconnection: false });
  c.on('connect', () => setTimeout(() => { resolve(c.connected); c.close(); }, 700));
  setTimeout(() => { resolve(false); c.close(); }, 4000);
});
check(vs === true, 'de fora: tempo real do visitante do webchat funciona');

console.log(fails ? `${fails} FALHA(S)` : 'Todos os testes de rede passaram');
process.exit(fails ? 1 : 0);
