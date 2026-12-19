// Pesquisa de satisfação (CSAT) e assistente de IA configurável por canal.
// A API precisa rodar com: ANTHROPIC_BASE_URL=http://localhost:4010 AI_ALLOWED_PRIVATE_HOSTS=localhost
import { createRequire } from 'node:module';
import { aiCalls, startMock } from './mock-servers.mjs';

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
async function http(method, path, body, token) {
  const headers = token ? { Authorization: `Bearer ${token}` } : {};
  if (body !== undefined && body !== null) headers['Content-Type'] = 'application/json';
  const r = await fetchRL(API + path, { method, headers, body: body == null ? undefined : JSON.stringify(body) });
  const t = await r.text(); let data; try { data = JSON.parse(t); } catch { data = t; }
  return { status: r.status, data };
}
async function until(fn, ms = 6000) {
  const end = Date.now() + ms;
  for (;;) { const v = await fn(); if (v || Date.now() > end) return v; await sleep(150); }
}

const mock = await startMock(4010);
const db = new Client({ connectionString: process.env.DATABASE_URL });
await db.connect();
const login = async (email) => (await http('POST', '/api/auth/login', { email, password: process.env.SEED_PASSWORD })).data.accessToken;
const T = await login('admin@teste.invalid');
const ANA = await login('ana@teste.invalid');
const depts = (await http('GET', '/api/departments', null, T)).data;
const comercial = depts.find((d) => d.name === 'Comercial');
const site = (await http('GET', '/api/channels', null, T)).data.find((c) => c.type === 'webchat');
const lastSystem = () => (aiCalls.at(-1)?.body.system ?? []).map((x) => x.text).join('\n');

// IA da empresa ligada, com um artigo na base
const aiBase = { enabled: true, provider: 'anthropic', model: 'claude-opus-5-5', assistantName: 'Lia', instructions: 'Seja simpática.', autoClassify: false, autoSummary: false, maskSensitive: true, monthlyTokenLimit: 0 };
check((await http('PUT', '/api/settings/ai', { ...aiBase, apiKey: 'sk-ant-teste' }, T)).status === 200, 'IA da empresa configurada');
await http('POST', '/api/knowledge', { title: 'Prazo de entrega', content: 'A entrega leva 5 dias úteis para todo o Brasil. O frete é grátis acima de R$ 200.', active: true }, T);

// ================= IA por canal =================
const bad = await http('POST', '/api/channels', { type: 'webchat', name: 'X', settings: { ai: { mode: 'qualquer' } } }, T);
check(bad.status === 400, 'IA do canal: modo inválido recusado');
const bad2 = await http('POST', '/api/channels', { type: 'webchat', name: 'X', settings: { ai: { mode: 'custom', model: 'modelo com espaço' } } }, T);
check(bad2.status === 400, 'IA do canal: modelo inválido recusado');
const bad3 = await http('POST', '/api/channels', { type: 'webchat', name: 'X', settings: { ai: { mode: 'custom', maxTurns: 99 } } }, T);
check(bad3.status === 400, 'IA do canal: limite de respostas fora da faixa recusado');

const lojaRes = await http('POST', '/api/channels', {
  type: 'webchat', name: 'Loja Online',
  settings: {
    departmentMenu: false, defaultDepartmentId: comercial.id,
    ai: { mode: 'custom', assistantName: 'Bia', instructions: 'Fale só sobre a loja online.', autoReply: true, welcome: 'Oi! Eu sou a Bia, assistente da loja.', maxTurns: 5, copilot: false },
  },
}, T);
check(lojaRes.status === 201 && lojaRes.data.settings.ai.assistantName === 'Bia', 'canal criado com assistente próprio (Bia)');
const loja = lojaRes.data;
check((await http('PATCH', `/api/channels/${loja.id}`, { settings: { ai: { mode: 'custom' } } }, ANA)).status === 403, 'IA do canal: atendente não altera');

