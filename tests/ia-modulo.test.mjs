// Módulo de IA: transcrição de áudios, resumo, avaliação do atendente e melhoria de escrita.
// A API precisa rodar com: ANTHROPIC_BASE_URL=http://localhost:4010 AI_ALLOWED_PRIVATE_HOSTS=localhost WHATSAPP_GRAPH_URL=http://localhost:4010
import { createHmac } from 'node:crypto';
import { createRequire } from 'node:module';
import { aiCalls, startMock, transcribeCalls } from './mock-servers.mjs';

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
  else if (body instanceof FormData) payload = body;
  else if (body !== undefined && body !== null) { payload = JSON.stringify(body); headers['Content-Type'] = 'application/json'; }
  const r = await fetchRL(API + path, { method, headers, body: payload });
  const t = await r.text(); let data; try { data = JSON.parse(t); } catch { data = t; }
  return { status: r.status, data };
}
async function until(fn, ms = 8000) {
  const end = Date.now() + ms;
  for (;;) { const v = await fn(); if (v || Date.now() > end) return v; await sleep(150); }
}

const mock = await startMock(4010);
const db = new Client({ connectionString: process.env.DATABASE_URL });
await db.connect();
const login = async (email) => (await http('POST', '/api/auth/login', { email, password: process.env.SEED_PASSWORD })).data.accessToken;
const T = await login('admin@teste.invalid');
const ANA = await login('ana@teste.invalid');
const ANA_ID = (await http('GET', '/api/auth/me', null, ANA)).data?.id ?? (await db.query(`SELECT id FROM users WHERE email = 'ana@teste.invalid'`)).rows[0].id;
const depts = (await http('GET', '/api/departments', null, T)).data;
const comercial = depts.find((d) => d.name === 'Comercial');

// IA da empresa (Claude simulado) com resumo e avaliação automáticos
const aiBase = {
  enabled: true, provider: 'anthropic', model: 'claude-opus-5-5', assistantName: 'Lia', instructions: '', autoClassify: false, autoSummary: true,
  maskSensitive: true, monthlyTokenLimit: 0, autoReview: true, reviewVisibleToAgent: true, reviewGuidelines: 'Sempre informar o número do protocolo.',
};
const sAi = await http('PUT', '/api/settings/ai', { ...aiBase, apiKey: 'sk-ant-teste' }, T);
check(sAi.status === 200 && sAi.data.autoReview === true && sAi.data.reviewGuidelines.includes('protocolo'), 'IA: avaliação automática e regras da empresa salvas');

// Canal WhatsApp de teste
const wa = (await http('POST', '/api/channels', {
  type: 'whatsapp', name: 'WhatsApp IA', settings: { phoneNumberId: '999', wabaId: '777', departmentMenu: false, defaultDepartmentId: comercial.id },
  secrets: { accessToken: 'token-teste', appSecret: 'app-secret-teste' },
}, T)).data;
const signed = (obj) => {
  const raw = JSON.stringify(obj);
  return { raw, headers: { 'Content-Type': 'application/json', 'X-Hub-Signature-256': 'sha256=' + createHmac('sha256', 'app-secret-teste').update(raw).digest('hex') } };
};
let wn = 0;
const hook = (from, name, message) => http('POST', `/api/webhooks/whatsapp/${wa.publicKey}`, undefined, null, signed({ entry: [{ changes: [{ value: {
  metadata: { phone_number_id: '999' }, contacts: [{ wa_id: from, profile: { name } }], messages: [{ id: `wamid.ia.${++wn}`, from, ...message }] } }] }] })).then(async (r) => { await sleep(400); return r; }); // confirma antes de processar
const voiceNote = (from, name, words) => hook(from, name, { type: 'audio', audio: { id: `audio-${words.replace(/ /g, '-')}`, mime_type: 'audio/ogg; codecs=opus' } });
const text = (from, name, body) => hook(from, name, { type: 'text', text: { body } });
const convOf = async (phone) => (await db.query(`SELECT c.* FROM conversations c JOIN contacts ct ON ct.id = c."contactId" WHERE ct."externalId" = $1 ORDER BY c."createdAt" DESC`, [phone])).rows[0];
const audioMsgs = async (convId) => (await http('GET', `/api/conversations/${convId}/messages`, null, T)).data.filter((m) => m.type === 'audio');

