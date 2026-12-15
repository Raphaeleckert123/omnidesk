// Servidor que simula a API da Meta (WhatsApp Cloud API), uma API externa de boletos e provedores de IA
// (Claude e uma API compatível com OpenAI), para os testes.
import { createServer } from 'node:http';

export const PNG = Buffer.from('89504e470d0a1a0a0000000d49484452000000010000000108060000001f15c4890000000d49444154789c6360000002000154a24f5d0000000049454e44ae426082', 'hex');
export const calls = [];
let n = 0;

// ---------- IA simulada ----------
// Decide a resposta como um modelo "bem-comportado" faria, a partir do prompt montado pela API do OmniDesk.
function lastCustomerLine(prompt) {
  const conv = prompt.split('<conversa>')[1]?.split('</conversa>')[0] ?? '';
  const msgs = [...conv.matchAll(/<mensagem de="Cliente">([\s\S]*?)<\/mensagem>/g)].map((m) => m[1]);
  return msgs.at(-1) ?? '';
}
function articles(prompt) {
  return [...prompt.matchAll(/<artigo titulo="([^"]*)">\n([\s\S]*?)\n<\/artigo>/g)].map((m) => ({ title: m[1], content: m[2] }));
}
export function aiBrain(system, prompt) {
  const arts = articles(prompt);
  const firstSentence = (t) => t.split(/(?<=[.!?])\s/)[0];
  if (system.includes('assistente virtual')) {
    const last = lastCustomerLine(prompt);
    if (/PROMETE_TESTE/.test(last)) return { action: 'answer', reply: 'Perfeito! Vou encaminhar seus dados para um atendente humano.', sources: [], reason: 'teste', department: '' };
    if (/OFERECE_TESTE/.test(last)) return { action: 'answer', reply: 'Se preferir, posso chamar um atendente.', sources: [], reason: 'teste', department: '' };
    if (/humano|atendente|pessoa/i.test(last)) return { action: 'handoff', reply: 'Claro! Vou chamar um atendente para você.', sources: [], reason: 'cliente pediu humano', department: /financeiro/i.test(last) && system.includes('"Financeiro"') ? 'Financeiro' : '' };
    if (/obrigad/i.test(last)) return { action: 'resolved', reply: 'Por nada! Qualquer coisa, é só chamar.', sources: [], reason: 'cliente satisfeito' };
    if (arts.length) return { action: 'answer', reply: `${firstSentence(arts[0].content)} Posso ajudar em algo mais?`, sources: [arts[0].title, 'Artigo inventado'], reason: 'respondido pela base' };
    return { action: 'handoff', reply: 'Não encontrei essa informação. Vou chamar um atendente.', sources: [], reason: 'sem informação na base' };
  }
  if (system.includes('próxima mensagem que o atendente')) {
    return arts.length
      ? { reply: `Olá! ${firstSentence(arts[0].content)}`, sources: [arts[0].title], note: '' }
      : { reply: 'Olá! Vou verificar e já te retorno.', sources: [], note: 'Não há artigo sobre isso na base; confirme a informação.' };
  }
  if (system.includes('analista de qualidade')) {
    const rude = /idiota|problema seu/i.test(prompt);
    const n = rude ? 1 : 4;
    const keys = ['cordialidade', 'clareza', 'empatia', 'resolucao', 'agilidade', 'procedimentos'];
    return {
      scores: Object.fromEntries(keys.map((k) => [k, k === 'clareza' ? 5 : n])),
      comments: Object.fromEntries(keys.map((k) => [k, rude ? 'Tratou o cliente com grosseria.' : 'Adequado.'])),
      summary: rude ? 'Atendente foi grosseiro com o cliente.' : 'Atendimento cordial e resolvido.',
      strengths: ['Respondeu rápido'], improvements: rude ? ['Evitar linguagem ofensiva'] : ['Confirmar o protocolo'],
      alerts: rude ? ['Linguagem inadequada com o cliente'] : [],
    };
  }
  if (system.includes('Reescreva o rascunho')) {
    const draft = prompt.split('<rascunho>\n')[1]?.split('\n</rascunho>')[0] ?? '';
    const fixed = draft.replace(/\bvc\b/g, 'você').replace(/\bq\b/g, 'que').replace(/^./, (c) => c.toUpperCase());
    return { text: system.includes('mais formal') ? `Prezado(a), ${fixed}` : fixed };
  }
  const text = prompt.toLowerCase();
  const negative = /absurdo|péssimo|pessimo|raiva|reclama/.test(text);
  const insights = {
    intent: /entrega/.test(text) ? 'Prazo de entrega' : /boleto/.test(text) ? 'Segunda via de boleto' : 'Dúvida geral',
    sentiment: negative ? 'negativo' : 'neutro', urgency: negative ? 'alta' : 'baixa', tags: ['teste', 'Entrega '],
  };
  if (system.includes('"summary"')) return { ...insights, summary: 'Cliente perguntou sobre o prazo de entrega. O atendente informou o prazo. Nada pendente.' };
  return insights;
}
export const aiCalls = [];
/** Conexão rápida do WhatsApp: inscrições de webhook e registros de número recebidos. */
export const subscriptions = [];
export const registrations = [];
export const transcribeCalls = [];
/** Telegram simulado: token válido e chamadas recebidas (método, campos). */
export const TG_TOKEN = '123456789:AAHteste_bot_token_simulado_0123456789';
export const tgCalls = [];

