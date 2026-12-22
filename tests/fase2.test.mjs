// Testes da Fase 2: fluxos (chatbot/URA), horário de atendimento, mídias, templates e janela de 24h do WhatsApp.
// A API precisa rodar com: WHATSAPP_GRAPH_URL=http://localhost:4010 FLOW_HTTP_ALLOWED_HOSTS=localhost
import { createHmac } from 'node:crypto';
import { calls, PNG, startMock } from './mock-servers.mjs';

const API = process.env.API_URL ?? 'http://localhost:3001';
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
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
async function http(method, path, body, token, extra = {}) {
  const headers = { ...(token ? { Authorization: `Bearer ${token}` } : {}), ...(extra.headers ?? {}) };
  let payload;
  if (body instanceof FormData) payload = body;
  else if (extra.raw !== undefined) payload = extra.raw;
  else if (body !== undefined && body !== null) { payload = JSON.stringify(body); headers['Content-Type'] = 'application/json'; }
  const r = await fetchRL(API + path, { method, headers, body: payload });
  const t = await r.text(); let data; try { data = JSON.parse(t); } catch { data = t; }
  return { status: r.status, data, headers: r.headers };
}

const mock = await startMock(4010);
const admin = (await http('POST', '/api/auth/login', { email: 'admin@teste.invalid', password: process.env.SEED_PASSWORD })).data;
const T = admin.accessToken;
const depts = (await http('GET', '/api/departments', null, T)).data;
const comercial = depts.find((d) => d.name === 'Comercial');
const financeiro = depts.find((d) => d.name === 'Financeiro');
const webchat = (await http('GET', '/api/channels', null, T)).data.find((c) => c.type === 'webchat');

// ================= Horário de atendimento =================
const allDay = Object.fromEntries(['0', '1', '2', '3', '4', '5', '6'].map((d) => [d, [{ start: '00:00', end: '23:59' }]]));
const noDays = Object.fromEntries(['0', '1', '2', '3', '4', '5', '6'].map((d) => [d, []]));
const hours = (days) => ({ businessHours: { enabled: true, timezone: 'America/Sao_Paulo', days, holidays: ['2026-12-25'], offHoursMessage: 'Estamos fechados agora.' } });
check((await http('PUT', '/api/settings/business-hours', { businessHours: { ...hours(allDay).businessHours, timezone: 'Marte/Olimpo' } }, T)).status === 400, 'horário: fuso inválido recusado');
check((await http('PUT', '/api/settings/business-hours', hours({ ...allDay, 1: [{ start: '18:00', end: '08:00' }] }), T)).status === 400, 'horário: intervalo invertido recusado');
const h1 = await http('PUT', '/api/settings/business-hours', hours(allDay), T);
check(h1.status === 200 && h1.data.openNow === true, 'horário: aberto o dia todo → aberto agora');

// ================= Fluxo (editor visual) =================
const created = await http('POST', '/api/flows', { name: 'Atendimento principal' }, T);
check(created.status === 201 && created.data.draft.nodes.length >= 5, 'fluxo criado com modelo inicial');
const flowId = created.data.id;

const bad = { nodes: [{ id: 'a', type: 'start', position: { x: 0, y: 0 }, data: {} }, { id: 'b', type: 'transfer', position: { x: 0, y: 0 }, data: { departmentId: '00000000-0000-0000-0000-000000000000' } }], edges: [] };
await http('PATCH', `/api/flows/${flowId}`, { draft: bad }, T);
const badPub = await http('POST', `/api/flows/${flowId}/publish`, null, T);
check(badPub.status === 400 && badPub.data.errors?.length >= 2, `publicação recusada com erros: ${badPub.data.errors?.join(' | ')}`);
check((await http('PATCH', `/api/channels/${webchat.id}`, { settings: { flowId } }, T)).status === 400, 'canal não aceita fluxo sem versão publicada');

