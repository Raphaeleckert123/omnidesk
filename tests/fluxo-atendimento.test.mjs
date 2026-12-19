import { io } from 'socket.io-client';
const API = process.env.API_URL ?? 'http://localhost:3001';

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
let fails = 0;
const check = (cond, label) => { console.log(`${cond ? 'OK  ' : 'FALHA'} ${label}`); if (!cond) fails++; };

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
async function http(method, path, body, token) {
  const r = await fetchRL(API + path, { method, headers: { 'Content-Type': 'application/json', ...(token ? { Authorization: `Bearer ${token}` } : {}) }, body: body ? JSON.stringify(body) : undefined });
  const text = await r.text();
  let data; try { data = JSON.parse(text); } catch { data = text; }
  return { status: r.status, data, headers: r.headers };
}

// Login dos atendentes
const adminLogin = (await http('POST', '/api/auth/login', { email: 'admin@teste.invalid', password: process.env.SEED_PASSWORD })).data;
const KEY = (await http('GET', '/api/channels', null, adminLogin.accessToken)).data.find((c) => c.type === 'webchat').publicKey;
const ana = (await http('POST', '/api/auth/login', { email: 'ana@teste.invalid', password: process.env.SEED_PASSWORD })).data;
check(!!ana.accessToken, 'login da Ana');
const bruno = (await http('POST', '/api/auth/login', { email: 'bruno@teste.invalid', password: process.env.SEED_PASSWORD })).data;
const sup = (await http('POST', '/api/auth/login', { email: 'supervisor@teste.invalid', password: process.env.SEED_PASSWORD })).data;
const bad = await http('POST', '/api/auth/login', { email: 'ana@teste.invalid', password: 'errada' });
check(bad.status === 401, 'senha errada recusada');
check((await http('GET', '/api/conversations?view=mine')).status === 401, 'rota protegida sem token');

// Ana conecta no painel
const anaEvents = [];
const anaSock = io(API + '/agents', { auth: { token: ana.accessToken }, transports: ['websocket'] });
anaSock.onAny((ev, p) => anaEvents.push([ev, p]));
await new Promise((r) => anaSock.on('connect', r));
await sleep(300);

// Visitante abre o webchat
const sess = (await http('POST', `/api/public/webchat/${KEY}/session`, { name: 'Carlos Cliente', email: 'carlos@example.com' })).data;
check(!!sess.token, 'sessão do visitante criada');
const visEvents = [];
const visSock = io(API + '/webchat', { auth: { token: sess.token }, transports: ['websocket'] });
visSock.on('message', (m) => visEvents.push(m));
await new Promise((r) => visSock.on('connect', r));

await http('POST', '/api/public/webchat/messages', { body: 'Oi, quero comprar' }, sess.token);
await sleep(400);
check(visEvents.some((m) => m.senderType === 'bot' && m.body.includes('1 - Comercial')), 'bot enviou menu de setores');
await http('POST', '/api/public/webchat/messages', { body: '9' }, sess.token);
await sleep(300);
check(visEvents.some((m) => m.body.startsWith('Opção inválida')), 'opção inválida tratada');
await http('POST', '/api/public/webchat/messages', { body: '1' }, sess.token);
await sleep(800);
check(visEvents.some((m) => m.body.includes('atendido(a) por Ana')), 'distribuído automaticamente para Ana');

const mine = (await http('GET', '/api/conversations?view=mine', null, ana.accessToken)).data;
check(mine.length === 1 && mine[0].department.name === 'Comercial', 'conversa aparece em "Meus atendimentos" da Ana');
const conv = mine[0];
check(anaEvents.some(([ev, p]) => ev === 'conversation' && p.id === conv.id && p.status === 'open'), 'Ana recebeu evento em tempo real');

// Isolamento: Bruno não está no setor Comercial nem é responsável
check((await http('GET', `/api/conversations/${conv.id}`, null, bruno.accessToken)).status === 404, 'Bruno não acessa conversa de outro setor');
check((await http('POST', `/api/conversations/${conv.id}/messages`, { body: 'x' }, bruno.accessToken)).status === 404, 'Bruno não envia mensagem nela');

