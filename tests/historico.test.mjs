// Histórico do cliente dentro de um atendimento novo: lista, leitura e pesquisa em todas as conversas, permissão e auditoria.
// Roda depois do seed (usuários e setores de demonstração).
import { createRequire } from 'node:module';
import { randomUUID } from 'node:crypto';

const require = createRequire(new URL('../apps/api/package.json', import.meta.url));
const { Client } = require('pg');
const API = process.env.API_URL ?? 'http://localhost:3001';
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
let fails = 0;
const check = (c, l) => { console.log(`${c ? 'OK  ' : 'FALHA'} ${l}`); if (!c) fails++; };
async function http(method, path, body, token) {
  const h = {};
  if (body !== undefined) h['Content-Type'] = 'application/json';
  if (token) h.Authorization = `Bearer ${token}`;
  for (let i = 0; ; i++) {
    const r = await fetch(API + path, { method, headers: h, body: body !== undefined ? JSON.stringify(body) : undefined });
    if (r.status === 429 && i < 4) { await sleep((Number(r.headers.get('retry-after')) || 15) * 1000 + 250); continue; }
    const t = await r.text(); let data; try { data = JSON.parse(t); } catch { data = t; }
    return { status: r.status, data };
  }
}
const login = async (email) => (await http('POST', '/api/auth/login', { email, password: process.env.SEED_PASSWORD })).data.accessToken;
const until = async (fn, ms = 10000) => { const end = Date.now() + ms; for (;;) { const v = await fn(); if (v || Date.now() > end) return v; await sleep(250); } };

const db = new Client({ connectionString: process.env.DATABASE_URL });
await db.connect();
const admin = await login('admin@teste.invalid');
const users = (await http('GET', '/api/users', undefined, admin)).data;
const uid = (n) => users.find((u) => u.email === `${n}@teste.invalid`).id;
let ana = await login('ana@teste.invalid'), bruno = await login('bruno@teste.invalid');
const sup = await login('supervisor@teste.invalid');
const setor = Object.fromEntries((await http('GET', '/api/departments', undefined, admin)).data.map((d) => [d.name, d.id]));
const KEY = (await http('GET', '/api/channels', undefined, admin)).data.find((c) => c.type === 'webchat').publicKey;

async function visitor(name) {
  const s = (await http('POST', `/api/public/webchat/${KEY}/session`, { name })).data;
  return { say: (body) => http('POST', '/api/public/webchat/messages', { body }, s.token) };
}
/** Atendimento em andamento deste visitante, entregue ao atendente pedido. */
async function openFor(name, who) {
  const conv = await until(async () => (await http('GET', `/api/conversations?view=all&search=${encodeURIComponent(name)}`, undefined, admin)).data[0]);
  if (conv.assignedUser?.id !== uid(who)) { const t = await http('POST', `/api/conversations/${conv.id}/transfer`, { userId: uid(who), departmentId: setor[who === 'bruno' ? 'Suporte Técnico' : 'Comercial'] }, admin); if (t.status > 299) console.log('transferir:', t.status, JSON.stringify(t.data)); }
  return until(async () => { const c = (await http('GET', `/api/conversations/${conv.id}`, undefined, admin)).data; return c.assignedUser?.id === uid(who) ? c : null; });
}

// ---- Primeiro atendimento, com a Ana
const v = await visitor('Helena Histórico');
await v.say('oi'); await v.say('1');
const antigo = await openFor('Helena', 'ana');
await v.say('Quero falar da NEGOCIAÇÃO do contrato 4.587-2, tenho direito a desconto?');
await http('POST', `/api/conversations/${antigo.id}/messages`, { body: 'Ofereci 12% de desconto à vista 😀 até sexta' }, ana);
await http('POST', `/api/conversations/${antigo.id}/messages`, { body: 'Cliente já reclamou no Procon', internal: true }, ana);
const form = new FormData();
form.append('file', new Blob([Buffer.from('%PDF-1.4\n1 0 obj<<>>endobj\ntrailer<<>>\n%%EOF')], { type: 'application/pdf' }), 'acordo-assinado.pdf');
const up = await fetch(`${API}/api/conversations/${antigo.id}/attachments`, { method: 'POST', headers: { Authorization: `Bearer ${ana}` }, body: form });
const mediaId = (await up.json()).media?.id ?? (await db.query('SELECT id FROM media WHERE "conversationId" = $1', [antigo.id])).rows[0]?.id;
check(up.ok && !!mediaId, 'anexo enviado no atendimento antigo');
await http('POST', `/api/conversations/${antigo.id}/close`, undefined, ana);

// ---- O cliente volta e cai com o Bruno, de outro setor
await v.say('oi de novo'); await v.say('1');
const atual = await openFor('Helena', 'bruno');
check(atual.id !== antigo.id, 'cliente voltou em um atendimento novo');
const H = `/api/conversations/${atual.id}/history`;
const lista = (await http('GET', H, undefined, bruno)).data;
check(lista.length === 1 && lista[0].id === antigo.id && lista[0].canOpen === true, 'lista os atendimentos anteriores');
check((await http('GET', `/api/conversations/${antigo.id}`, undefined, bruno)).status === 404, 'fora do histórico, o atendimento de outra pessoa continua fechado');

