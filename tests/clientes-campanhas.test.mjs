// Cadastro de clientes, reconhecimento (telefone e documento), etiquetas e campanhas de template do WhatsApp.
// A API precisa rodar com: WHATSAPP_GRAPH_URL=http://localhost:4010 CAMPAIGN_TICK_MS=500
import { createHmac } from 'node:crypto';
import { createRequire } from 'node:module';
import { calls, startMock } from './mock-servers.mjs';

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
async function http(method, path, body, token, extra = {}) {
  const headers = { ...(token ? { Authorization: `Bearer ${token}` } : {}), ...(extra.headers ?? {}) };
  let payload;
  if (extra.raw !== undefined) payload = extra.raw;
  else if (body !== undefined && body !== null) { payload = JSON.stringify(body); headers['Content-Type'] = 'application/json'; }
  const r = await fetchRL(API + path, { method, headers, body: payload });
  const t = await r.text(); let data; try { data = JSON.parse(t); } catch { data = t; }
  return { status: r.status, data };
}
async function until(fn, ms = 15000, step = 250) {
  const end = Date.now() + ms;
  for (;;) {
    const v = await fn();
    if (v || Date.now() > end) return v;
    await sleep(step);
  }
}

const mock = await startMock(4010);
const db = new Client({ connectionString: process.env.DATABASE_URL });
await db.connect();
const login = async (email) => (await http('POST', '/api/auth/login', { email, password: process.env.SEED_PASSWORD })).data.accessToken;
const T = await login('admin@teste.invalid');
const ANA = await login('ana@teste.invalid');
const depts = (await http('GET', '/api/departments', null, T)).data;
const comercial = depts.find((d) => d.name === 'Comercial');

// ================= Etiquetas =================
const vip = await http('POST', '/api/tags', { name: 'VIP', color: '#7C3AED', scope: 'customer' }, T);
check(vip.status === 201 && vip.data.color === '#7c3aed', 'etiqueta de cliente criada');
const inad = (await http('POST', '/api/tags', { name: 'Inadimplente', color: '#dc2626', scope: 'customer' }, T)).data;
const cobranca = (await http('POST', '/api/tags', { name: 'Cobrança', color: '#ea580c', scope: 'conversation' }, T)).data;
const respondeu = (await http('POST', '/api/tags', { name: 'Respondeu campanha', color: '#059669', scope: 'conversation' }, T)).data;
check((await http('POST', '/api/tags', { name: 'VIP', color: '#000000', scope: 'customer' }, T)).status === 409, 'etiqueta: nome repetido recusado');
check((await http('POST', '/api/tags', { name: 'X', color: 'vermelho', scope: 'customer' }, T)).status === 400, 'etiqueta: cor inválida recusada');
check((await http('POST', '/api/tags', { name: 'Minha', color: '#000000', scope: 'customer' }, ANA)).status === 403, 'etiqueta: atendente não cria');
check((await http('GET', '/api/tags', null, ANA)).data.length === 4, 'etiqueta: atendente vê a lista');

// ================= Clientes =================
const maria = await http('POST', '/api/customers', { name: '  Maria   Souza ', document: '529.982.247-25', phone: '(51) 99999-0001', tagIds: [vip.data.id] }, T);
check(maria.status === 201 && maria.data.name === 'Maria Souza' && maria.data.document === '529.982.247-25' && maria.data.phone === '5551999990001', 'cliente: criado com documento formatado e telefone normalizado');
check((await http('POST', '/api/customers', { name: 'Outra', document: '52998224725' }, T)).status === 409, 'cliente: documento repetido recusado');
const dup = await http('POST', '/api/customers', { name: 'Outra', document: '52998224725' }, T);
check(dup.data.customerId === maria.data.id, 'cliente: conflito informa o cadastro existente');
check((await http('POST', '/api/customers', { name: 'Errado', document: '123.456.789-00' }, T)).status === 400, 'cliente: CPF inválido recusado');
check((await http('POST', '/api/customers', { name: 'Fone', phone: '123' }, T)).status === 400, 'cliente: telefone inválido recusado');
check((await http('POST', '/api/customers', { name: 'Tag errada', tagIds: [cobranca.id] }, T)).status === 400, 'cliente: etiqueta de atendimento não vale para cliente');
const joao = (await http('POST', '/api/customers', { name: 'João Pereira', document: '11.222.333/0001-81', phone: '11 98888-0002', tagIds: [vip.data.id, inad.id] }, T)).data;
const carlos = (await http('POST', '/api/customers', { name: 'Carlos Sem Campanha', phone: '11 97777-0003', tagIds: [vip.data.id], optOut: true }, T)).data;
check(joao.document === '11.222.333/0001-81', 'cliente: CNPJ aceito');