const graph = (boletoUrl) => ({
  nodes: [
    { id: 'start', type: 'start', position: { x: 0, y: 200 }, data: {} },
    { id: 'hours', type: 'condition', position: { x: 300, y: 180 }, data: { mode: 'business_hours' } },
    { id: 'closed', type: 'end', position: { x: 640, y: 420 }, data: { text: 'Fora do horário, {{contact.name}}. Protocolo {{protocol}}.' } },
    { id: 'menu', type: 'menu', position: { x: 640, y: 60 }, data: { text: 'Olá {{contact.name}}! Escolha:', options: [{ id: 'o1', label: 'Segunda via de boleto' }, { id: 'o2', label: 'Falar com vendas' }], maxRetries: 3 } },
    { id: 'cpf', type: 'question', position: { x: 980, y: 0 }, data: { text: 'Informe seu CPF:', variable: 'cpf', validation: 'cpf', invalidText: 'CPF inválido, tente de novo.' } },
    { id: 'api', type: 'http', position: { x: 1300, y: 0 }, data: { method: 'GET', url: boletoUrl, saveAs: 'boleto' } },
    { id: 'linha', type: 'message', position: { x: 1620, y: -60 }, data: { text: 'Linha digitável: {{vars.boleto.linhaDigitavel}} (R$ {{vars.boleto.valor}})' } },
    { id: 'fim', type: 'end', position: { x: 1940, y: -60 }, data: { text: 'Posso ajudar em algo mais? Atendimento encerrado.' } },
    { id: 'tfin', type: 'transfer', position: { x: 1620, y: 160 }, data: { departmentId: financeiro.id, text: 'Não localizei seu boleto. Vou te passar para o Financeiro.' } },
    { id: 'email', type: 'question', position: { x: 980, y: 280 }, data: { text: 'Qual seu e-mail?', variable: 'email', validation: 'email', saveToContact: 'email' } },
    { id: 'tcom', type: 'transfer', position: { x: 1300, y: 300 }, data: { departmentId: comercial.id, text: 'Obrigado! Um vendedor vai falar com você ({{vars.email}}).' } },
  ],
  edges: [
    { id: '1', source: 'start', sourceHandle: 'next', target: 'hours' },
    { id: '2', source: 'hours', sourceHandle: 'open', target: 'menu' },
    { id: '3', source: 'hours', sourceHandle: 'closed', target: 'closed' },
    { id: '4', source: 'menu', sourceHandle: 'o1', target: 'cpf' },
    { id: '5', source: 'menu', sourceHandle: 'o2', target: 'email' },
    { id: '6', source: 'cpf', sourceHandle: 'next', target: 'api' },
    { id: '7', source: 'api', sourceHandle: 'success', target: 'linha' },
    { id: '8', source: 'api', sourceHandle: 'error', target: 'tfin' },
    { id: '9', source: 'linha', sourceHandle: 'next', target: 'fim' },
    { id: '10', source: 'email', sourceHandle: 'next', target: 'tcom' },
  ],
});
await http('PATCH', `/api/flows/${flowId}`, { draft: graph('http://localhost:4010/api/boleto?cpf={{vars.cpf}}') }, T);
const pub = await http('POST', `/api/flows/${flowId}/publish`, null, T);
check(pub.status === 201 && pub.data.publishedAt, 'fluxo válido publicado');
check((await http('PATCH', `/api/channels/${webchat.id}`, { settings: { flowId } }, T)).status === 200, 'fluxo vinculado ao webchat');

async function visitor(name) {
  const s = (await http('POST', `/api/public/webchat/${webchat.publicKey}/session`, { name })).data;
  return {
    say: async (body) => { await http('POST', '/api/public/webchat/messages', { body }, s.token); await sleep(150); },
    history: async () => (await http('GET', '/api/public/webchat/messages', null, s.token)).data,
  };
}
const botTexts = (h) => h.messages.filter((m) => m.senderType === 'bot').map((m) => m.body);