const lido = await http('GET', `${H}/${antigo.id}/messages`, undefined, bruno);
check(lido.status === 200 && lido.data.messages.some((m) => m.body.includes('4.587-2')) && lido.data.messages.some((m) => m.internal && m.body.includes('Procon')) && lido.data.conversation.id === antigo.id, 'lê a conversa antiga inteira, com as notas internas');
const arq = lido.data.messages.find((m) => m.media)?.media;
check(!!arq && (await fetch(API + arq.url)).status === 200, 'abre os anexos da conversa antiga');

// ---- Pesquisa
const busca = async (q, t = bruno, extra = '') => (await http('GET', `${H}/search?q=${encodeURIComponent(q)}${extra}`, undefined, t));
let r = (await busca('negociacao')).data;
check(r.items.length === 1 && r.items[0].conversationId === antigo.id && r.items[0].hit === 'NEGOCIAÇÃO' && r.next === null, 'acha sem acento e sem diferenciar maiúsculas, com o trecho certo');
r = (await busca('45872')).data;
check(r.items[0]?.hit === '4.587-2', 'acha número sem a pontuação');
r = (await busca('sexta desconto')).data;
check(r.items.length === 1 && r.items[0].senderType === 'agent' && r.items[0].hit === 'sexta' && r.items[0].pre.includes('😀'), 'várias palavras: todas precisam estar na mensagem');
check((await busca('desconto procon')).data.items.length === 0, 'palavras que só aparecem em mensagens diferentes: nada');
r = (await busca('acordo assinado')).data;
check(r.items[0]?.where === 'file' && r.items[0].hit === 'acordo', 'acha pelo nome do arquivo');
await db.query(`UPDATE media SET transcript = 'o cliente prometeu pagar na quinta', "transcriptStatus" = 'done' WHERE id = $1`, [mediaId]);
r = (await busca('prometeu pagar')).data;
check(r.items[0]?.where === 'transcript' && r.items[0].hit === 'prometeu pagar', 'acha na transcrição (áudios e ligações)');
r = (await busca('oi de novo')).data;
check(r.items[0]?.current === true, 'inclui o atendimento atual, marcado');
check((await busca('x')).status === 400 && (await busca('oi', bruno, '&cursor=xx')).status === 400, 'pesquisa curta demais ou continuação inválida: recusada');
const corpo = (await db.query('SELECT body FROM messages WHERE "conversationId" = $1 LIMIT 1', [antigo.id])).rows[0].body;
check(corpo.startsWith('enc1:'), 'as mensagens pesquisadas estão cifradas no banco');

// ---- Quem não está no atendimento, e clientes diferentes
check((await http('GET', H, undefined, ana)).status === 404 && (await busca('oi', ana)).status === 404 && (await http('GET', `${H}/${antigo.id}/messages`, undefined, ana)).status === 404, 'quem não atende o cliente agora não usa o histórico');
const w = await visitor('Otávio Outro');
await w.say('oi'); await w.say('1'); await w.say('segredo do Otávio');
const outro = await openFor('Otávio', 'ana');
check((await http('GET', `${H}/${outro.id}/messages`, undefined, bruno)).status === 404, 'não abre conversa de outro cliente pelo histórico');
check((await http('GET', `${H}/${outro.id}/messages`, undefined, sup)).status === 404, 'nem o supervisor (ele abre direto, fora do histórico)');
check((await busca('segredo')).data.items.length === 0, 'a pesquisa não mistura clientes');
const alheia = (await db.query('SELECT id FROM messages WHERE "conversationId" = $1 LIMIT 1', [outro.id])).rows[0].id;
check((await http('GET', `${H}/${antigo.id}/messages?around=${alheia}`, undefined, bruno)).data.messages.length === 0, 'mensagem de referência de outra conversa não traz nada');

// ---- Permissão por usuário
const uBruno = users.find((u) => u.id === uid('bruno'));
check(uBruno.permissions.includes('history.read'), 'padrão: atendente lê o histórico do cliente');
await http('PATCH', `/api/users/${uBruno.id}`, { permissions: uBruno.permissions.filter((p) => p !== 'history.read') }, admin);
bruno = await login('bruno@teste.invalid');
const fechada = (await http('GET', H, undefined, bruno)).data[0];
check(fechada.canOpen === false && fechada.lastMessagePreview === null && fechada.aiInsights === null, 'sem a permissão: vê que o atendimento existiu, sem o conteúdo');
check((await http('GET', `${H}/${antigo.id}/messages`, undefined, bruno)).status === 404, 'sem a permissão: não abre');
check((await busca('negociacao')).data.items.length === 0 && (await busca('oi de novo')).data.items.length === 1, 'sem a permissão: pesquisa só no que é dele');
await http('PATCH', `/api/users/${uBruno.id}`, { permissions: uBruno.permissions }, admin);
bruno = await login('bruno@teste.invalid');