const [row] = (await db.query('SELECT document, "documentHash" FROM customers WHERE id = $1', [maria.data.id])).rows;
check(row.document && !row.document.includes('52998224725') && row.documentHash?.length === 64, 'cliente: documento cifrado no banco, busca por índice cego');

const anaView = (await http('GET', `/api/customers/${maria.data.id}`, null, ANA)).data;
check(anaView.document === '•••.•••.247-25' && anaView.hasDocument, 'cliente: atendente vê o documento mascarado');
await http('PATCH', `/api/customers/${maria.data.id}`, { name: 'Maria Souza', document: anaView.document }, ANA);
check((await http('GET', `/api/customers/${maria.data.id}`, null, T)).data.document === '529.982.247-25', 'cliente: reenviar a máscara não apaga o documento');
check((await http('DELETE', `/api/customers/${maria.data.id}`, null, ANA)).status === 403, 'cliente: atendente não exclui');

const byDoc = (await http('GET', '/api/customers?q=52998224725', null, ANA)).data;
check(byDoc.total === 1 && byDoc.items[0].id === maria.data.id, 'busca: pelo documento');
check((await http('GET', '/api/customers?q=98888', null, T)).data.items[0]?.id === joao.id, 'busca: por parte do telefone');
check((await http('GET', '/api/customers?q=pereira', null, T)).data.items[0]?.id === joao.id, 'busca: pelo nome');
check((await http('GET', `/api/customers?tagId=${inad.id}`, null, T)).data.total === 1, 'busca: por etiqueta');

// Importação
const csv = 'Nome;CPF;Celular\nMaria S. Atualizada;529.982.247-25;\nPedro Novo;;(21) 96666-0004\nSem Telefone;;abc\n';
const imp = await http('POST', '/api/customers/import', { csv, tagIds: [inad.id] }, T);
check(imp.status === 201 && imp.data.created === 1 && imp.data.updated === 1 && imp.data.errors.length === 1 && imp.data.errors[0].line === 4, 'importação: cria, atualiza pelo documento e aponta a linha com erro');
const mariaNow = (await http('GET', `/api/customers/${maria.data.id}`, null, T)).data;
check(mariaNow.name === 'Maria S. Atualizada' && mariaNow.tagIds.includes(vip.data.id) && mariaNow.tagIds.includes(inad.id), 'importação: mantém e soma etiquetas');
check((await http('POST', '/api/customers/import', { csv }, ANA)).status === 403, 'importação: só supervisor/administrador');

// ================= Reconhecimento pelo telefone (WhatsApp) =================
const wa = (await http('POST', '/api/channels', {
  type: 'whatsapp', name: 'WhatsApp Campanhas', settings: { phoneNumberId: '999', wabaId: '777', departmentMenu: false, defaultDepartmentId: comercial.id },
  secrets: { accessToken: 'token-teste', appSecret: 'app-secret-teste' },
}, T)).data;
const signed = (obj) => {
  const raw = JSON.stringify(obj);
  return { raw, headers: { 'Content-Type': 'application/json', 'X-Hub-Signature-256': 'sha256=' + createHmac('sha256', 'app-secret-teste').update(raw).digest('hex') } };
};
let wn = 0;
const inbound = async (from, name, text) => {
  await http('POST', `/api/webhooks/whatsapp/${wa.publicKey}`, undefined, null, signed({ entry: [{ changes: [{ value: {
    metadata: { phone_number_id: '999' }, contacts: [{ wa_id: from, profile: { name } }],
    messages: [{ id: `wamid.in.${++wn}`, from, type: 'text', text: { body: text } }] } }] }] }));
  await sleep(300);
};
const statusHook = (id, status, errors) => http('POST', `/api/webhooks/whatsapp/${wa.publicKey}`, undefined, null, signed({ entry: [{ changes: [{ value: {
  metadata: { phone_number_id: '999' }, statuses: [{ id, status, ...(errors ? { errors } : {}) }] } }] }] })).then(async (r) => { await sleep(400); return r; }); // confirma antes de processar
const convOf = async (phone) => (await http('GET', '/api/conversations?view=all', null, T)).data.find((c) => c.channel.id === wa.id && c.contact.phone === phone && c.status !== 'closed');
const msgs = async (id) => (await http('GET', `/api/conversations/${id}/messages`, null, T)).data;

