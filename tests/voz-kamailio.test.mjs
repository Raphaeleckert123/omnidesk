// PABX com Kamailio na frente (VOIP_SIP_PROXY): configuração gerada para o Asterisk e senha temporária dos ramais.
// Precisa da API com VOIP_SIP_PROXY=127.0.0.1 e VOIP_KAMAILIO_SECRET (tests/ci.sh sobe assim, com o Asterisk falso).
import { createHmac } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';

const API = process.env.API_URL ?? 'http://localhost:3001';
const CONF = join(process.env.VOIP_CONFIG_DIR, 'pjsip_omnidesk.conf');
const SECRET = process.env.VOIP_KAMAILIO_SECRET;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
let fails = 0;
const check = (cond, label) => { console.log(`${cond ? 'OK  ' : 'FALHA'} ${label}`); if (!cond) fails++; };
async function http(method, path, body, token) {
  const r = await fetch(API + path, { method, headers: { ...(body ? { 'Content-Type': 'application/json' } : {}), ...(token ? { Authorization: `Bearer ${token}` } : {}) }, body: body ? JSON.stringify(body) : undefined });
  const t = await r.text(); let data; try { data = JSON.parse(t); } catch { data = t; }
  return { status: r.status, data };
}
const login = async (email) => (await http('POST', '/api/auth/login', { email, password: process.env.SEED_PASSWORD })).data;
async function until(fn, ms = 8000) { const t0 = Date.now(); let v; while (Date.now() - t0 < ms) { v = await fn(); if (v) return v; await sleep(100); } return v; }
const read = () => { try { return readFileSync(CONF, 'utf8'); } catch { return ''; } };

const admin = await login('admin@teste.invalid');
const ana = await login('ana@teste.invalid');
await until(async () => (await http('GET', '/api/voice/me', null, admin.accessToken)).data.connected, 20000);

const ch = await http('POST', '/api/channels', {
  type: 'voice', name: 'Telefone Kamailio',
  settings: { trunk: { host: '203.0.113.5', username: 'conta01', register: true, transport: 'tls', srtp: true, allowedIps: ['198.51.100.0/24', '192.0.2.7'] } },
  secrets: { sipPassword: 'SenhaKamailio.1' },
}, admin.accessToken);
check(ch.status === 201, 'canal de voz criado com Kamailio na frente');
const TRUNK = `t_${ch.data.id.replace(/-/g, '')}`;
const conf = await until(() => { const c = read(); return c.includes(`[${TRUNK}]`) ? c : ''; });
const section = (name, type) => (conf.split(/\n(?=\[)/).find((s) => s.startsWith(`[${name}]`) && s.includes(`type=${type}`)) ?? '');

const trunk = section(TRUNK, 'endpoint');
check(trunk.includes('outbound_proxy=sip:127.0.0.1\\;lr'), 'tronco sai pelo Kamailio (outbound_proxy)');
check(trunk.includes('transport=transport-udp') && section(TRUNK, 'aor').includes('contact=sip:203.0.113.5:5061\\;transport=tls'), 'Asterisk fala UDP com o Kamailio; o Kamailio leva até a operadora por TLS');
check(trunk.includes('media_encryption=sdes'), 'áudio criptografado (SRTP) com a operadora continua ligado');
check(section(`${TRUNK}-reg`, 'registration').includes('outbound_proxy=sip:127.0.0.1\\;lr'), 'registro na operadora também sai pelo Kamailio');
check(conf.includes('match_header=X-OmniDesk-Src: 203.0.113.5'), 'operadora reconhecida pelo IP real que o Kamailio informa');
check(conf.includes('match_header=X-OmniDesk-Src: 192.0.2.7'), 'IP extra da operadora reconhecido');
check(conf.includes('match_header=X-OmniDesk-Src: /^198\\.51\\.100\\.[0-9]{1,3}$/'), 'faixa /24 da operadora vira expressão exata');
check(!/^match=/m.test(conf), 'sem reconhecimento por IP de origem (tudo chega do Kamailio)');
const acl = section('omnidesk-acl', 'acl');
check(acl.includes('permit=127.0.0.1') && !acl.includes('203.0.113.5') && !acl.includes('198.51.100') && !acl.includes('172.16.'), 'ACL: só o Kamailio fala SIP com o Asterisk');
const operators = readFileSync(join(process.env.VOIP_CONFIG_DIR, '..', 'allow', 'operadoras.txt'), 'utf8').split('\n');
check(operators.includes('203.0.113.5') && operators.includes('198.51.100.0/24'), 'lista de operadoras para o firewall não banir');
check(read().includes('allow_transfer=no') && read().includes('rtp_timeout=120'), 'sem transferência por SIP e ligação muda cai sozinha');
const kam = section('kamailio', 'endpoint');
check(kam.includes('webrtc=yes') && kam.includes('context=omnidesk-agentes') && section('kamailio', 'aor').includes('contact=sip:127.0.0.1'), 'ponto "kamailio" para chamar os ramais (WebRTC)');
check(!conf.includes(`[a_${ana.user.id.replace(/-/g, '')}]`), 'ramais não ficam mais no Asterisk (registram no Kamailio)');

const sp = await http('GET', '/api/voice/softphone', null, ana.accessToken);
const [exp, user] = String(sp.data.authorizationUser).split(':');
check(sp.status === 200 && user === `a_${ana.user.id.replace(/-/g, '')}` && sp.data.username === user, 'softphone recebe usuário temporário do próprio ramal');
check(Number(exp) > Date.now() / 1000 + 3600, 'senha temporária vale por horas, não para sempre');
check(sp.data.password === createHmac('sha1', SECRET).update(sp.data.authorizationUser).digest('base64'), 'senha assinada com o segredo do Kamailio');
const sp2 = await http('GET', '/api/voice/softphone', null, (await login('bruno@teste.invalid')).accessToken);
check(sp2.data.authorizationUser !== sp.data.authorizationUser && sp2.data.password !== sp.data.password, 'cada atendente recebe a sua');

console.log(fails ? `\n${fails} falha(s) no PABX com Kamailio` : '\nPABX com Kamailio: todos os testes passaram');
process.exit(fails ? 1 : 0);