// O canal padrão com a IA desligada
await http('PATCH', `/api/channels/${site.id}`, { settings: { ai: { mode: 'off' } } }, T);
const stOff = (await http('GET', `/api/ai/status?channelId=${site.id}`, null, ANA)).data;
check(stOff.enabled === false && stOff.copilot === false, 'IA desligada só no canal "Site": painel esconde a IA nele');
const stLoja = (await http('GET', `/api/ai/status?channelId=${loja.id}`, null, ANA)).data;
check(stLoja.enabled === true && stLoja.copilot === false, 'canal "Loja": IA ligada, copiloto desligado');
const stAll = (await http('GET', '/api/ai/status', null, ANA)).data;
check(stAll.enabled === true && stAll.copilot === true, 'sem canal: vale a configuração da empresa');

// Teste do assistente como configurado no canal
const pg = await http('POST', '/api/ai/test', { question: 'Qual o prazo de entrega?', channelId: loja.id }, T);
check(pg.status === 200 && lastSystem().includes('"Bia"') && lastSystem().includes('Fale só sobre a loja online.') && lastSystem().includes('Seja simpática.'),
  'teste do canal: usa o nome e as orientações do canal somadas às da empresa');

// Visitante no canal da loja: a Bia atende primeiro, sem fluxo
const sess = (await http('POST', `/api/public/webchat/${loja.publicKey}/session`, { name: 'Paula Visitante', email: 'paula@example.com' })).data;
await http('POST', '/api/public/webchat/messages', { body: 'Qual o prazo de entrega?' }, sess.token);
const hist1 = await until(async () => { const h = (await http('GET', '/api/public/webchat/messages', null, sess.token)).data.messages; return h.some((m) => m.body?.includes('5 dias úteis')) && h; });
check(!!hist1 && hist1.some((m) => m.body === 'Oi! Eu sou a Bia, assistente da loja.'), 'assistente do canal: boas-vindas próprias');
check(!!hist1 && hist1.some((m) => m.body?.includes('5 dias úteis')), 'assistente do canal: respondeu pela base de conhecimento');
check(lastSystem().includes('"Bia"'), 'assistente do canal: atende com o nome do canal');
let conv = (await db.query(`SELECT c.* FROM conversations c JOIN contacts ct ON ct.id = c."contactId" WHERE ct.email = 'paula@example.com'`)).rows[0];
check(conv?.status === 'bot', 'assistente do canal: conversa segue com o robô');

// Modelo próprio do canal
await http('PATCH', `/api/channels/${loja.id}`, { settings: { ai: { ...loja.settings.ai, model: 'claude-sonnet-5-5' } } }, T);
await http('POST', '/api/public/webchat/messages', { body: 'E o frete?' }, sess.token);
await until(async () => aiCalls.at(-1)?.body.model === 'claude-sonnet-5-5');
check(aiCalls.at(-1)?.body.model === 'claude-sonnet-5-5', 'assistente do canal: usa o modelo escolhido no canal');

// Pede humano: vai para a fila do setor padrão do canal
await http('POST', '/api/public/webchat/messages', { body: 'Quero falar com um atendente' }, sess.token);
conv = await until(async () => (await db.query('SELECT * FROM conversations WHERE id = $1', [conv.id])).rows.find((c) => c.status === 'queued'));
check(conv?.departmentId === comercial.id, 'assistente do canal: passou para humano no setor padrão');