// O WhatsApp entrega números antigos sem o nono dígito: 55 51 9999-0001 é a Maria (51 99999-0001).
await inbound('555199990001', 'Mari', 'Oi, preciso de ajuda');
const cMaria = await convOf('555199990001');
check(cMaria?.customer?.id === maria.data.id && cMaria.customer.name === 'Maria S. Atualizada', 'reconhecimento: cliente achado pelo telefone (sem o nono dígito)');
check((await msgs(cMaria.id)).some((m) => m.senderType === 'system' && m.internal && m.body.includes('Cliente reconhecido pelo telefone')), 'reconhecimento: nota interna para o atendente');
check(cMaria.customer.tagIds.includes(vip.data.id), 'reconhecimento: etiquetas permanentes do cliente aparecem no atendimento');

// Etiquetas do atendimento e filtro
const tagged = await http('PUT', `/api/conversations/${cMaria.id}/tags`, { tagIds: [cobranca.id] }, T);
check(tagged.status === 200 && tagged.data.tagIds?.[0] === cobranca.id, 'etiqueta aplicada ao atendimento');
check((await http('PUT', `/api/conversations/${cMaria.id}/tags`, { tagIds: [vip.data.id] }, T)).status === 400, 'atendimento não aceita etiqueta de cliente');
check((await http('GET', `/api/conversations?view=all&tagId=${cobranca.id}`, null, T)).data.map((c) => c.id).join() === cMaria.id, 'filtro da lista por etiqueta do atendimento');
check((await http('GET', `/api/conversations?view=all&tagId=${vip.data.id}`, null, T)).data.some((c) => c.id === cMaria.id), 'filtro da lista por etiqueta do cliente');
check((await http('GET', '/api/conversations?view=all&search=Atualizada', null, T)).data.some((c) => c.id === cMaria.id), 'busca da lista pelo nome do cliente');

// Contato desconhecido: vincular/cadastrar pelo atendimento
await inbound('5548955550005', 'Fulano Zap', 'Olá');
const cNovo = await convOf('5548955550005');
check(cNovo && cNovo.customer === null, 'número desconhecido fica sem cliente');
const created = await http('POST', `/api/conversations/${cNovo.id}/customer`, { name: 'Fulano de Tal', document: '390.533.447-05' }, T);
check(created.status === 201 && created.data.customer?.name === 'Fulano de Tal', 'cadastro do cliente a partir do atendimento (vincula na hora)');
const fulano = (await http('GET', '/api/customers?q=39053344705', null, T)).data.items[0];
check(fulano?.phone === '5548955550005', 'cadastro pelo atendimento usa o telefone do contato');
check((await http('PUT', `/api/conversations/${cNovo.id}/customer`, { customerId: null }, T)).data.customer === null, 'desvincular cliente');
check((await http('PUT', `/api/conversations/${cNovo.id}/customer`, { customerId: fulano.id }, T)).data.customer?.id === fulano.id, 'vincular cliente existente');

