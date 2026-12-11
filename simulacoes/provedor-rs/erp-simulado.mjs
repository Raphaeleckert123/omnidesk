// Sistema de gestão (ERP) SIMULADO de um provedor de internet fictício.
// Imita o que um ERP de provedor oferece: fatura em aberto, desbloqueio em confiança e status da rede.
// Uso: node erp-simulado.mjs   (porta 4020, ou ERP_PORT)
import { createServer } from 'node:http';

/** Gera um CPF válido (fictício) a partir de 9 dígitos. */
export function cpf(base9) {
  const d = base9.split('').map(Number);
  for (const len of [9, 10]) {
    const sum = d.slice(0, len).reduce((s, n, i) => s + n * (len + 1 - i), 0);
    d.push(((sum * 10) % 11) % 10);
  }
  return d.join('');
}

const hoje = new Date();
const dia = (offset) => { const x = new Date(hoje); x.setDate(x.getDate() + offset); return x.toLocaleDateString('pt-BR'); };

export const CLIENTES = {
  [cpf('418203576')]: {
    nome: 'Joana Ribeiro', cidade: 'Caxias do Sul', plano: '600 Mega', situacao: 'ativo', desbloqueioUsadoEm: null,
    fatura: { valor: '109,90', vencimento: dia(5), linhaDigitavel: '23793.38128 60000.000003 00000.000400 1 99990000010990', pix: '00020126580014br.gov.bcb.pix0136simulacao-coxilha-fibra-0001520400005303986540510990' },
  },
  [cpf('730516284')]: {
    nome: 'Marcos Teixeira', cidade: 'Canoas', plano: '300 Mega', situacao: 'bloqueado', desbloqueioUsadoEm: null,
    fatura: { valor: '91,70', vencimento: dia(-34), linhaDigitavel: '23793.38128 60000.000003 00000.000401 7 99870000009170', pix: '00020126580014br.gov.bcb.pix0136simulacao-coxilha-fibra-000252040000530398654059170' },
  },
};

export const INCIDENTES = {
  gramado: {
    mensagem: 'Identificamos um rompimento de fibra na ERS-115 causado por queda de árvore durante o temporal. Nossa equipe já está no local.',
    previsao: 'hoje até as 18h', protocoloMassivo: 'MASSIVO-2026-0412',
  },
};

const norm = (s) => String(s ?? '').normalize('NFD').replace(/[̀-ͯ]/g, '').trim().toLowerCase();
export const chamadas = [];

export function startErp(port = Number(process.env.ERP_PORT ?? 4020)) {
  const server = createServer((req, res) => {
    const url = new URL(req.url, 'http://x');
    chamadas.push({ method: req.method, path: url.pathname, query: Object.fromEntries(url.searchParams) });
    const send = (status, body) => { res.writeHead(status, { 'content-type': 'application/json' }); res.end(JSON.stringify(body)); };
    let m;
    if (req.method === 'GET' && (m = url.pathname.match(/^\/v1\/clientes\/(\d{11})\/fatura-aberta$/))) {
      const c = CLIENTES[m[1]];
      if (!c) return send(404, { erro: 'Cliente não encontrado' });
      return send(200, { nome: c.nome.split(' ')[0], plano: c.plano, ...c.fatura });
    }
    if (req.method === 'POST' && (m = url.pathname.match(/^\/v1\/clientes\/(\d{11})\/desbloqueio-confianca$/))) {
      const c = CLIENTES[m[1]];
      if (!c) return send(404, { erro: 'Cliente não encontrado' });
      if (c.situacao !== 'bloqueado') return send(409, { erro: 'Conexão não está bloqueada' });
      if (c.desbloqueioUsadoEm && Date.now() - c.desbloqueioUsadoEm < 30 * 86400_000) return send(409, { erro: 'Desbloqueio em confiança já usado nos últimos 30 dias' });
      c.desbloqueioUsadoEm = Date.now();
      return send(200, { nome: c.nome.split(' ')[0], liberadoAte: dia(3), valor: c.fatura.valor, linhaDigitavel: c.fatura.linhaDigitavel });
    }
    if (req.method === 'GET' && url.pathname === '/v1/rede/status') {
      const inc = INCIDENTES[norm(url.searchParams.get('cidade'))];
      return inc ? send(200, inc) : send(404, { erro: 'Nenhuma ocorrência na região' });
    }
    send(404, { erro: 'Rota não encontrada' });
  });
  return new Promise((resolve) => server.listen(port, () => resolve(server)));
}

if (import.meta.url === `file://${process.argv[1]}`) {
  await startErp();
  console.log('ERP simulado na porta', process.env.ERP_PORT ?? 4020);
  for (const [c, v] of Object.entries(CLIENTES)) console.log(`  CPF ${c}: ${v.nome} (${v.situacao})`);
}