// Cenário 1: segunda via de boleto (pergunta com validação de CPF + chamada HTTP + fim)
const v1 = await visitor('Paula Cliente');
await v1.say('oi');
let h = await v1.history();
check(botTexts(h).some((t) => t.includes('Olá Paula Cliente! Escolha:') && t.includes('1 - Segunda via de boleto')), 'fluxo: menu com variável do contato');
await v1.say('7');
h = await v1.history();
check(botTexts(h).at(-2) === 'Opção inválida.', 'fluxo: opção inválida tratada');
await v1.say('segunda via de boleto');
await v1.say('123.456.789-00');
h = await v1.history();
check(botTexts(h).at(-1) === 'CPF inválido, tente de novo.', 'fluxo: CPF inválido recusado');
await v1.say('529.982.247-25');
h = await v1.history();
check(botTexts(h).some((t) => t.includes('Linha digitável: 34191.79001') && t.includes('R$ 123.45')), 'fluxo: API externa consultada e resposta usada na mensagem');
check(h.status === 'closed', 'fluxo: bloco Fim encerrou o atendimento');
check(calls.some((c) => c.path === '/api/boleto' && c.method === 'GET'), 'fluxo: chamada HTTP chegou à API externa com o CPF');

// Cenário 2: vendas (pergunta de e-mail salva no contato + transferência)
const v2 = await visitor('Rafael Lead');
await v2.say('olá');
await v2.say('2');
await v2.say('email-errado');
await v2.say('rafael@empresa.com.br');
h = await v2.history();
check(botTexts(h).at(-1)?.includes('rafael@empresa.com.br'), 'fluxo: variável usada na mensagem de transferência');
check(h.status === 'queued' || h.status === 'open', `fluxo: transferido para atendimento humano (status ${h.status})`);
const lead = (await http('GET', '/api/conversations?view=all&search=Rafael', null, T)).data[0];
check(lead?.department?.name === 'Comercial' && lead.contact.email === 'rafael@empresa.com.br', 'fluxo: setor Comercial e e-mail salvo no cadastro do contato');

// Cenário 3: proteção contra SSRF no bloco HTTP
for (const url of [
  'http://127.0.0.1:4010/api/boleto?cpf={{vars.cpf}}', 'http://169.254.169.254/latest/meta-data/',
  // IPv6 que embute endereço interno: mapeado, "compatível", 6to4 e NAT64 local
  'http://[::ffff:127.0.0.1]:4010/api/boleto', 'http://[::127.0.0.1]:4010/api/boleto',
  'http://[2002:7f00:1::]:4010/api/boleto', 'http://[64:ff9b:1::7f00:1]:4010/api/boleto',
]) {
  await http('PATCH', `/api/flows/${flowId}`, { draft: graph(url) }, T);
  await http('POST', `/api/flows/${flowId}/publish`, null, T);
  const before = calls.filter((c) => c.path === '/api/boleto').length;
  const v = await visitor('Teste SSRF');
  await v.say('oi'); await v.say('1'); await v.say('52998224725');
  await sleep(300);
  const hh = await v.history();
  check(botTexts(hh).some((t) => t.includes('Financeiro')) && calls.filter((c) => c.path === '/api/boleto').length === before,
    `SSRF: endereço interno bloqueado (${new URL(url).hostname}) e fluxo seguiu pela saída de erro`);
}

// Cenário 4: fora do horário
await http('PUT', '/api/settings/business-hours', hours(noDays), T);
const v4 = await visitor('Noturno');
await v4.say('alguém aí?');
h = await v4.history();
check(botTexts(h).some((t) => t.startsWith('Fora do horário, Noturno. Protocolo')) && h.status === 'closed', 'fluxo: fora do horário responde e encerra');
await http('PUT', '/api/settings/business-hours', hours(allDay), T);

// Menu simples (sem fluxo) + mensagem automática fora do expediente
await http('PATCH', `/api/channels/${webchat.id}`, { settings: { flowId: null, departmentMenu: false } }, T);
await http('PUT', '/api/settings/business-hours', hours(noDays), T);
const v5 = await visitor('Sem Fluxo');
await v5.say('oi');
h = await v5.history();
check(botTexts(h).includes('Estamos fechados agora.') && h.status === 'queued', 'menu simples: fora do horário avisa e mantém na fila');
await http('PUT', '/api/settings/business-hours', { businessHours: { ...hours(allDay).businessHours, enabled: false } }, T);
await http('PATCH', `/api/channels/${webchat.id}`, { settings: { flowId, departmentMenu: true } }, T);
check((await http('DELETE', `/api/flows/${flowId}`, null, T)).status === 409, 'fluxo em uso não pode ser excluído');