// Já disse com quem quer falar: vai direto para esse setor, sem o menu perguntar de novo
await http('PATCH', `/api/channels/${loja.id}`, { settings: { departmentMenu: true } }, T);
const sDep = (await http('POST', `/api/public/webchat/${loja.publicKey}/session`, { name: 'Nina Setor', email: 'nina@example.com' })).data;
await http('POST', '/api/public/webchat/messages', { body: 'Quero falar com uma pessoa do financeiro' }, sDep.token);
const cDep = await until(async () => (await db.query(`SELECT c.*, d.name AS dep FROM conversations c JOIN contacts ct ON ct.id = c."contactId" LEFT JOIN departments d ON d.id = c."departmentId" WHERE ct.email = 'nina@example.com'`)).rows.find((c) => c.status !== 'bot'));
check(cDep?.dep === 'Financeiro', 'assistente do canal: passou direto para o setor pedido pelo cliente');
const hDep = (await http('GET', '/api/public/webchat/messages', null, sDep.token)).data.messages;
check(!hDep.some((m) => m.body?.includes('Digite o número do setor')), 'assistente do canal: não repete o menu quando o setor está claro');
const sAmb = (await http('POST', `/api/public/webchat/${loja.publicKey}/session`, { name: 'Ivo Menu', email: 'ivo@example.com' })).data;
await http('POST', '/api/public/webchat/messages', { body: 'Quero falar com uma pessoa' }, sAmb.token);
const cAmb = await until(async () => (await db.query(`SELECT c.* FROM conversations c JOIN contacts ct ON ct.id = c."contactId" WHERE ct.email = 'ivo@example.com'`)).rows.find((c) => c.status === 'queued'));
check(cAmb?.departmentId === comercial.id, 'assistente do canal: setor não ficou claro, vai para o setor padrão e não para o menu');
check(!(await http('GET', '/api/public/webchat/messages', null, sAmb.token)).data.messages.some((m) => m.body?.includes('Digite o número do setor')), 'assistente do canal: o menu de setores não aparece');
const sRec = (await http('POST', `/api/public/webchat/${loja.publicKey}/session`, { name: 'Rita Falha', email: 'rita@example.com' })).data;
await http('POST', '/api/public/webchat/messages', { body: 'RECUSE_TESTE preciso de ajuda' }, sRec.token);
const cRec = await until(async () => (await db.query(`SELECT c.* FROM conversations c JOIN contacts ct ON ct.id = c."contactId" WHERE ct.email = 'rita@example.com'`)).rows.find((c) => c.status === 'queued'));
check(cRec?.departmentId === comercial.id, 'IA falhou: o cliente vai para a fila de um atendente, não para o menu');
check(!(await http('GET', '/api/public/webchat/messages', null, sRec.token)).data.messages.some((m) => m.body?.includes('Digite o número do setor')), 'IA falhou: nenhum menu de setores');
await http('PATCH', `/api/channels/${loja.id}`, { settings: { departmentMenu: false } }, T);

check(lastSystem().includes('Agora é horário de atendimento') && lastSystem().includes('NA MESMA RESPOSTA'), 'assistente do canal: em horário de atendimento, orientado a ir direto para a fila');

// Sem mensagens repetidas: um "oi" recebe só a boas-vindas; o encaminhamento tem um único aviso
const sOi = (await http('POST', `/api/public/webchat/${loja.publicKey}/session`, { name: 'Otto Oi', email: 'otto@example.com' })).data;
const callsOi = aiCalls.length;
await http('POST', '/api/public/webchat/messages', { body: 'Oi' }, sOi.token);
await sleep(1000);
const botsOi = (await http('GET', '/api/public/webchat/messages', null, sOi.token)).data.messages.filter((m) => m.senderType === 'bot' || m.direction === 'out');
check(botsOi.length === 1 && aiCalls.length === callsOi, 'sem repetição: um "oi" recebe só a boas-vindas, sem 2ª saudação da IA');
await http('POST', '/api/public/webchat/messages', { body: 'Quero falar com um atendente' }, sOi.token);
await until(async () => (await db.query(`SELECT c.* FROM conversations c JOIN contacts ct ON ct.id = c."contactId" WHERE ct.email = 'otto@example.com'`)).rows.find((c) => c.status !== 'bot'));
const hOi = (await http('GET', '/api/public/webchat/messages', null, sOi.token)).data.messages.map((m) => m.body ?? '');
check(hOi.filter((t) => /encaminhamos|vou chamar|vou transferir/i.test(t)).length === 1, 'sem repetição: o encaminhamento tem um único aviso ao cliente');

