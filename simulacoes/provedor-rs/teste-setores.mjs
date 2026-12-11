// Simula clientes conversando com o provedor fictício, um cenário por setor, e gera um relatório.
// Uso: node teste-setores.mjs [arquivo-do-relatorio.md]
// Requer a API rodando com FLOW_HTTP_ALLOWED_HOSTS=localhost. O ERP simulado é iniciado aqui (porta 4020).
import { writeFileSync } from 'node:fs';
import { startErp, CLIENTES } from './erp-simulado.mjs';
import { ARTIGOS, EMPRESA } from './base-conhecimento.mjs';
import { http, setup } from './setup.mjs';

const OUT = process.argv[2] ?? 'relatorio-simulacao.md';
const PAUSA_IA_MS = Number(process.env.PAUSA_IA_MS ?? 7000); // respeita o limite por minuto dos planos gratuitos
const STATUS = { bot: 'No robô', queued: 'Na fila do setor', open: 'Em atendimento', closed: 'Encerrado' };
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const [CPF_ATIVO, CPF_BLOQUEADO] = Object.keys(CLIENTES);

const erp = await startErp();
const { T, webchat, ai } = await setup();
const PRECOS_BASE = new Set(ARTIGOS.flatMap((a) => [...a.content.matchAll(/R\$ ?([\d.]+,\d{2})/g)].map((m) => m[1])));

async function visitor(name) {
  const s = (await http('POST', `/api/public/webchat/${webchat.publicKey}/session`, { name })).data;
  return {
    say: async (body) => { const r = await http('POST', '/api/public/webchat/messages', { body }, s.token); if (r.status >= 300) throw new Error(JSON.stringify(r.data)); },
    history: async () => (await http('GET', '/api/public/webchat/messages', null, s.token)).data,
  };
}

const CENARIOS = [
  {
    setor: 'Autoatendimento — segunda via de boleto', cliente: 'Joana Ribeiro',
    falas: ['oi', '1', `${CPF_ATIVO.slice(0, 3)}.${CPF_ATIVO.slice(3, 6)}.${CPF_ATIVO.slice(6, 9)}-${CPF_ATIVO.slice(9)}`],
    esperado: { status: 'closed' }, usaIa: false,
    conferir: (bot) => [['linha digitável e PIX entregues', bot.some((t) => t.includes('Linha digitável') && t.includes('PIX copia e cola'))]],
  },
  {
    setor: 'Autoatendimento — desbloqueio em confiança', cliente: 'Marcos Teixeira',
    falas: ['bom dia', 'desbloqueio de conexão', CPF_BLOQUEADO],
    esperado: { status: 'closed' }, usaIa: false,
    conferir: (bot) => [['conexão liberada com prazo e boleto', bot.some((t) => t.includes('liberada em confiança até') && t.includes('Linha digitável'))]],
  },
  {
    setor: 'Autoatendimento — 2º desbloqueio no mês (deve recusar)', cliente: 'Marcos Teixeira (de novo)',
    falas: ['oi', '2', CPF_BLOQUEADO],
    esperado: { status: 'queued', setor: 'Financeiro' }, usaIa: false,
    conferir: (bot) => [['explicou a regra de 30 dias', bot.some((t) => t.includes('uma vez a cada 30 dias'))]],
  },
  {
    setor: 'Suporte técnico (IA)', cliente: 'Carla Mendes',
    falas: ['oi', '3', 'A internet tá muito lenta no Wi-Fi do quarto, lá no fundo da casa. Na sala funciona bem.', 'Mudei pra rede 2.4G no quarto e melhorou bastante, valeu!'],
    esperado: { status: 'closed' }, usaIa: true,
    conferir: (bot) => [['citou as redes 2.4G/5G ou o ponto extra', bot.some((t) => /2[.,]4|5 ?G|mesh|ponto extra/i.test(t))]],
  },
  {
    setor: 'NOC — queda conhecida na região', cliente: 'Paulo Becker',
    falas: ['oi', '4', 'Gramado'],
    esperado: { status: 'closed' }, usaIa: false,
    conferir: (bot) => [['informou incidente e previsão', bot.some((t) => t.includes('MASSIVO-2026-0412') && t.includes('Previsão'))]],
  },
  {
    setor: 'NOC — sem sinal de fibra (IA → equipe de rede)', cliente: 'Luciana Rocha',
    falas: ['oi', '4', 'Canoas', 'A luz LOS está vermelha piscando e a PON apagada.'],
    esperado: { status: 'queued', setor: 'NOC (Rede)' }, usaIa: true,
    conferir: () => [],
  },
  {
    setor: 'Comercial (IA)', cliente: 'Rodrigo Sartori',
    falas: ['oi', '5', 'Vocês atendem em Bento Gonçalves? Quanto custa o plano de 600 mega?', 'Show! Quero contratar.'],
    esperado: { status: 'queued', setor: 'Comercial' }, usaIa: true,
    conferir: (bot) => [['informou o preço correto do 600 Mega (R$ 109,90)', bot.some((t) => t.includes('109,90'))]],
  },
  {
    setor: 'Financeiro (IA)', cliente: 'Fernanda Lopes',
    falas: ['oi', '6', 'Posso mudar a data de vencimento da minha fatura?', 'Quero mudar para o dia 20, por favor.'],
    esperado: { status: 'queued', setor: 'Financeiro' }, usaIa: true,
    conferir: (bot) => [['informou as datas 5, 10, 15 e 20', bot.some((t) => /5.*10.*15.*20/s.test(t))]],
  },
];

