// Tronco de operadora (não pode apontar para o servidor nem tomar o endereço de outra empresa) e teto de
// chamadas recebidas. Precisa do mesmo ambiente dos outros testes de voz (mock-ari.mjs e ALLOW_SIGNUP=true).
import { createRequire } from 'node:module';
const require = createRequire(new URL('../apps/api/package.json', import.meta.url));
const { Client } = require('pg');
const db = new Client({ connectionString: process.env.DATABASE_URL });
await db.connect();

const API = process.env.API_URL ?? 'http://localhost:3001';
const ARI = process.env.MOCK_ARI_URL ?? 'http://localhost:4020';
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
let fails = 0;
const check = (cond, label) => { console.log(`${cond ? 'OK  ' : 'FALHA'} ${label}`); if (!cond) fails++; };
async function http(method, path, body, token) {
  for (let i = 0; ; i++) {
    const r = await fetch(API + path, {
      method, headers: { ...(body ? { 'Content-Type': 'application/json' } : {}), ...(token ? { Authorization: `Bearer ${token}` } : {}) },
      body: body ? JSON.stringify(body) : undefined,
    });
    if (r.status === 429 && i < 4) { await sleep((Number(r.headers.get('retry-after')) || 15) * 1000 + 250); continue; }
    const text = await r.text();
    let data; try { data = JSON.parse(text); } catch { data = text; }
    return { status: r.status, data };
  }
}
const ctl = async (path, body) => (await fetch(ARI + '/control/' + path, { method: body ? 'POST' : 'GET', headers: { 'Content-Type': 'application/json' }, body: body ? JSON.stringify(body) : undefined })).json();

const A = (await http('POST', '/api/auth/login', { email: 'admin@teste.invalid', password: process.env.SEED_PASSWORD })).data.accessToken;
const stamp = Date.now().toString(36);
const other = await http('POST', '/api/auth/signup', { companyName: `Vizinha ${stamp}`, name: 'Dona', email: `dona-${stamp}@limites.local`, password: 'Outra@123456' });
const B = other.data.accessToken;
check(!!B, 'segunda empresa na mesma instalação');

const channel = (name, trunk, token) => http('POST', '/api/channels', { type: 'voice', name, settings: { trunk } }, token);
const mine = await channel(`Linha A ${stamp}`, { host: 'sip.limites-teste.com.br', username: 'a', allowedIps: ['203.0.113.64/28'] }, A);
check(mine.status === 201, 'tronco normal é aceito');
for (const [host, why] of [['127.0.0.1', 'o próprio servidor'], ['0.0.0.0', '"qualquer endereço"'], ['169.254.169.254', 'link-local'], ['::1', 'o próprio servidor (IPv6)']]) {
  check((await channel(`X ${host} ${stamp}`, { host }, A)).status === 400, `tronco apontando para ${why} é recusado`);
}
check((await channel(`Aberta ${stamp}`, { host: 'sip.x-teste.com.br', allowedIps: ['127.0.0.1'] }, A)).status === 400, 'IP de operadora não pode ser o próprio servidor');
check((await channel(`LAN ${stamp}`, { host: '192.168.50.10' }, A)).status === 400, 'instalação com várias empresas: rede local exige liberação do administrador do servidor');

const sameHost = await channel('Carona 1', { host: 'SIP.limites-teste.com.br' }, B);
check(sameHost.status === 400 && /outra empresa/.test(JSON.stringify(sameHost.data)), 'outra empresa não usa o mesmo servidor de operadora');
check((await channel('Carona 2', { host: '203.0.113.70' }, B)).status === 400, 'outra empresa não reivindica um IP da faixa alheia');
check((await channel('Carona 3', { host: 'sip.b-teste.com.br', allowedIps: ['203.0.113.65'] }, B)).status === 400, 'nem pela lista de IPs permitidos');
check((await channel('Própria', { host: '198.51.100.77' }, B)).status === 201, 'com endereço próprio, a outra empresa cadastra normalmente');
check((await channel(`Linha A2 ${stamp}`, { host: 'sip.limites-teste.com.br', username: 'a2' }, A)).status === 201, 'a mesma empresa pode ter duas linhas na mesma operadora');

// Mesmo número insistindo: depois do limite, a ligação nem entra na central.
const CH = mine.data.id;
const TRUNK = `t_${CH.replace(/-/g, '')}`;
const count = async () => (await db.query(`SELECT count(*)::int AS n FROM voice_calls WHERE "channelId" = $1`, [CH])).rows[0].n;
const call = async (from) => {
  const { chan } = await ctl('call', { trunk: TRUNK, from, exten: '1130000000', name: '' });
  await sleep(120);
  const inside = (await ctl('state')).channels.some((c) => c.id === chan);
  if (inside) { await ctl('hangup', { chan }); await sleep(80); }
};
for (let i = 0; i < 30; i++) await call('5511955554444');
await sleep(400);
const after30 = await count();
check(after30 === 30, `30 ligações do mesmo número entram (${after30})`);
await call('5511955554444');
await sleep(300);
check((await count()) === 30, 'a 31ª em menos de 10 minutos é recusada');
await call('5511955553333');
await sleep(300);
check((await count()) === 31, 'outro número continua ligando normalmente');

await db.end();
if (fails) { console.error(`\n${fails} verificação(ões) falharam`); process.exit(1); }
console.log('\nTodos os testes de tronco e limite de chamadas passaram');
process.exit(0);