// ================= WhatsApp: mídias, templates e 24h =================
const wa = (await http('POST', '/api/channels', {
  type: 'whatsapp', name: 'WhatsApp Fase 2', settings: { phoneNumberId: '999', wabaId: '777', departmentMenu: false, defaultDepartmentId: comercial.id },
  secrets: { accessToken: 'token-teste', appSecret: 'app-secret-teste' },
}, T)).data;
const signed = (obj) => {
  const raw = JSON.stringify(obj);
  return { raw, headers: { 'Content-Type': 'application/json', 'X-Hub-Signature-256': 'sha256=' + createHmac('sha256', 'app-secret-teste').update(raw).digest('hex') } };
};
const phone = '5511988887777';
const img = signed({ entry: [{ changes: [{ value: { metadata: { phone_number_id: '999' }, contacts: [{ wa_id: phone, profile: { name: 'Cliente Foto' } }],
  messages: [{ id: 'wamid.IMG1', from: phone, type: 'image', image: { id: 'MEDIA123', mime_type: 'image/png', caption: 'Segue o comprovante' } }] } }] }] });
check((await http('POST', `/api/webhooks/whatsapp/${wa.publicKey}`, undefined, null, img)).status === 200, 'whatsapp: webhook com imagem aceito');
await sleep(400); // o webhook confirma antes de processar
await sleep(400);
const waConv = (await http('GET', '/api/conversations?view=all&search=Cliente%20Foto', null, T)).data[0];
let msgs = (await http('GET', `/api/conversations/${waConv.id}/messages`, null, T)).data;
const imgMsg = msgs.find((m) => m.type === 'image');
check(imgMsg?.media && imgMsg.body === 'Segue o comprovante', 'whatsapp: imagem baixada da Meta e anexada com legenda');
// A 1ª mensagem recebe a confirmação de encaminhamento do robô; a 2ª (já na fila) não, então vira a prévia da conversa.
const img2 = signed({ entry: [{ changes: [{ value: { metadata: { phone_number_id: '999' }, contacts: [{ wa_id: phone, profile: { name: 'Cliente Foto' } }],
  messages: [{ id: 'wamid.IMG2', from: phone, type: 'image', image: { id: 'MEDIA123', mime_type: 'image/png' } }] } }] }] });
await http('POST', `/api/webhooks/whatsapp/${wa.publicKey}`, undefined, null, img2);
await sleep(400);
await sleep(400);
const waConv2 = (await http('GET', `/api/conversations/${waConv.id}`, null, T)).data;
check(waConv2.lastMessagePreview?.startsWith('📷 Imagem'), 'whatsapp: prévia mostra o tipo de mídia');
const file = await fetch(API + imgMsg.media.url);
const fileBytes = Buffer.from(await file.arrayBuffer());
check(file.status === 200 && file.headers.get('content-type') === 'image/png' && fileBytes.equals(PNG), 'mídia: link assinado entrega o arquivo idêntico');
check(file.headers.get('x-content-type-options') === 'nosniff' && file.headers.get('content-security-policy')?.includes('sandbox'), 'mídia: cabeçalhos de proteção');
check((await fetch(API + imgMsg.media.url.replace(/sig=[^&]+/, 'sig=adulterada'))).status === 404, 'mídia: assinatura adulterada recusada');
check((await fetch(API + imgMsg.media.url.replace(/exp=\d+/, 'exp=1000'))).status === 404, 'mídia: link expirado recusado');
// O download leva o token: endereço que não é da Meta não é chamado.
const fora = signed({ entry: [{ changes: [{ value: { metadata: { phone_number_id: '999' }, contacts: [{ wa_id: phone, profile: { name: 'Cliente Foto' } }],
  messages: [{ id: 'wamid.FORA', from: phone, type: 'image', image: { id: 'FORA1', mime_type: 'image/png' } }] } }] }] });
await http('POST', `/api/webhooks/whatsapp/${wa.publicKey}`, undefined, null, fora);
await sleep(800);
check(calls.some((c) => c.path.endsWith('/FORA1')) && !calls.some((c) => c.path === '/download/FORA1'), 'whatsapp: o token não vai para endereço que não é da Meta');
check((await fetch(`${API}/api/media/${imgMsg.media.id}`)).status === 404, 'mídia: sem assinatura não abre');

