// Ponte compatível com a API da OpenAI: guarda cada pedido em disco e espera a resposta escrita pelo Claude desta sessão.
import { createServer } from 'node:http';
import { mkdirSync, writeFileSync, existsSync, readFileSync, appendFileSync } from 'node:fs';
const DIR = process.argv[2];
mkdirSync(`${DIR}/pedidos`, { recursive: true }); mkdirSync(`${DIR}/respostas`, { recursive: true });
let seq = 0;
createServer(async (req, res) => {
  let body = ''; for await (const c of req) body += c;
  const id = String(++seq).padStart(3, '0');
  const j = JSON.parse(body);
  writeFileSync(`${DIR}/pedidos/${id}.json`, JSON.stringify(j, null, 1));
  appendFileSync(`${DIR}/log.txt`, `${new Date().toISOString()} pedido ${id} (${j.response_format?.json_schema?.name ?? 'sem schema'})\n`);
  const f = `${DIR}/respostas/${id}.json`;
  const t0 = Date.now();
  while (!existsSync(f)) {
    if (Date.now() - t0 > 270_000) { res.writeHead(504); return res.end('{"error":"sem resposta"}'); }
    await new Promise((r) => setTimeout(r, 300));
  }
  const content = readFileSync(f, 'utf8');
  const inTok = Math.round(body.length / 4), outTok = Math.round(content.length / 4);
  res.writeHead(200, { 'content-type': 'application/json' });
  res.end(JSON.stringify({ id: `ponte-${id}`, object: 'chat.completion', model: j.model,
    choices: [{ index: 0, finish_reason: 'stop', message: { role: 'assistant', content } }],
    usage: { prompt_tokens: inTok, completion_tokens: outTok, total_tokens: inTok + outTok } }));
}).listen(4030, () => console.log('ponte na porta 4030'));