// Histórico do cliente por todos os canais: a Maria também falou pelo chat do site (outro contato)
// ================= Identificação pelo documento no chatbot =================
const webchat = (await http('GET', '/api/channels', null, T)).data.find((c) => c.type === 'webchat');
const flow = (await http('POST', '/api/flows', { name: 'Identificação' }, T)).data;
await http('PATCH', `/api/flows/${flow.id}`, { draft: {
  nodes: [
    { id: 'start', type: 'start', position: { x: 0, y: 0 }, data: {} },
    { id: 'id', type: 'identify', position: { x: 300, y: 0 }, data: { text: 'Seu CPF ou CNPJ?', invalidText: 'Documento inválido.', maxRetries: 2 } },
    { id: 'ok', type: 'end', position: { x: 600, y: -100 }, data: { text: 'Olá {{vars.cliente_nome}}! Documento {{vars.documento}} localizado.' } },
    { id: 'nok', type: 'transfer', position: { x: 600, y: 100 }, data: { departmentId: comercial.id, text: 'Não achei seu cadastro, vou te passar para um atendente.' } },
  ],
  edges: [
    { id: '1', source: 'start', sourceHandle: 'next', target: 'id' },
    { id: '2', source: 'id', sourceHandle: 'found', target: 'ok' },
    { id: '3', source: 'id', sourceHandle: 'notfound', target: 'nok' },
  ],
} }, T);
const pub = await http('POST', `/api/flows/${flow.id}/publish`, null, T);
check(pub.status === 201, 'fluxo com bloco "Identificar cliente" publicado');
await http('PATCH', `/api/channels/${webchat.id}`, { settings: { flowId: flow.id } }, T);
async function visitor(name) {
  const s = (await http('POST', `/api/public/webchat/${webchat.publicKey}/session`, { name })).data;
  return {
    say: async (body) => { await http('POST', '/api/public/webchat/messages', { body }, s.token); await sleep(200); },
    history: async () => (await http('GET', '/api/public/webchat/messages', null, s.token)).data,
  };
}
const bot = (h) => h.messages.filter((m) => m.senderType === 'bot').map((m) => m.body);
const v1 = await visitor('Visitante Site');
await v1.say('oi');
check(bot(await v1.history()).at(-1) === 'Seu CPF ou CNPJ?', 'chatbot: pede o documento');
await v1.say('111');
check(bot(await v1.history()).at(-1) === 'Documento inválido.', 'chatbot: documento inválido pede de novo');
await v1.say('529 982 247 25');
let h1 = await v1.history();
check(bot(h1).at(-1) === 'Olá Maria S. Atualizada! Documento 52998224725 localizado.', 'chatbot: cliente localizado e variáveis preenchidas');
const webConv = (await http('GET', '/api/conversations?view=closed&search=Visitante', null, T)).data[0];
check(webConv?.customer?.id === maria.data.id, 'chatbot: atendimento vinculado ao cliente');
check((await msgs(webConv.id)).some((m) => m.internal && m.body.includes('Cliente identificado pelo documento')), 'chatbot: nota de identificação');
const hist = (await http('GET', `/api/conversations/${cMaria.id}/history`, null, T)).data;
check(hist.some((c) => c.id === webConv.id), 'histórico do cliente junta os canais (WhatsApp + chat do site)');
check((await http('GET', `/api/customers/${maria.data.id}`, null, T)).data.conversations === 2, 'cliente: conta atendimentos de todos os contatos');

const v2 = await visitor('Desconhecido');
await v2.say('oi');
await v2.say('390.533.447-05');
check(bot(await v2.history()).at(-1)?.startsWith('Olá Fulano de Tal'), 'chatbot: outro cliente pelo CPF');
const v3 = await visitor('Sem cadastro');
await v3.say('oi');
await v3.say('11144477735');
check(bot(await v3.history()).at(-1) === 'Não achei seu cadastro, vou te passar para um atendente.', 'chatbot: documento sem cadastro segue pela saída "não encontrado"');
await http('PATCH', `/api/channels/${webchat.id}`, { settings: { flowId: null } }, T);

// ================= Campanhas =================
check((await http('GET', '/api/campaigns', null, ANA)).status === 403, 'campanhas: atendente não acessa');
const tpl = { name: 'retomar_atendimento', language: 'pt_BR', variables: ['{{primeiro_nome}}', 'Loja Teste'] };
check((await http('POST', '/api/campaigns', { name: 'X', channelId: wa.id, template: { ...tpl, variables: ['só uma'] }, audience: { source: 'base' } }, T)).status === 400, 'campanha: exige todas as variáveis do template');
check((await http('POST', '/api/campaigns', { name: 'X', channelId: wa.id, template: { ...tpl, name: 'promo_reprovada' }, audience: { source: 'base' } }, T)).status === 400, 'campanha: template não aprovado recusado');
check((await http('POST', '/api/campaigns', { name: 'X', channelId: webchat.id, template: tpl, audience: { source: 'base' } }, T)).status === 400, 'campanha: só canal de WhatsApp');

const prev = await http('POST', '/api/campaigns/preview', { audience: { source: 'base', tagIds: [vip.data.id] } }, T);
check(prev.status === 200 && prev.data.total === 2 && prev.data.optOut === 1, `prévia: 2 clientes VIP, 1 fora por ter pedido para sair (${prev.data.total}/${prev.data.optOut})`);
const prevAll = await http('POST', '/api/campaigns/preview', { audience: { source: 'base', tagIds: [vip.data.id, inad.id], tagMode: 'all' } }, T);
check(prevAll.data.total === 2, 'prévia: com todas as etiquetas');