// Atendente assume e responde
await http('POST', `/api/conversations/${waConv.id}/accept`, null, T);
calls.length = 0;
const txt = await http('POST', `/api/conversations/${waConv.id}/messages`, { body: 'Recebido, obrigado!' }, T);
check(txt.status === 201 && txt.data.deliveryStatus === 'sent', 'whatsapp: texto enviado à Meta');
const sent = calls.find((c) => c.path.endsWith('/999/messages'));
check(sent && JSON.parse(sent.body).text.body.includes('*Administrador:*'), 'whatsapp: nome do atendente em negrito');

// Anexos do atendente
const pdf = Buffer.from('%PDF-1.4\n1 0 obj<<>>endobj\ntrailer<<>>\n%%EOF');
const form = new FormData();
form.append('file', new Blob([pdf], { type: 'application/pdf' }), 'Proposta comercial.pdf');
form.append('caption', 'Segue a proposta');
calls.length = 0;
const up = await http('POST', `/api/conversations/${waConv.id}/attachments`, form, T);
check(up.status === 201 && up.data.type === 'document' && up.data.media?.fileName === 'Proposta comercial.pdf' && up.data.deliveryStatus === 'sent', 'anexo: PDF enviado pelo atendente');
check(calls.some((c) => c.path.endsWith('/999/media') && c.contentType?.startsWith('multipart/form-data')) &&
  calls.some((c) => c.path.endsWith('/999/messages') && JSON.parse(c.body).type === 'document'), 'anexo: upload para a Meta e envio como documento');
const fake = new FormData();
fake.append('file', new Blob(['isto não é png'], { type: 'image/png' }), 'foto.png');
check((await http('POST', `/api/conversations/${waConv.id}/attachments`, fake, T)).status === 400, 'anexo: arquivo disfarçado (falso PNG) recusado');
const html = new FormData();
html.append('file', new Blob(['<script>alert(1)</script>'], { type: 'text/html' }), 'x.html');
check((await http('POST', `/api/conversations/${waConv.id}/attachments`, html, T)).status === 400, 'anexo: HTML recusado');
const big = new FormData();
big.append('file', new Blob([Buffer.alloc(17 * 1024 * 1024)], { type: 'application/pdf' }), 'grande.pdf');
check((await http('POST', `/api/conversations/${waConv.id}/attachments`, big, T)).status === 413, 'anexo: arquivo acima de 16 MB recusado');

// Templates
const tpls = await http('GET', `/api/channels/${wa.id}/templates`, null, T);
check(tpls.status === 200 && tpls.data.length === 2 && !tpls.data.some((t) => t.status !== 'APPROVED'), 'templates: só os aprovados são listados');
const ana = (await http('POST', '/api/auth/login', { email: 'ana@teste.invalid', password: process.env.SEED_PASSWORD })).data;
check((await http('GET', `/api/channels/${wa.id}/templates`, null, ana.accessToken)).status === 200, 'templates: atendente também consegue listar');

// Conversa ativa (outbound)
const tpl = { name: 'retomar_atendimento', language: 'pt_BR', variables: ['Carla', 'Empresa Demo'] };
check((await http('POST', '/api/conversations/outbound', { channelId: wa.id, phone: '123', template: tpl }, T)).status === 400, 'ativo: telefone inválido recusado');
check((await http('POST', '/api/conversations/outbound', { channelId: wa.id, phone: '5511977776666', template: { ...tpl, variables: ['Carla'] } }, T)).status === 400, 'ativo: variáveis faltando recusadas');
check((await http('POST', '/api/conversations/outbound', { channelId: wa.id, phone: '5511977776666', template: { ...tpl, name: 'promo_reprovada' } }, T)).status === 400, 'ativo: template não aprovado recusado');
calls.length = 0;
const out = await http('POST', '/api/conversations/outbound', { channelId: wa.id, phone: '+55 (11) 97777-6666', name: 'Carla Prospect', template: tpl }, T);
check(out.status === 201 && out.data.status === 'open' && out.data.assignedUser?.name === 'Administrador', 'ativo: conversa criada e atribuída a quem iniciou');
const tplCall = calls.find((c) => c.path.endsWith('/999/messages'));
const tplBody = tplCall && JSON.parse(tplCall.body);
check(tplBody?.type === 'template' && tplBody.to === '5511977776666' && tplBody.template.components[0].parameters[1].text === 'Empresa Demo', 'ativo: template enviado à Meta com variáveis');
const outMsgs = (await http('GET', `/api/conversations/${out.data.id}/messages`, null, T)).data;
check(outMsgs.some((m) => m.type === 'template' && m.body === 'Olá Carla, aqui é da Empresa Demo. Podemos continuar seu atendimento?'), 'ativo: texto do template aparece no painel');
const dup = await http('POST', '/api/conversations/outbound', { channelId: wa.id, phone: '5511977776666', template: tpl }, T);
check(dup.status === 409 && dup.data.conversationId === out.data.id, 'ativo: não duplica conversa em andamento');