// A IA diz que vai chamar um atendente mas marca "answer": vale o que ela disse ao cliente
const sPro = (await http('POST', `/api/public/webchat/${loja.publicKey}/session`, { name: 'Paulo Promessa', email: 'paulo@example.com' })).data;
await http('POST', '/api/public/webchat/messages', { body: 'PROMETE_TESTE agendar visita' }, sPro.token);
const cPro = await until(async () => (await db.query(`SELECT c.* FROM conversations c JOIN contacts ct ON ct.id = c."contactId" WHERE ct.email = 'paulo@example.com'`)).rows.find((c) => c.status === 'queued'));
check(!!cPro, 'IA prometeu chamar um atendente: a conversa vai para a fila mesmo assim');
const sOf = (await http('POST', `/api/public/webchat/${loja.publicKey}/session`, { name: 'Olga Oferta', email: 'olga@example.com' })).data;
await http('POST', '/api/public/webchat/messages', { body: 'OFERECE_TESTE dúvida' }, sOf.token);
await sleep(1200);
const cOf = (await db.query(`SELECT c.* FROM conversations c JOIN contacts ct ON ct.id = c."contactId" WHERE ct.email = 'olga@example.com'`)).rows[0];
check(cOf?.status === 'bot', 'IA só ofereceu um atendente: a conversa continua com ela');

// Copiloto desligado neste canal
await http('POST', `/api/conversations/${conv.id}/accept`, null, ANA);
const sug = await http('POST', `/api/conversations/${conv.id}/ai/suggest`, null, ANA);
check(sug.status >= 400 && sug.status < 500, 'copiloto desligado no canal: sugestão recusada');

// No canal com a IA desligada, o assistente do fluxo/menu não chama a IA
const before = aiCalls.length;
const s2 = (await http('POST', `/api/public/webchat/${site.publicKey}/session`, { name: 'Rui Site', email: 'rui@example.com' })).data;
await http('POST', '/api/public/webchat/messages', { body: 'Olá' }, s2.token);
await sleep(800);
check(aiCalls.length === before, 'canal com IA desligada: nenhuma chamada à IA');

// ================= Pesquisa de satisfação =================
const c0 = await http('GET', '/api/settings/csat', null, T);
check(c0.status === 200 && c0.data.enabled === false && c0.data.validHours === 24, 'pesquisa: desligada por padrão');
const csatCfg = { ...c0.data, enabled: true };
check((await http('PUT', '/api/settings/csat', csatCfg, ANA)).status === 403, 'pesquisa: atendente não configura');
check((await http('PUT', '/api/settings/csat', { ...csatCfg, validHours: 0 }, T)).status === 400, 'pesquisa: prazo inválido recusado');
check((await http('PUT', '/api/settings/csat', { ...csatCfg, question: '' }, T)).status === 400, 'pesquisa: pergunta vazia recusada');
check((await http('PUT', '/api/settings/csat', csatCfg, T)).status === 200, 'pesquisa: ligada');

// Ana responde e finaliza o atendimento da Paula: a pergunta vai para o cliente
await http('POST', `/api/conversations/${conv.id}/messages`, { body: 'Olá Paula, sou a Ana. Como posso ajudar?' }, ANA);
await http('POST', `/api/conversations/${conv.id}/close`, null, ANA);
const asked = await until(async () => (await http('GET', '/api/public/webchat/messages', null, sess.token)).data.messages.some((m) => m.body === csatCfg.question));
check(asked, 'pesquisa: pergunta enviada ao cliente ao finalizar');
const visitorConvs = async (email) => Number((await db.query(`SELECT COUNT(*) n FROM conversations c JOIN contacts ct ON ct.id = c."contactId" WHERE ct.email = $1`, [email])).rows[0].n);

// Nota baixa: pede comentário
await http('POST', '/api/public/webchat/messages', { body: '2' }, sess.token);
check(await until(async () => (await http('GET', '/api/public/webchat/messages', null, sess.token)).data.messages.some((m) => m.body === csatCfg.commentQuestion)), 'pesquisa: nota baixa pede comentário');
await http('POST', '/api/public/webchat/messages', { body: 'Demorou para responder' }, sess.token);
check(await until(async () => (await http('GET', '/api/public/webchat/messages', null, sess.token)).data.messages.some((m) => m.body === csatCfg.thanks)), 'pesquisa: agradece depois do comentário');
check(await visitorConvs('paula@example.com') === 1, 'pesquisa: respostas não abrem um novo atendimento');
const [row] = (await db.query('SELECT "csatScore", "csatComment", "csatStep" FROM conversations WHERE id = $1', [conv.id])).rows;
check(row.csatScore === 2 && row.csatStep === null, 'pesquisa: nota gravada na conversa');
check(row.csatComment && !row.csatComment.includes('Demorou'), 'pesquisa: comentário cifrado no banco');
const view = (await http('GET', `/api/conversations/${conv.id}`, null, T)).data;
check(view.csat?.score === 2 && view.csat?.comment === 'Demorou para responder', 'pesquisa: nota e comentário aparecem no atendimento');