const before = calls.length;
const camp = await http('POST', '/api/campaigns', { name: 'VIPs', channelId: wa.id, template: tpl, audience: { source: 'base', tagIds: [vip.data.id] }, ratePerMinute: 600, replyTagId: respondeu.id }, T);
check(camp.status === 201 && camp.data.status === 'scheduled', 'campanha da base criada para agora');
const done1 = await until(async () => { const c = (await http('GET', `/api/campaigns/${camp.data.id}`, null, T)).data; return c.status === 'done' ? c : null; });
check(done1 && done1.stats.total === 2 && done1.stats.sent === 2 && done1.run === 1, `campanha concluída: 2 enviados (${JSON.stringify(done1?.stats)})`);
const sentBodies = calls.slice(before).filter((c) => c.path.endsWith('/999/messages')).map((c) => JSON.parse(c.body));
const toMaria = sentBodies.find((b) => b.to === '5551999990001');
check(toMaria?.type === 'template' && toMaria.template.name === 'retomar_atendimento' && toMaria.template.components[0].parameters.map((p) => p.text).join('|') === 'Maria|Loja Teste', 'envio: template com variáveis do cliente');
check(!sentBodies.some((b) => b.to === '5511977770003'), 'envio: cliente que pediu para sair não recebe');

const sends = (await http('GET', `/api/campaigns/${camp.data.id}/sends`, null, T)).data;
const sMaria = sends.items.find((s) => s.phone === '5551999990001');
const [{ wamid }] = (await db.query('SELECT wamid, body FROM campaign_sends WHERE id = $1', [sMaria.id])).rows;
await statusHook(wamid, 'read');
await statusHook(wamid, 'delivered');
await sleep(200);
check((await http('GET', `/api/campaigns/${camp.data.id}/sends?status=read`, null, T)).data.total === 1, 'status: lido pela Meta e não volta para entregue');

// Resposta à campanha: abre atendimento com nota e etiqueta
await http('POST', `/api/conversations/${cMaria.id}/close`, {}, T);
await inbound('555199990001', 'Mari', 'Quero sim!');
const cReply = await until(() => convOf('555199990001'));
const replyMsgs = await msgs(cReply.id);
check(replyMsgs.some((m) => m.internal && m.body.includes('Respondeu à campanha "VIPs"') && m.body.includes('Olá Maria, aqui é da Loja Teste')), 'resposta: atendente vê a mensagem da campanha');
check(cReply.tagIds.includes(respondeu.id), 'resposta: atendimento recebe a etiqueta da campanha');
check((await http('GET', `/api/campaigns/${camp.data.id}`, null, T)).data.stats.replied === 1, 'resposta: conta nas estatísticas');

// SAIR: descadastra dos próximos disparos
await inbound('5511988880002', 'João', 'SAIR');
check((await http('GET', `/api/customers/${joao.id}`, null, T)).data.optOut === true, 'opt-out: "SAIR" marca o cliente para não receber mais');
const cJoao = await convOf('5511988880002');
check((await msgs(cJoao.id)).some((m) => m.internal && m.body.includes('não receber mais campanhas')), 'opt-out: atendente avisado');

// Lista CSV: colunas viram variáveis, falha de envio e variável vazia
const list = 'telefone,nome,vencimento\n(11) 95555-1111,Ana Lista,10/01\n11 90000-0000,Sem Zap,11/01\n11955552222,Bia Lista,\n11955551111,Ana Dup,10/01\n123,Inválido,1\n';
const pv = await http('POST', '/api/campaigns/preview', { audience: { source: 'csv' }, csv: list }, T);
check(pv.data.total === 3 && pv.data.invalid === 1 && pv.data.columns.includes('vencimento'), 'prévia CSV: duplicado e inválido fora, colunas detectadas');
const c2 = await http('POST', '/api/campaigns', {
  name: 'Vencimentos', channelId: wa.id, template: { ...tpl, variables: ['{{nome}}', '{{ vencimento }}'] }, audience: { source: 'csv' }, csv: list, saveToBase: true, ratePerMinute: 600,
}, T);
check(c2.status === 201 && c2.data.listSize === 3 && c2.data.listErrors.length === 1, 'campanha CSV criada');
const done2 = await until(async () => { const c = (await http('GET', `/api/campaigns/${c2.data.id}`, null, T)).data; return c.status === 'done' ? c : null; });
check(done2?.stats.sent === 1 && done2.stats.failed === 1 && done2.stats.skipped === 1, `CSV: 1 enviado, 1 falha da Meta, 1 pulado por variável vazia (${JSON.stringify(done2?.stats)})`);
const failed = (await http('GET', `/api/campaigns/${c2.data.id}/sends?status=failed`, null, T)).data.items[0];
check(failed?.error?.includes('not in allowed list'), 'CSV: erro da Meta registrado');
const toAna = calls.filter((c) => c.path.endsWith('/999/messages')).map((c) => JSON.parse(c.body)).find((b) => b.to === '5511955551111');
check(toAna?.template.components[0].parameters[1].text === '10/01', 'CSV: coluna usada na variável');
check((await http('GET', '/api/customers?q=95555-1111', null, T)).data.total === 1, 'CSV: contatos salvos na base');