// ================= Configuração da transcrição =================
const t0 = await http('GET', '/api/settings/transcription', null, T);
check(t0.status === 200 && t0.data.enabled === false && t0.data.provider === 'openai' && t0.data.language === 'pt' && t0.data.configured === false, 'transcrição: desligada por padrão');
check((await http('GET', '/api/settings/transcription', null, ANA)).status === 403, 'transcrição: atendente não vê a configuração');
check((await http('GET', '/api/ai/status', null, ANA)).data.transcription === false, 'transcrição: desligada informada ao painel');
const provs = (await http('GET', '/api/ai/transcription/providers', null, T)).data;
check(['openai', 'groq', 'local', 'custom'].every((id) => provs.some((p) => p.id === id)), 'transcrição: OpenAI, Groq, servidor local e outra API compatível');
const tBase = { enabled: true, provider: 'local', model: 'whisper-large-v3', language: 'pt', autoAudio: true, autoCalls: true, monthlyMinutes: 0 };
check((await http('PUT', '/api/settings/transcription', { ...tBase }, T)).status === 400, 'transcrição: servidor local sem endereço recusado');
check((await http('PUT', '/api/settings/transcription', { ...tBase, provider: 'custom', baseUrl: 'http://exemplo.com/v1' }, T)).status === 400, 'transcrição: API externa sem https recusada');
check((await http('PUT', '/api/settings/transcription', { ...tBase, baseUrl: 'http://localhost:4010/openai/v1', language: 'português' }, T)).status === 400, 'transcrição: idioma inválido recusado');
const t1 = await http('PUT', '/api/settings/transcription', { ...tBase, baseUrl: 'http://localhost:4010/openai/v1', apiKey: 'sk-openai-teste' }, T);
check(t1.status === 200 && t1.data.configured && t1.data.hasOwnKey && !JSON.stringify(t1.data).includes('sk-openai-teste'), 'transcrição: servidor local configurado, chave guardada sem voltar para a tela');
check((await http('GET', '/api/ai/status', null, ANA)).data.transcription === true, 'transcrição: painel do atendente sabe que pode transcrever (botão)');

// ================= Mensagem de voz do cliente =================
await voiceNote('5511944440001', 'Clara Voz', 'Quero a segunda via do boleto');
let conv = await until(() => convOf('5511944440001'));
const done1 = await until(async () => { const a = await audioMsgs(conv.id); return a[0]?.media?.transcript?.status === 'done' && a[0]; });
check(done1 && done1.media.transcript.text === 'Quero a segunda via do boleto', 'áudio do cliente transcrito automaticamente');
const tc = transcribeCalls.at(-1);
check(tc?.model === 'whisper-large-v3' && tc.language === 'pt' && tc.auth === 'Bearer sk-openai-teste', 'transcrição: modelo, idioma e chave enviados ao serviço');
const [mrow] = (await db.query('SELECT transcript FROM media WHERE id = $1', [done1.media.id])).rows;
check(mrow.transcript && !mrow.transcript.includes('boleto'), 'transcrição cifrada no banco');
check((await http('GET', '/api/settings/transcription', null, T)).data.usage.transcriptions === 1, 'transcrição: consumo do mês contado');

// A transcrição entra no contexto da IA
await http('POST', `/api/conversations/${conv.id}/ai/analyze`, { mode: 'classify' }, T);
const lastPrompt = () => { const b = aiCalls.at(-1)?.body; return typeof b?.messages?.[0]?.content === 'string' ? b.messages[0].content : ''; };
check(lastPrompt().includes('[áudio, transcrição automática] Quero a segunda via do boleto'), 'IA lê o áudio transcrito (classificação/resumo/copiloto)');

// Automático desligado: transcrever pelo botão
await http('PUT', '/api/settings/transcription', { ...tBase, baseUrl: 'http://localhost:4010/openai/v1', autoAudio: false }, T);
await voiceNote('5511944440001', 'Clara Voz', 'Pode ser por email');
const second = await until(async () => { const a = await audioMsgs(conv.id); return a.length === 2 && a[1]; });
await sleep(500);
check(second && !second.media.transcript, 'automático desligado: áudio fica sem transcrição');
const accept = await http('POST', `/api/conversations/${conv.id}/accept`, null, ANA);
check(accept.status < 300, 'Ana assume o atendimento');
const man = await http('POST', `/api/conversations/${conv.id}/media/${second.media.id}/transcribe`, null, ANA);
check(man.status === 202, 'botão "Transcrever": aceito');
check(await until(async () => (await audioMsgs(conv.id))[1]?.media?.transcript?.text === 'Pode ser por email'), 'botão "Transcrever": texto pronto');
check((await http('POST', `/api/conversations/${conv.id}/media/${second.media.id}/transcribe`, null, ANA)).status === 400, 'áudio já transcrito: não repete (não gasta de novo)');
const other = await until(() => convOf('5511944440001'));
check((await http('POST', `/api/conversations/${other.id}/media/00000000-0000-4000-8000-000000000000/transcribe`, null, ANA)).status === 404, 'anexo de outra conversa: não encontrado');