// Depois da pesquisa, uma nova mensagem abre um atendimento novo
await http('POST', '/api/public/webchat/messages', { body: 'Oi, voltei' }, sess.token);
check(await until(async () => (await visitorConvs('paula@example.com')) === 2), 'pesquisa respondida: nova mensagem abre novo atendimento');

// Segundo cliente: nota alta com comentário na mesma mensagem
const s3 = (await http('POST', `/api/public/webchat/${site.publicKey}/session`, { name: 'Lu Cliente', email: 'lu@example.com' })).data;
await http('POST', '/api/public/webchat/messages', { body: 'Oi' }, s3.token);
const conv3 = await until(async () => (await db.query(`SELECT c.* FROM conversations c JOIN contacts ct ON ct.id = c."contactId" WHERE ct.email = 'lu@example.com'`)).rows[0]);
await db.query(`UPDATE conversations SET status = 'queued', "departmentId" = $2, "queuedAt" = now(), "botState" = NULL WHERE id = $1`, [conv3.id, comercial.id]);
await http('POST', `/api/conversations/${conv3.id}/accept`, null, ANA);
await http('POST', `/api/conversations/${conv3.id}/close`, null, ANA);
await until(async () => (await http('GET', '/api/public/webchat/messages', null, s3.token)).data.messages.some((m) => m.body === csatCfg.question));
await http('POST', '/api/public/webchat/messages', { body: 'Nota 5 - muito bom!' }, s3.token);
check(await until(async () => (await db.query('SELECT "csatScore" FROM conversations WHERE id = $1', [conv3.id])).rows[0].csatScore === 5), 'pesquisa: "Nota 5 - muito bom!" vira nota 5');
check((await http('GET', `/api/conversations/${conv3.id}`, null, T)).data.csat?.comment === 'muito bom!', 'pesquisa: comentário junto com a nota');

// Terceiro: responde algo que não é nota → abre atendimento novo, sem gravar nota
const s4 = (await http('POST', `/api/public/webchat/${site.publicKey}/session`, { name: 'Zé Cliente', email: 'ze@example.com' })).data;
await http('POST', '/api/public/webchat/messages', { body: 'Oi' }, s4.token);
const conv4 = await until(async () => (await db.query(`SELECT c.* FROM conversations c JOIN contacts ct ON ct.id = c."contactId" WHERE ct.email = 'ze@example.com'`)).rows[0]);
await db.query(`UPDATE conversations SET status = 'queued', "departmentId" = $2, "queuedAt" = now(), "botState" = NULL WHERE id = $1`, [conv4.id, comercial.id]);
await http('POST', `/api/conversations/${conv4.id}/accept`, null, ANA);
await http('POST', `/api/conversations/${conv4.id}/close`, null, ANA);
await until(async () => (await http('GET', '/api/public/webchat/messages', null, s4.token)).data.messages.some((m) => m.body === csatCfg.question));
await http('POST', '/api/public/webchat/messages', { body: 'Preciso de outra coisa' }, s4.token);
check(await until(async () => (await visitorConvs('ze@example.com')) === 2), 'pesquisa: resposta que não é nota abre novo atendimento');
const [r4] = (await db.query('SELECT "csatScore", "csatStep" FROM conversations WHERE id = $1', [conv4.id])).rows;
check(r4.csatScore === null && r4.csatStep === null, 'pesquisa: sem nota, pesquisa encerrada');