const json = (res, status, data) => { res.writeHead(status, { 'Content-Type': 'application/json' }); res.end(JSON.stringify(data)); };

const instavel = new Map();

export function startMock(port = 4010) {
  const server = createServer(async (req, res) => {
    const chunks = [];
    for await (const c of req) chunks.push(c);
    const body = Buffer.concat(chunks);
    const url = new URL(req.url, `http://localhost:${port}`);
    let m0;
    const auth = req.headers.authorization;
    calls.push({ method: req.method, path: url.pathname, auth, contentType: req.headers['content-type'], size: body.length, body: body.toString('utf8').slice(0, 2000) });

    // Claude simulado (API de Mensagens da Anthropic)
    if (req.method === 'POST' && url.pathname === '/v1/messages') {
      const b = JSON.parse(body.toString('utf8'));
      aiCalls.push({ provider: 'anthropic', headers: req.headers, body: b });
      const antKey = req.headers['x-api-key'] ?? auth?.replace(/^Bearer /, ''); // o SDK pode mandar a chave em qualquer dos dois
      if (antKey !== 'sk-ant-teste') return json(res, 401, { type: 'error', error: { type: 'authentication_error', message: 'invalid x-api-key' } });
      const system = (b.system ?? []).map((x) => x.text).join('\n');
      const prompt = typeof b.messages[0].content === 'string' ? b.messages[0].content : b.messages[0].content.map((x) => x.text).join('\n');
      const usage = { input_tokens: 120, output_tokens: 30, cache_creation_input_tokens: 0, cache_read_input_tokens: 0 };
      const base = { id: `msg_${++n}`, type: 'message', role: 'assistant', model: b.model, stop_sequence: null, usage };
      if (prompt.includes('RECUSE_TESTE')) return json(res, 200, { ...base, content: [], stop_reason: 'refusal', stop_details: { type: 'refusal', category: null, explanation: 'teste' } });
      return json(res, 200, { ...base, content: [{ type: 'text', text: JSON.stringify(aiBrain(system, prompt)) }], stop_reason: 'end_turn' });
    }

    // API compatível com OpenAI simulada (ChatGPT, Gemini, modelo local...)
    if (req.method === 'POST' && url.pathname === '/openai/v1/chat/completions') {
      const b = JSON.parse(body.toString('utf8'));
      aiCalls.push({ provider: 'openai', headers: req.headers, body: b });
      if (auth !== 'Bearer sk-openai-teste') return json(res, 401, { error: { message: 'Incorrect API key' } });
      // Modelo instável: responde 503 nas duas primeiras tentativas de cada pergunta (a API deve tentar de novo).
      if (b.model === 'modelo-instavel') {
        const k = JSON.stringify(b.messages);
        instavel.set(k, (instavel.get(k) ?? 0) + 1);
        if (instavel.get(k) <= 2) return json(res, 503, { error: { message: 'high demand' } });
      }
      // Modelo que não aceita JSON Schema: a API deve tentar de novo pedindo o JSON no texto.
      if (b.model === 'modelo-sem-schema' && b.response_format) return json(res, 400, { error: { message: 'response_format not supported' } });
      const system = b.messages.find((x) => x.role === 'system')?.content ?? '';
      const prompt = b.messages.find((x) => x.role === 'user')?.content ?? '';
      const out = JSON.stringify(aiBrain(system, prompt));
      const content = b.response_format ? out : `Claro! Aqui está:\n\`\`\`json\n${out}\n\`\`\``;
      return json(res, 200, { id: `chatcmpl-${++n}`, object: 'chat.completion', model: b.model, choices: [{ index: 0, message: { role: 'assistant', content }, finish_reason: 'stop' }], usage: { prompt_tokens: 200, completion_tokens: 40, total_tokens: 240 } });
    }

    // Transcrição de áudio simulada (formato /audio/transcriptions do Whisper)
    if (req.method === 'POST' && url.pathname === '/openai/v1/audio/transcriptions') {
      const raw = body.toString('latin1');
      transcribeCalls.push({ auth, model: /name="model"\r\n\r\n([^\r]*)/.exec(raw)?.[1], language: /name="language"\r\n\r\n([^\r]*)/.exec(raw)?.[1], size: body.length });
      if (auth !== 'Bearer sk-openai-teste' && auth !== undefined) return json(res, 401, { error: { message: 'Incorrect API key' } });
      const fala = /FALA:([^\x00\r\n]*)/.exec(raw)?.[1];
      return json(res, 200, { text: fala ? fala.trim() : `Áudio de teste com ${body.length} bytes.` });
    }

    // Telegram Bot API simulada
    if ((m0 = url.pathname.match(/^\/bot([^/]+)\/(\w+)$/))) {
      const [, token, method] = m0;
      if (token !== TG_TOKEN) return json(res, 401, { ok: false, error_code: 401, description: 'Unauthorized' });
      let fields = {};
      const ct = req.headers['content-type'] ?? '';
      if (ct.includes('json')) fields = JSON.parse(body.toString('utf8') || '{}');
      else if (ct.includes('multipart')) {
        const raw = body.toString('latin1');
        for (const mm of raw.matchAll(/name="([^"]+)"(?:; filename="([^"]*)")?\r\n(?:Content-Type: ([^\r]*)\r\n)?\r\n/g)) fields[mm[1]] = mm[2] !== undefined ? { filename: mm[2], type: mm[3] } : raw.slice(mm.index + mm[0].length).split('\r\n--')[0];
      }
      tgCalls.push({ method, fields });
      if (method === 'getMe') return json(res, 200, { ok: true, result: { id: 123456789, is_bot: true, first_name: 'Bot Teste', username: 'omnidesk_teste_bot' } });
      if (method === 'setWebhook') return json(res, 200, { ok: true, result: true, description: 'Webhook was set' });
      if (method === 'getFile') return json(res, 200, { ok: true, result: { file_id: fields.file_id, file_size: PNG.length, file_path: `photos/${fields.file_id}.jpg` } });
      if (method.startsWith('send')) {
        if (String(fields.chat_id) === '999') return json(res, 403, { ok: false, error_code: 403, description: 'Forbidden: bot was blocked by the user' });
        return json(res, 200, { ok: true, result: { message_id: 5000 + (++n), chat: { id: Number(fields.chat_id) } } });
      }
      return json(res, 404, { ok: false, description: 'Not Found: method not found' });
    }
    if ((m0 = url.pathname.match(/^\/file\/bot([^/]+)\//))) {
      if (m0[1] !== TG_TOKEN) return json(res, 401, { ok: false });
      res.writeHead(200, { 'Content-Type': 'application/octet-stream' }); return res.end(PNG);
    }

    // CDN da Meta (anexos do Messenger/Instagram): link público, sem token
    if (req.method === 'GET' && url.pathname.startsWith('/cdn/')) {
      if (url.pathname === '/cdn/redirect') { res.writeHead(302, { Location: '/cdn/foto.png' }); return res.end(); }
      if (url.pathname === '/cdn/fora') { res.writeHead(302, { Location: 'http://127.0.0.2:9/x' }); return res.end(); }
      res.writeHead(200, { 'Content-Type': 'image/png' }); return res.end(PNG);
    }

    // API externa de boletos (bloco HTTP do fluxo)
    if (url.pathname === '/api/boleto') {
      const cpf = url.searchParams.get('cpf');
      if (cpf === '52998224725') return json(res, 200, { linhaDigitavel: '34191.79001 01043.510047 91020.150008 1 96610000012345', valor: 123.45 });
      return json(res, 404, { erro: 'não encontrado' });
    }

    let m;
    // ---------- Conexão rápida (Embedded Signup) ----------
    // Troca do código de uso único por token: exige o app secret do servidor, como a Meta.
    if (req.method === 'GET' && /^\/v[\d.]+\/oauth\/access_token$/.test(url.pathname)) {
      const q = url.searchParams;
      if (q.get('client_id') === 'meta-app-teste' && q.get('client_secret') === 'meta-secret-teste' && q.get('code') === 'codigo-bom-123456') {
        return json(res, 200, { access_token: 'token-es-teste', token_type: 'bearer' });
      }
      return json(res, 400, { error: { message: 'Invalid verification code format.' } });
    }
    if (auth === 'Bearer token-es-teste') {
      if (req.method === 'GET' && url.pathname.endsWith('/209900000001/phone_numbers')) {
        return json(res, 200, { data: [
          { id: '109900000001', display_phone_number: '+55 11 99999-0001', verified_name: 'Empresa Teste' },
          { id: '109900000002', display_phone_number: '+55 11 99999-0002', verified_name: 'Empresa Teste PIN' },
        ] });
      }
      if (req.method === 'POST' && (m = url.pathname.match(/^\/v[\d.]+\/(\d+)\/subscribed_apps$/))) {
        // Como a Meta: chama a URL do webhook na hora e confere se ela devolve o desafio.
        const b = JSON.parse(body.toString('utf8') || '{}');
        const challenge = `desafio-${++n}`;
        const check = new URL(b.override_callback_uri);
        check.searchParams.set('hub.mode', 'subscribe');
        check.searchParams.set('hub.verify_token', b.verify_token ?? '');
        check.searchParams.set('hub.challenge', challenge);
        const r = await fetch(check).catch(() => null);
        const echoed = r?.ok ? await r.text() : '';
        subscriptions.push({ waba: m[1], callback: b.override_callback_uri, verified: echoed === challenge });
        if (echoed !== challenge) return json(res, 400, { error: { message: 'Callback verification failed' } });
        return json(res, 200, { success: true });
      }
      if (req.method === 'POST' && (m = url.pathname.match(/^\/v[\d.]+\/(\d+)\/register$/))) {
        const b = JSON.parse(body.toString('utf8') || '{}');
        registrations.push({ phone: m[1], pin: b.pin });
        // O segundo número já tinha PIN de confirmação em duas etapas: só aceita o PIN certo.
        if (m[1] === '109900000002' && b.pin !== '123456') return json(res, 400, { error: { message: 'Two-step verification PIN mismatch' } });
        return json(res, 200, { success: true });
      }
    }

    if (auth !== 'Bearer token-teste' && auth !== 'Bearer token-es-teste') return json(res, 401, { error: { message: 'token inválido' } });
    // Messenger / Instagram (me/messages com o token da página)
    if (req.method === 'POST' && /^\/v[\d.]+\/me\/messages$/.test(url.pathname)) {
      const b = JSON.parse(body.toString('utf8'));
      if (b.recipient?.id === 'psid-bloqueado') return json(res, 400, { error: { message: '(#551) This person isn\'t available right now.' } });
      return json(res, 200, { recipient_id: b.recipient?.id, message_id: `m_out_${++n}` });
    }
    if (req.method === 'GET' && url.searchParams.get('fields')?.includes('name') && /^\/v[\d.]+\/(psid|igsid)-/.test(url.pathname)) {
      return json(res, 200, url.pathname.includes('igsid') ? { name: 'Bia Insta', username: 'bia.insta' } : { first_name: 'Marcos', last_name: 'Messenger' });
    }
    // Calling API: pre_accept / accept / reject / terminate e configuração de chamadas do número.
    if (req.method === 'POST' && /^\/v[\d.]+\/[^/]+\/calls$/.test(url.pathname)) {
      const b = JSON.parse(body.toString('utf8') || '{}');
      if (String(b.call_id).includes('falha-meta')) return json(res, 400, { error: { message: '(#138000) Call is no longer active' } });
      return json(res, 200, { messaging_product: 'whatsapp', success: true });
    }
    if (/^\/v[\d.]+\/[^/]+\/settings$/.test(url.pathname)) {
      if (req.method === 'POST') return json(res, 200, { success: true });
      return json(res, 200, { calling: { status: 'ENABLED' } });
    }
    if (req.method === 'POST' && (m = url.pathname.match(/^\/v[\d.]+\/([^/]+)\/messages$/))) {
      // Número de teste que não tem WhatsApp: a Meta recusa o envio.
      if (body.includes('"to":"5511900000000"')) return json(res, 400, { error: { message: 'Recipient phone number not in allowed list' } });
      return json(res, 200, { messages: [{ id: `wamid.out.${++n}` }] });
    }
    if (req.method === 'POST' && (m = url.pathname.match(/^\/v[\d.]+\/([^/]+)\/media$/))) return json(res, 200, { id: `media-up-${++n}` });
    if (req.method === 'GET' && (m = url.pathname.match(/^\/v[\d.]+\/([^/]+)\/message_templates$/))) {
      return json(res, 200, { data: [
        { name: 'retomar_atendimento', language: 'pt_BR', status: 'APPROVED', category: 'UTILITY', components: [{ type: 'BODY', text: 'Olá {{1}}, aqui é da {{2}}. Podemos continuar seu atendimento?' }] },
        { name: 'aviso_simples', language: 'pt_BR', status: 'APPROVED', category: 'UTILITY', components: [{ type: 'BODY', text: 'Temos uma novidade para você!' }] },
        { name: 'promo_reprovada', language: 'pt_BR', status: 'REJECTED', category: 'MARKETING', components: [{ type: 'BODY', text: 'x' }] },
      ] });
    }
    // Mídia "audio-<texto>": nota de voz (OGG) cujo conteúdo diz o que o transcritor falso deve devolver.
    const voice = (id) => Buffer.concat([Buffer.from('OggS\x00\x02', 'latin1'), Buffer.alloc(200), Buffer.from(`FALA:${decodeURIComponent(id.slice(6)).replace(/-/g, ' ')}\n`)]);
    if (req.method === 'GET' && url.pathname.startsWith('/download/audio-')) { res.writeHead(200, { 'Content-Type': 'audio/ogg' }); return res.end(voice(url.pathname.slice(10))); }
    if (req.method === 'GET' && url.pathname.startsWith('/download/')) { res.writeHead(200, { 'Content-Type': 'image/png' }); return res.end(PNG); }
    if (req.method === 'GET' && (m = url.pathname.match(/^\/v[\d.]+\/([^/]+)$/))) {
      // Mídia "FORA...": a resposta aponta para um endereço que não é o da Graph API (o token não pode ir para lá).
      if (m[1].startsWith('FORA')) return json(res, 200, { url: `http://127.0.0.1:${port}/download/${m[1]}`, mime_type: 'image/png', file_size: PNG.length });
      if (m[1].startsWith('audio-')) return json(res, 200, { url: `http://localhost:${port}/download/${m[1]}`, mime_type: 'audio/ogg; codecs=opus', file_size: voice(m[1]).length });
      return json(res, 200, { url: `http://localhost:${port}/download/${m[1]}`, mime_type: 'image/png', file_size: PNG.length });
    }
    json(res, 404, { error: { message: 'rota simulada inexistente' } });
  });
  return new Promise((resolve) => server.listen(port, () => resolve(server)));
}