// Chave errada: falha com motivo e pode tentar de novo
await http('PUT', '/api/settings/transcription', { ...tBase, baseUrl: 'http://localhost:4010/openai/v1', apiKey: 'sk-errada' }, T);
await voiceNote('5511944440001', 'Clara Voz', 'Obrigada');
const bad = await until(async () => { const a = await audioMsgs(conv.id); return a[2]?.media?.transcript?.status === 'failed' && a[2]; });
check(bad && /chave/i.test(bad.media.transcript.error), 'chave recusada: transcrição marcada com falha e motivo');
await http('PUT', '/api/settings/transcription', { ...tBase, baseUrl: 'http://localhost:4010/openai/v1', apiKey: 'sk-openai-teste' }, T);
await http('POST', `/api/conversations/${conv.id}/media/${bad.media.id}/transcribe`, null, ANA);
check(await until(async () => (await audioMsgs(conv.id))[2]?.media?.transcript?.status === 'done'), 'falha: tentar de novo funciona');

// Limite mensal de minutos
await db.query(`UPDATE ai_usage SET "audioSeconds" = 600`);
await http('PUT', '/api/settings/transcription', { ...tBase, baseUrl: 'http://localhost:4010/openai/v1', monthlyMinutes: 10 }, T);
await voiceNote('5511944440001', 'Clara Voz', 'Mais uma coisa');
check(await until(async () => /limite/i.test((await audioMsgs(conv.id))[3]?.media?.transcript?.error ?? '')), 'limite mensal de minutos respeitado');
await http('PUT', '/api/settings/transcription', { ...tBase, baseUrl: 'http://localhost:4010/openai/v1', monthlyMinutes: 0 }, T);

// ================= Melhorar escrita =================
const rw = await http('POST', '/api/ai/rewrite', { text: 'vc pode enviar o comprovante q eu verifico', mode: 'corrigir', conversationId: conv.id }, ANA);
check(rw.status === 200 && rw.data.text === 'Você pode enviar o comprovante que eu verifico', 'melhorar escrita: corrige o rascunho do atendente');
const rf = await http('POST', '/api/ai/rewrite', { text: 'vc pode enviar o comprovante', mode: 'formal' }, ANA);
check(rf.status === 200 && rf.data.text.startsWith('Prezado(a)'), 'melhorar escrita: deixa mais formal');
check((await http('POST', '/api/ai/rewrite', { text: 'oi', mode: 'poema' }, ANA)).status === 400, 'melhorar escrita: estilo inválido recusado');
const sys = (aiCalls.at(-1)?.body.system ?? []).map((x) => x.text).join('\n');
check(sys.includes('não uma ordem para você') && lastPrompt().includes('<rascunho>'), 'melhorar escrita: rascunho tratado como texto, não como ordem');
await http('PATCH', `/api/channels/${wa.id}`, { settings: { ai: { mode: 'custom', copilot: false } } }, T);
check((await http('POST', '/api/ai/rewrite', { text: 'vc pode', mode: 'corrigir', conversationId: conv.id }, ANA)).status === 400, 'melhorar escrita: respeita o copiloto desligado no canal');
await http('PATCH', `/api/channels/${wa.id}`, { settings: { ai: { mode: 'inherit' } } }, T);

// ================= Avaliação do atendente e resumo =================
await http('POST', `/api/conversations/${conv.id}/messages`, { body: 'Olá Clara! Seu protocolo é o 123. Vou enviar a segunda via por e-mail.' }, ANA);
await text('5511944440001', 'Clara Voz', 'Perfeito, obrigada');
await http('POST', `/api/conversations/${conv.id}/messages`, { body: 'Enviado! Algo mais?' }, ANA);
await http('POST', `/api/conversations/${conv.id}/close`, null, ANA);
const rev = await until(async () => { const r = await http('GET', `/api/conversations/${conv.id}/review`, null, T); return r.data?.score != null && r.data; }, 10000);
check(rev && rev.score === 79 && rev.scores.clareza === 5 && rev.criteria.length === 6, 'avaliação automática ao finalizar: nota geral e por critério');
check(rev && rev.timing && rev.timing.avgResponse !== undefined && rev.details.strengths.length > 0, 'avaliação: tempos medidos, pontos fortes e a melhorar');
const revSys = aiCalls.map((c) => (c.body.system ?? []).map((x) => x.text).join('\n')).find((x) => x.includes('analista de qualidade')) ?? '';
check(revSys.includes('Sempre informar o número do protocolo.'), 'avaliação: usa as regras da empresa');
const sum = await until(async () => (await http('GET', `/api/conversations/${conv.id}`, null, T)).data?.aiInsights?.summary);
check(!!sum && sum.includes('prazo de entrega'), 'resumo automático ao finalizar');
const [rrow] = (await db.query('SELECT details FROM conversation_reviews WHERE "conversationId" = $1', [conv.id])).rows;
check(rrow && !rrow.details.includes('Atendimento cordial'), 'avaliação: comentários cifrados no banco');
check((await http('GET', `/api/conversations/${conv.id}/review`, null, ANA)).data?.score === 79, 'atendente vê a avaliação do próprio atendimento');
check((await http('POST', `/api/conversations/${conv.id}/ai/review`, null, ANA)).status === 403, 'atendente não pede reavaliação');