// Contato só da lista pede para sair: fica registrado mesmo sem cadastro anterior
await inbound('5511955551111', 'Ana', 'Parar.');
const anaL = (await http('GET', '/api/customers?q=955551111', null, T)).data.items[0];
check(anaL?.optOut === true, 'opt-out: contato da lista também fica marcado');
await inbound('5511944440009', 'Zé', 'sair');
const ze = (await http('GET', '/api/customers?q=944440009', null, T)).data.items[0];
check(!ze, 'opt-out: "sair" de quem não recebeu campanha não cria cadastro');

// Rotina diária e controles
const c3 = await http('POST', '/api/campaigns', { name: 'Rotina', channelId: wa.id, template: { name: 'aviso_simples', language: 'pt_BR', variables: [] }, audience: { source: 'base', tagIds: [inad.id] }, repeat: 'daily', ratePerMinute: 600 }, T);
const r3 = await until(async () => { const c = (await http('GET', `/api/campaigns/${c3.data.id}`, null, T)).data; return c.run === 1 && c.status === 'scheduled' ? c : null; });
const next = r3 ? new Date(r3.nextRunAt).getTime() - Date.now() : 0;
check(r3 && next > 23 * 3600_000 && next <= 24 * 3600_000, 'rotina diária: depois de enviar, fica agendada para o dia seguinte');

const many = 'telefone\n' + Array.from({ length: 5 }, (_, i) => `1194444000${i}`).join('\n');
const minute0 = Math.floor(Date.now() / 60_000);
const c4 = (await http('POST', '/api/campaigns', { name: 'Devagar', channelId: wa.id, template: { name: 'aviso_simples', language: 'pt_BR', variables: [] }, audience: { source: 'csv' }, csv: many, ratePerMinute: 2 }, T)).data;
const s4 = await until(async () => { const c = (await http('GET', `/api/campaigns/${c4.id}`, null, T)).data; return (c.stats.sent ?? 0) >= 2 ? c : null; }, 8000);
await sleep(2000);
const s4b = (await http('GET', `/api/campaigns/${c4.id}`, null, T)).data;
// O limite é por minuto do relógio: se o minuto virou durante o teste, cabem mais 2 envios (2 por minuto atravessado).
const spanned = Math.floor(Date.now() / 60_000) - minute0 + 1;
check(s4 && s4b.stats.sent >= 2 && s4b.stats.sent <= 2 * spanned && s4b.stats.sent + s4b.stats.pending === 5, `vazão: respeita o limite por minuto (${s4b.stats.sent} enviados, ${s4b.stats.pending} na fila, ${spanned} minuto(s))`);
check((await http('POST', `/api/campaigns/${c4.id}/pause`, null, T)).data.status === 'paused', 'pausar');
check((await http('PATCH', `/api/campaigns/${c4.id}`, { ratePerMinute: 5 }, T)).status === 200, 'alterar campanha pausada');
check((await http('POST', `/api/campaigns/${c4.id}/resume`, null, T)).data.status === 'running', 'retomar continua de onde parou');
const cancel = (await http('POST', `/api/campaigns/${c4.id}/cancel`, null, T)).data;
check(cancel.status === 'canceled' && !cancel.stats.pending, 'cancelar: pendentes não são enviados');
check((await http('DELETE', `/api/campaigns/${c4.id}`, null, T)).status === 204, 'excluir campanha');

const draft = await http('POST', '/api/campaigns', { name: 'Rascunho', channelId: wa.id, template: tpl, audience: { source: 'base' }, draft: true }, T);
check(draft.data.status === 'draft' && draft.data.nextRunAt === null, 'rascunho não é enviado');
const auditOf = async (action) => JSON.stringify((await http('GET', `/api/audit-logs?action=${action}`, null, T)).data);
check((await auditOf("campaign.create")).includes('"action":"campaign.create"') && (await auditOf("customer.import")).includes('"action":"customer.import"'), 'auditoria registra campanhas e importações');

mock.close();
await db.end();
console.log(fails ? `\n${fails} FALHA(S)` : '\nTodos os testes de clientes, etiquetas e campanhas passaram');
process.exit(fails ? 1 : 0);