// Telefone brasileiro: 55 automático e nono dígito
const semDdi = await http('POST', '/api/conversations/outbound', { channelId: wa.id, phone: '(51) 98888-7777', name: 'Davi', template: tpl }, T);
check(semDdi.status === 201 && calls.some((c) => c.path.endsWith('/999/messages') && JSON.parse(c.body).to === '5551988887777'), 'ativo: número sem DDI ganha o 55');
await http('POST', `/api/webhooks/whatsapp/${wa.publicKey}`, undefined, null, signed({ entry: [{ changes: [{ value: { metadata: { phone_number_id: '999' }, contacts: [{ wa_id: '555188887777', profile: { name: 'Davi' } }],
  messages: [{ id: 'wamid.SEM9', from: '555188887777', type: 'text', text: { body: 'Recebi' } }] } }] }] }));
await sleep(700);
check((await http('GET', `/api/conversations/${semDdi.data.id}/messages`, null, T)).data.some((m) => m.body === 'Recebi'), 'nono dígito: resposta sem o 9 cai na mesma conversa');
const eua = await http('POST', '/api/conversations/outbound', { channelId: wa.id, phone: '+1 555 123 4567', template: tpl }, T);
check(eua.status === 201 && calls.some((c) => c.path.endsWith('/999/messages') && JSON.parse(c.body).to === '15551234567'), 'ativo: com "+", o DDI de outro país é respeitado');

// Janela de 24h
const free = await http('POST', `/api/conversations/${out.data.id}/messages`, { body: 'Oi Carla' }, T);
check(free.status === 400 && free.data.message.includes('24h'), 'janela 24h: texto livre bloqueado antes do cliente responder');
check((await http('POST', `/api/conversations/${out.data.id}/messages`, { body: 'nota ok', internal: true }, T)).status === 201, 'janela 24h: nota interna continua liberada');
const reply = signed({ entry: [{ changes: [{ value: { metadata: { phone_number_id: '999' }, contacts: [{ wa_id: '5511977776666', profile: { name: 'Carla' } }],
  messages: [{ id: 'wamid.R1', from: '5511977776666', type: 'text', text: { body: 'Pode sim!' } }] } }] }] });
await http('POST', `/api/webhooks/whatsapp/${wa.publicKey}`, undefined, null, reply);
await sleep(400);
await sleep(300);
const after = (await http('GET', `/api/conversations/${out.data.id}/messages`, null, T)).data;
check(after.some((m) => m.senderType === 'contact' && m.body === 'Pode sim!'), 'janela 24h: resposta do cliente cai na mesma conversa');
check((await http('POST', `/api/conversations/${out.data.id}/messages`, { body: 'Que ótimo!' }, T)).status === 201, 'janela 24h: após resposta, texto livre liberado');

// Status de entrega
const status = signed({ entry: [{ changes: [{ value: { metadata: { phone_number_id: '999' }, statuses: [{ id: outMsgs.find((m) => m.type === 'template').externalId, status: 'read' }] } }] }] });
await http('POST', `/api/webhooks/whatsapp/${wa.publicKey}`, undefined, null, status);
await sleep(400);
const read = (await http('GET', `/api/conversations/${out.data.id}/messages`, null, T)).data.find((m) => m.type === 'template');
check(read.deliveryStatus === 'read', 'status: template marcado como lido');

mock.close();
console.log(fails ? `\n${fails} FALHA(S)` : '\nTodos os testes da Fase 2 passaram');
process.exit(fails ? 1 : 0);