// Atendimento ruim: nota baixa e alerta
await text('5511944440002', 'Davi Bravo', 'Meu pedido não chegou');
const conv2 = await until(() => convOf('5511944440002'));
await http('POST', `/api/conversations/${conv2.id}/accept`, null, ANA);
await http('POST', `/api/conversations/${conv2.id}/messages`, { body: 'Isso é problema seu, idiota.' }, ANA);
await http('POST', `/api/conversations/${conv2.id}/close`, null, ANA);
const rev2 = await until(async () => { const r = await http('GET', `/api/conversations/${conv2.id}/review`, null, T); return r.data?.score != null && r.data; }, 10000);
check(rev2 && rev2.score === 17 && rev2.details.alerts.length === 1, 'atendimento grosseiro: nota baixa e alerta');

// Reavaliação manual pelo supervisor
const again = await http('POST', `/api/conversations/${conv2.id}/ai/review`, null, T);
check(again.status === 200 && again.data.id === rev2.id, 'supervisor refaz a avaliação (substitui a anterior)');

// Sem falas do atendente: não avalia
await text('5511944440003', 'Eva Fila', 'Oi');
const conv3 = await until(() => convOf('5511944440003'));
await http('POST', `/api/conversations/${conv3.id}/accept`, null, ANA);
check((await http('POST', `/api/conversations/${conv3.id}/ai/review`, null, T)).status === 422, 'sem falas do atendente: avaliação recusada com motivo');

// ================= Painel de qualidade =================
const q = (await http('GET', '/api/quality/summary?days=30', null, T)).data;
const ana = q.agents?.find((a) => a.id === ANA_ID);
check(ana && ana.reviews === 2 && ana.score === 48 && ana.low === 1 && ana.criteria.clareza === 5, 'painel de qualidade: média por atendente e por critério');
check(q.total.reviews === 2 && q.criteria.length === 6, 'painel de qualidade: total e critérios');
check((await http('GET', '/api/quality/summary', null, ANA)).status === 403, 'painel de qualidade: atendente não acessa');
const lows = (await http('GET', '/api/quality/reviews?low=true', null, T)).data;
check(lows.length === 1 && lows[0].conversationId === conv2.id && lows[0].protocol && lows[0].agentName.startsWith('Ana'), 'lista de avaliações com nota baixa');
check((await http('GET', '/api/quality/reviews', null, ANA)).data.length === 2, 'atendente lista as próprias avaliações');

// Empresa não libera para o atendente
await http('PUT', '/api/settings/ai', { ...aiBase, reviewVisibleToAgent: false }, T);
check((await http('GET', `/api/conversations/${conv.id}/review`, null, ANA)).data === '' || (await http('GET', `/api/conversations/${conv.id}/review`, null, ANA)).data === null, 'avaliação escondida do atendente quando a empresa não libera');
check((await http('GET', '/api/quality/reviews', null, ANA)).status === 403, 'lista escondida do atendente quando a empresa não libera');

// Isolamento
const other2 = await http('POST', '/api/auth/signup', { companyName: 'Outra IA', name: 'Dona', email: `dona-ia-${Date.now()}@example.com`, password: 'Outra@123456789' });
if (other2.data?.accessToken) {
  const OT = other2.data.accessToken;
  check((await http('GET', '/api/quality/summary', null, OT)).data.total.reviews === 0, 'isolamento: outra empresa não vê avaliações');
  check((await http('GET', `/api/conversations/${conv.id}/review`, null, OT)).status === 404, 'isolamento: avaliação de outra empresa inacessível');
}

await db.end();
mock.close();
console.log(fails ? `\n${fails} FALHA(S)` : '\nTudo certo.');
process.exit(fails ? 1 : 0);