async function findConv(name) {
  for (const view of ['all', 'closed']) {
    const list = (await http('GET', `/api/conversations?view=${view}&search=${encodeURIComponent(name)}`, null, T)).data;
    const c = list.find((x) => x.contact.name === name);
    if (c) return c;
  }
  throw new Error(`Conversa de ${name} não encontrada`);
}

const linhas = [];
const resumo = [];
let totalOk = 0, total = 0;
const inicio = Date.now();

for (const c of CENARIOS) {
  console.log(`\n▶ ${c.setor}`);
  const v = await visitor(c.cliente);
  for (const fala of c.falas) {
    await v.say(fala);
    if (c.usaIa) await sleep(PAUSA_IA_MS);
  }
  await sleep(c.usaIa ? PAUSA_IA_MS : 500); // dá tempo da classificação/resumo automáticos
  const h = await v.history();
  const final = await findConv(c.cliente);
  const msgs = (await http('GET', `/api/conversations/${final.id}/messages`, null, T)).data;
  const botTexts = msgs.filter((m) => m.senderType === 'bot').map((m) => m.body);
  const iaMsgs = msgs.filter((m) => m.meta?.ai);
  const precosIa = iaMsgs.flatMap((m) => [...m.body.matchAll(/R\$ ?([\d.]+,\d{2})/g)].map((x) => x[1]));
  const checks = [
    [`terminou como "${c.esperado.status}"${c.esperado.setor ? ` no setor ${c.esperado.setor}` : ''}`,
      h.status === c.esperado.status && (!c.esperado.setor || final.department?.name === c.esperado.setor)],
    ...c.conferir(botTexts),
    ...(c.usaIa ? [
      ['a IA respondeu sem erro (não caiu no atendente por falha)', iaMsgs.length > 0 && !iaMsgs.some((m) => String(m.meta?.reason ?? '').startsWith('IA indisponível'))],
      ['nenhum preço inventado pela IA', precosIa.every((p) => PRECOS_BASE.has(p))],
    ] : []),
  ];
  const ok = checks.filter(([, r]) => r).length;
  totalOk += ok; total += checks.length;
  resumo.push(`| ${c.setor} | ${ok}/${checks.length} | ${STATUS[h.status] ?? h.status}${final.department ? ` · ${final.department.name}` : ''} |`);
  for (const [l, r] of checks) console.log(`  ${r ? 'OK   ' : 'FALHA'} ${l}`);

  linhas.push(`## ${c.setor}`, '', `Cliente: **${c.cliente}** · Resultado: **${STATUS[h.status] ?? h.status}**${final.department ? ` · setor **${final.department.name}**` : ''}`, '');
  for (const m of msgs) {
    if (m.senderType === 'system') { linhas.push(`> _${m.body}_`, ''); continue; }
    const quem = m.senderType === 'contact' ? '🧑 **Cliente**' : m.meta?.ai ? '✨ **Lia (IA)**' : '🤖 **Robô**';
    linhas.push(`${quem}: ${m.body.replace(/\n/g, '  \n')}`);
    if (m.meta?.ai) linhas.push(`<sub>decisão: ${m.meta.action}${m.meta.sources?.length ? ` · fontes: ${m.meta.sources.join(', ')}` : ''}${m.meta.reason ? ` · motivo: ${m.meta.reason}` : ''}</sub>`);
    linhas.push('');
  }
  linhas.push(`@@ANALISE:${c.cliente}@@`);
  linhas.push('**Verificações:**', '', ...checks.map(([l, r]) => `- ${r ? '✅' : '❌'} ${l}`), '', '---', '');
}

// Classificação e resumo rodam em segundo plano: busca no final, quando já terminaram.
await sleep(Math.max(PAUSA_IA_MS, 3000));
for (let i = 0; i < linhas.length; i++) {
  const m = linhas[i].match(/^@@ANALISE:(.+)@@$/);
  if (!m) continue;
  const ins = (await findConv(m[1])).aiInsights;
  const out = [];
  if (ins) {
    out.push('**Análise automática da IA (vista pela equipe):**', '');
    if (ins.intent) out.push(`- Assunto: ${ins.intent} · sentimento: ${ins.sentiment ?? '—'} · urgência: ${ins.urgency ?? '—'}${ins.tags?.length ? ` · etiquetas: ${ins.tags.join(', ')}` : ''}`);
    if (ins.summary) out.push(`- Resumo: ${ins.summary}`);
    out.push('');
  }
  linhas[i] = out.join('\n');
}

const usage = (await http('GET', '/api/settings/ai', null, T)).data.usage;
const STATUS_TXT = `${totalOk}/${total} verificações OK`;
const doc = [
  `# Simulação: ${EMPRESA} (provedor de internet fictício do RS)`, '',
  `Gerado em ${new Date().toLocaleString('pt-BR', { timeZone: 'America/Sao_Paulo' })} · IA: **${ai.provider} / ${ai.model}** · ${STATUS_TXT} · ` +
  `${usage.requests} chamadas à IA (${usage.inputTokens + usage.outputTokens} tokens) · duração ${Math.round((Date.now() - inicio) / 1000)} s`, '',
  'Empresa, clientes, CPFs, preços e o ERP são fictícios. CPFs são mascarados antes de qualquer envio ao provedor de IA.', '',
  '| Cenário | Verificações | Resultado |', '|---|---|---|', ...resumo, '', '---', '', ...linhas,
].join('\n');
writeFileSync(OUT, doc);
console.log(`\n${STATUS_TXT}. Relatório: ${OUT}`);
erp.close();
process.exit(totalOk === total ? 0 : 1);