// ---- Auditoria
const logs = (await db.query(`SELECT action, "entityId", meta FROM audit_logs WHERE "userId" = $1 AND action LIKE 'history.%'`, [uBruno.id])).rows;
check(logs.some((l) => l.action === 'history.read' && l.entityId === antigo.id && l.meta.from === atual.id), 'auditoria: quem abriu qual atendimento, e a partir de qual');
check(logs.some((l) => l.action === 'history.search') && !JSON.stringify(logs).toLowerCase().includes('negociacao'), 'auditoria: registra a pesquisa sem guardar o texto procurado');

// ---- Volume: 12 mil mensagens e 25 atendimentos antigos
const base = (await db.query('SELECT "tenantId", "contactId", "channelId", "departmentId" FROM conversations WHERE id = $1', [antigo.id])).rows[0];
const cols = (await db.query(`SELECT column_name FROM information_schema.columns WHERE table_name = 'conversations' AND column_name NOT IN ('id', 'number', 'createdAt', 'status')`)).rows.map((x) => `"${x.column_name}"`).join(', ');
for (let i = 0; i < 25; i++) {
  await db.query(`INSERT INTO conversations (id, status, "createdAt", ${cols}) SELECT $2, 'closed', now() - ($3 || ' days')::interval, ${cols} FROM conversations WHERE id = $1`, [antigo.id, randomUUID(), 30 + i]);
}
const p1 = (await http('GET', H, undefined, bruno)).data;
const p2 = (await http('GET', `${H}?before=${encodeURIComponent(p1.at(-1).createdAt)}`, undefined, bruno)).data;
check(p1.length === 20 && p2.length === 6 && new Set([...p1, ...p2].map((x) => x.id)).size === 26, 'lista em páginas, sem repetir nem pular');

const longo = p2.at(-1).id;
// Datas repetidas de propósito (várias mensagens no mesmo instante): a página não pode perder nenhuma.
await db.query(`INSERT INTO messages ("tenantId", "conversationId", "senderType", type, body, "createdAt")
  SELECT $1, $2, 'contact', 'text', CASE WHEN g = 1 THEN 'agulha no palheiro' ELSE 'mensagem ' || g END, now() - interval '60 days' + ((g / 3) || ' seconds')::interval FROM generate_series(1, 12000) g`, [base.tenantId, longo]);
let cursor = '', achou = [], voltas = 0;
const t0 = Date.now();
do {
  r = (await busca('agulha', bruno, cursor ? `&cursor=${encodeURIComponent(cursor)}` : '')).data;
  achou.push(...r.items); cursor = r.next; voltas++;
} while (cursor && voltas < 10);
check(achou.length === 1 && voltas === 3, `acha a mensagem mais antiga entre 12 mil, em ${voltas} partes (${Date.now() - t0} ms)`);
let vistas = new Set(); cursor = ''; voltas = 0;
do {
  r = (await busca('mensagem 11', bruno, cursor ? `&cursor=${encodeURIComponent(cursor)}` : '')).data;
  r.items.forEach((x) => vistas.add(x.messageId)); cursor = r.next; voltas++;
} while (cursor && voltas < 12);
check(voltas === 12 && vistas.size === 12 * 30, 'muitos resultados: 30 por vez, sem repetir');

const alvo = achou[0].messageId;
const em = (await http('GET', `${H}/${longo}/messages?around=${alvo}`, undefined, bruno)).data;
// A primeira e a segunda mensagem têm a mesma hora: a ordem entre elas é a do identificador.
check(em.messages.slice(0, 2).some((x) => x.id === alvo) && em.hasBefore === false && em.hasAfter === true, 'abre direto na mensagem achada');
const ids = em.messages.map((m) => m.id);
let last = ids.at(-1), mais = true;
for (let i = 0; i < 5; i++) {
  const p = (await http('GET', `${H}/${longo}/messages?after=${last}`, undefined, bruno)).data;
  ids.push(...p.messages.map((m) => m.id)); last = ids.at(-1); mais = p.hasAfter;
}
const volta = (await http('GET', `${H}/${longo}/messages?before=${last}`, undefined, bruno)).data;
const certo = (await db.query('SELECT id FROM messages WHERE "conversationId" = $1 ORDER BY "createdAt", id LIMIT $2', [longo, ids.length])).rows.map((x) => x.id);
check(mais && JSON.stringify(ids) === JSON.stringify(certo), `rolar para frente traz todas, na ordem (${ids.length})`);
check(volta.hasBefore && volta.messages.length === 60 && volta.messages.at(-1).id === ids.at(-2), 'rolar para trás continua de onde estava');
check((await http('GET', `${H}/${longo}/messages`, undefined, bruno)).data.hasBefore === true, 'abrir pela lista mostra o fim da conversa, com o resto para carregar');

await db.end();
console.log(fails ? `\n${fails} falha(s)` : '\nHistórico: todos os testes passaram.');
process.exit(fails ? 1 : 0);
