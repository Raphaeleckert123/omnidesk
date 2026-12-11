// Mostra os pedidos pendentes de forma compacta: tipo, artigos encontrados (títulos), conversa e orientação da etapa.
import { readdirSync, readFileSync, existsSync } from 'node:fs';
const DIR = process.argv[2];
for (const f of readdirSync(`${DIR}/pedidos`).sort()) {
  if (existsSync(`${DIR}/respostas/${f}`)) continue;
  const j = JSON.parse(readFileSync(`${DIR}/pedidos/${f}`, 'utf8'));
  const user = j.messages.find((m) => m.role === 'user').content;
  const titles = [...user.matchAll(/<artigo titulo="([^"]+)"/g)].map((m) => m[1]);
  const conv = (user.match(/<conversa>\n([\s\S]*?)\n<\/conversa>/)?.[1] ?? '').replace(/Robô: Olá[^]*?6 - Outras dúvidas financeiras\n/, 'Robô: [menu]\n');
  const etapa = user.match(/Orientações para esta etapa do atendimento:\n([\s\S]*?)\n\n/)?.[1];
  console.log(`===== PEDIDO ${f} · ${j.response_format?.json_schema?.name}${titles.length ? `\nArtigos: ${titles.join(' | ')}` : ''}${etapa ? `\nEtapa: ${etapa}` : ''}\n${conv}\n`);
}