// Ana responde
await http('POST', `/api/conversations/${conv.id}/messages`, { body: 'Olá Carlos! <script>alert(1)</script>' }, ana.accessToken);
await http('POST', `/api/conversations/${conv.id}/messages`, { body: 'nota só para equipe', internal: true }, ana.accessToken);
await sleep(300);
check(visEvents.some((m) => m.senderType === 'agent' && m.senderName === 'Ana Atendente'), 'visitante recebeu resposta da Ana');
check(!visEvents.some((m) => m.body.includes('nota só para equipe')), 'nota interna NÃO chegou ao visitante');
const hist = (await http('GET', '/api/public/webchat/messages', null, sess.token)).data;
check(!hist.messages.some((m) => m.body.includes('nota só para equipe') || m.senderType === 'system'), 'histórico do visitante sem notas internas');

// Transferência para o Bruno (setor Suporte)
const depts = (await http('GET', '/api/departments', null, ana.accessToken)).data;
const suporte = depts.find((d) => d.name.startsWith('Suporte'));
const brunoId = (await http('GET', '/api/users', null, ana.accessToken)).data.find((u) => u.name.startsWith('Bruno')).id;
const tr = await http('POST', `/api/conversations/${conv.id}/transfer`, { departmentId: suporte.id, userId: brunoId, note: 'cliente com dúvida técnica' }, ana.accessToken);
check(tr.status === 201 && tr.data.assignedUser.name === 'Bruno Atendente', 'transferido para Bruno no Suporte');
check((await http('GET', `/api/conversations/${conv.id}`, null, ana.accessToken)).status === 404, 'Ana perde acesso após transferir');
check((await http('POST', `/api/conversations/${conv.id}/messages`, { body: 'Oi, aqui é o Bruno' }, bruno.accessToken)).status === 201, 'Bruno responde');

// Supervisor vê tudo e o painel
const dash = (await http('GET', '/api/dashboard', null, sup.accessToken)).data;
check(dash.totals.open >= 1, `dashboard: ${JSON.stringify(dash.totals)}`);
check((await http('GET', '/api/dashboard', null, ana.accessToken)).status === 403, 'atendente não acessa dashboard');
check((await http('POST', '/api/users', { name: 'x', email: 'x@x.com', password: 'Abcdefgh12', role: 'admin' }, sup.accessToken)).status === 403, 'supervisor não cria usuário');

// Finalizar
const cl = await http('POST', `/api/conversations/${conv.id}/close`, null, bruno.accessToken);
check(cl.data.status === 'closed', 'atendimento finalizado');
await sleep(300);
check(visEvents.some((m) => m.body.startsWith('Atendimento finalizado')), 'visitante avisado do encerramento');

// Nova mensagem do visitante abre novo atendimento (menu de novo)
await http('POST', '/api/public/webchat/messages', { body: 'Esqueci uma coisa' }, sess.token);
await sleep(300);
const all = (await http('GET', '/api/conversations?view=all', null, sup.accessToken)).data;
check(all.some((c) => c.contact.name === 'Carlos Cliente' && c.status === 'bot' && c.id !== conv.id), 'nova mensagem após finalizar abre novo atendimento');

// Validação de entrada
check((await http('POST', '/api/public/webchat/messages', { body: 'a'.repeat(5000) }, sess.token)).status === 400, 'mensagem longa demais recusada');
check((await http('POST', '/api/public/webchat/messages', { body: 'x', hack: 1 }, sess.token)).status === 400, 'campos extras recusados');
check((await http('GET', '/api/public/webchat/messages', null, ana.accessToken)).status === 401, 'token de atendente não vale como visitante');
check((await http('GET', '/api/conversations?view=mine', null, sess.token)).status === 401, 'token de visitante não vale no painel');

anaSock.close(); visSock.close();
console.log(fails ? `\n${fails} FALHA(S)` : '\nTodos os testes passaram');
process.exit(fails ? 1 : 0);