// Pesquisa vencida não captura a mensagem
const s5 = (await http('POST', `/api/public/webchat/${site.publicKey}/session`, { name: 'Vera Cliente', email: 'vera@example.com' })).data;
await http('POST', '/api/public/webchat/messages', { body: 'Oi' }, s5.token);
const conv5 = await until(async () => (await db.query(`SELECT c.* FROM conversations c JOIN contacts ct ON ct.id = c."contactId" WHERE ct.email = 'vera@example.com'`)).rows[0]);
await db.query(`UPDATE conversations SET status = 'queued', "departmentId" = $2, "queuedAt" = now(), "botState" = NULL WHERE id = $1`, [conv5.id, comercial.id]);
await http('POST', `/api/conversations/${conv5.id}/accept`, null, ANA);
await http('POST', `/api/conversations/${conv5.id}/close`, null, ANA);
await db.query(`UPDATE conversations SET "csatAskedAt" = now() - interval '25 hours' WHERE id = $1`, [conv5.id]);
await http('POST', '/api/public/webchat/messages', { body: '5' }, s5.token);
check(await until(async () => (await visitorConvs('vera@example.com')) === 2), 'pesquisa vencida (mais de 24 h): "5" abre novo atendimento');
check((await db.query('SELECT "csatScore" FROM conversations WHERE id = $1', [conv5.id])).rows[0].csatScore === null, 'pesquisa vencida: nota não gravada');

// Pesquisa desligada: não pergunta
await http('PUT', '/api/settings/csat', { ...csatCfg, enabled: false }, T);
const s6 = (await http('POST', `/api/public/webchat/${site.publicKey}/session`, { name: 'Ivo Cliente', email: 'ivo@example.com' })).data;
await http('POST', '/api/public/webchat/messages', { body: 'Oi' }, s6.token);
const conv6 = await until(async () => (await db.query(`SELECT c.* FROM conversations c JOIN contacts ct ON ct.id = c."contactId" WHERE ct.email = 'ivo@example.com'`)).rows[0]);
await db.query(`UPDATE conversations SET status = 'queued', "departmentId" = $2, "queuedAt" = now(), "botState" = NULL WHERE id = $1`, [conv6.id, comercial.id]);
await http('POST', `/api/conversations/${conv6.id}/accept`, null, ANA);
await http('POST', `/api/conversations/${conv6.id}/close`, null, ANA);
await sleep(500);
check(!(await http('GET', '/api/public/webchat/messages', null, s6.token)).data.messages.some((m) => m.body === csatCfg.question), 'pesquisa desligada: não pergunta');

// ================= Painel =================
check((await http('GET', '/api/dashboard/csat', null, ANA)).status === 403, 'painel da pesquisa: atendente não acessa');
const d = (await http('GET', '/api/dashboard/csat?days=30', null, T)).data;
check(d.answered === 2 && d.avg === 3.5 && d.asked === 4 && d.satisfaction === 50 && d.detractors === 1, 'painel: respostas, média, % satisfeitos e detratores');
check(d.distribution.find((x) => x.score === 2).n === 1 && d.distribution.find((x) => x.score === 5).n === 1, 'painel: distribuição das notas');
check(d.byAgent.length === 1 && d.byAgent[0].name.startsWith('Ana') && d.byAgent[0].avg === 3.5, 'painel: média por atendente');
check(d.byChannel.length === 2 && d.byChannel.some((c) => c.name === 'Loja Online' && c.avg === 2), 'painel: média por canal');

// Isolamento: outra empresa não vê
const other = await http('POST', '/api/auth/signup', { companyName: 'Outra CSAT', name: 'Dona', email: `dona-csat-${Date.now()}@example.com`, password: 'Outra@123456789' });
const OT = other.data.accessToken;
if (OT) {
  check((await http('GET', '/api/dashboard/csat', null, OT)).data.answered === 0, 'isolamento: outra empresa não vê as notas');
  const st = await http('GET', `/api/ai/status?channelId=${loja.id}`, null, OT);
  check(st.status === 200 && st.data.enabled === false, 'isolamento: canal de outra empresa é ignorado (vale a config. dela)');
}

await db.end();
mock.close();
console.log(fails ? `\n${fails} FALHA(S)` : '\nTudo certo.');
process.exit(fails ? 1 : 0);
