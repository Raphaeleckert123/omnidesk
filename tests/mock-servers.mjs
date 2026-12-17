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
    if (/humano|atendente|pessoa/i.test(last)) return { action: 'handoff', reply: 'Claro! Vou chamar um atendente para você.', sources: [], reason: 'cliente pediu humano' };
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
export const transcribeCalls = [];

const json = (res, status, data) => { res.writeHead(status, { 'Content-Type': 'application/json' }); res.end(JSON.stringify(data)); };

export function startMock(port = 4010) {
  const server = createServer(async (req, res) => {
    const chunks = [];
    for await (const c of req) chunks.push(c);
    const body = Buffer.concat(chunks);
    const url = new URL(req.url, `http://localhost:${port}`);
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

    // API externa de boletos (bloco HTTP do fluxo)
    if (url.pathname === '/api/boleto') {
      const cpf = url.searchParams.get('cpf');
      if (cpf === '52998224725') return json(res, 200, { linhaDigitavel: '34191.79001 01043.510047 91020.150008 1 96610000012345', valor: 123.45 });
      return json(res, 404, { erro: 'não encontrado' });
    }

    if (auth !== 'Bearer token-teste') return json(res, 401, { error: { message: 'token inválido' } });
    let m;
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
      if (m[1].startsWith('audio-')) return json(res, 200, { url: `http://localhost:${port}/download/${m[1]}`, mime_type: 'audio/ogg; codecs=opus', file_size: voice(m[1]).length });
      return json(res, 200, { url: `http://localhost:${port}/download/${m[1]}`, mime_type: 'image/png', file_size: PNG.length });
    }
    json(res, 404, { error: { message: 'rota simulada inexistente' } });
  });
  return new Promise((resolve) => server.listen(port, () => resolve(server)));
}
