// Servidor que simula a API da Meta (WhatsApp Cloud API) e uma API externa de boletos, para os testes.
import { createServer } from 'node:http';

export const PNG = Buffer.from('89504e470d0a1a0a0000000d49484452000000010000000108060000001f15c4890000000d49444154789c6360000002000154a24f5d0000000049454e44ae426082', 'hex');
export const calls = [];
let n = 0;

const json = (res, status, data) => { res.writeHead(status, { 'Content-Type': 'application/json' }); res.end(JSON.stringify(data)); };

export function startMock(port = 4010) {
  const server = createServer(async (req, res) => {
    const chunks = [];
    for await (const c of req) chunks.push(c);
    const body = Buffer.concat(chunks);
    const url = new URL(req.url, `http://localhost:${port}`);
    const auth = req.headers.authorization;
    calls.push({ method: req.method, path: url.pathname, auth, contentType: req.headers['content-type'], size: body.length, body: body.toString('utf8').slice(0, 2000) });

    // API externa de boletos (bloco HTTP do fluxo)
    if (url.pathname === '/api/boleto') {
      const cpf = url.searchParams.get('cpf');
      if (cpf === '52998224725') return json(res, 200, { linhaDigitavel: '34191.79001 01043.510047 91020.150008 1 96610000012345', valor: 123.45 });
      return json(res, 404, { erro: 'não encontrado' });
    }

    if (auth !== 'Bearer token-teste') return json(res, 401, { error: { message: 'token inválido' } });
    let m;
    if (req.method === 'POST' && (m = url.pathname.match(/^\/v[\d.]+\/([^/]+)\/messages$/))) return json(res, 200, { messages: [{ id: `wamid.out.${++n}` }] });
    if (req.method === 'POST' && (m = url.pathname.match(/^\/v[\d.]+\/([^/]+)\/media$/))) return json(res, 200, { id: `media-up-${++n}` });
    if (req.method === 'GET' && (m = url.pathname.match(/^\/v[\d.]+\/([^/]+)\/message_templates$/))) {
      return json(res, 200, { data: [
        { name: 'retomar_atendimento', language: 'pt_BR', status: 'APPROVED', category: 'UTILITY', components: [{ type: 'BODY', text: 'Olá {{1}}, aqui é da {{2}}. Podemos continuar seu atendimento?' }] },
        { name: 'aviso_simples', language: 'pt_BR', status: 'APPROVED', category: 'UTILITY', components: [{ type: 'BODY', text: 'Temos uma novidade para você!' }] },
        { name: 'promo_reprovada', language: 'pt_BR', status: 'REJECTED', category: 'MARKETING', components: [{ type: 'BODY', text: 'x' }] },
      ] });
    }
    if (req.method === 'GET' && url.pathname.startsWith('/download/')) { res.writeHead(200, { 'Content-Type': 'image/png' }); return res.end(PNG); }
    if (req.method === 'GET' && (m = url.pathname.match(/^\/v[\d.]+\/([^/]+)$/))) {
      return json(res, 200, { url: `http://localhost:${port}/download/${m[1]}`, mime_type: 'image/png', file_size: PNG.length });
    }
    json(res, 404, { error: { message: 'rota simulada inexistente' } });
  });
  return new Promise((resolve) => server.listen(port, () => resolve(server)));
}
