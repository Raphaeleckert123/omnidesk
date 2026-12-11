// Prepara a empresa demo do OmniDesk como um provedor de internet FICTÍCIO do RS:
// setores (com NOC), base de conhecimento, IA, fluxo com autoatendimento e assistente por setor.
//
// Variáveis: API_URL (padrão http://localhost:3001), ERP_URL (padrão http://localhost:4020),
//            AI_PROVIDER (padrão gemini), AI_MODEL, AI_API_KEY, AI_BASE_URL (para local/custom).
// A API precisa liberar o ERP simulado: FLOW_HTTP_ALLOWED_HOSTS=localhost
import { ARTIGOS, EMPRESA } from './base-conhecimento.mjs';

const API = process.env.API_URL ?? 'http://localhost:3001';
const ERP = process.env.ERP_URL ?? 'http://localhost:4020';

export async function http(method, path, body, token) {
  for (let i = 0; ; i++) {
    const r = await fetch(API + path, {
      method, headers: { 'content-type': 'application/json', ...(token ? { authorization: `Bearer ${token}` } : {}) },
      body: body ? JSON.stringify(body) : undefined,
    });
    if (r.status === 429 && i < 5) { await new Promise((ok) => setTimeout(ok, 2000 * (i + 1))); continue; }
    const t = await r.text();
    let data = t; try { data = JSON.parse(t); } catch { /* texto */ }
    return { status: r.status, data };
  }
}

export const login = async (email = 'admin@teste.invalid', password = 'SENHA-REMOVIDA') => {
  const r = await http('POST', '/api/auth/login', { email, password });
  if (!r.data?.accessToken) throw new Error(`Login falhou: ${JSON.stringify(r.data)}`);
  return r.data.accessToken;
};

function must(r, what) {
  if (r.status >= 300) throw new Error(`${what}: ${r.status} ${JSON.stringify(r.data)}`);
  return r.data;
}

export async function setup() {
  const T = await login();

  // ---------- Setores ----------
  let depts = must(await http('GET', '/api/departments', null, T), 'setores');
  const ensureDept = async (name, description, position) => {
    const found = depts.find((d) => d.name === name);
    if (found) return found;
    return must(await http('POST', '/api/departments', { name, description, position, distribution: 'least_busy' }, T), `setor ${name}`);
  };
  const suporte = await ensureDept('Suporte Técnico', 'Internet lenta, Wi-Fi, equipamentos', 2);
  const comercial = await ensureDept('Comercial', 'Planos, contratação, mudança de endereço', 1);
  const financeiro = await ensureDept('Financeiro', 'Faturas, vencimentos, bloqueios', 3);
  const noc = await ensureDept('NOC (Rede)', 'Quedas, sinal de fibra (LOS), incidentes massivos', 4);
  // Bruno e a supervisora também atendem o NOC.
  const users = must(await http('GET', '/api/users', null, T), 'usuários');
  for (const email of ['bruno@teste.invalid', 'supervisor@teste.invalid']) {
    const u = users.find((x) => x.email === email);
    if (u && !u.departmentIds.includes(noc.id)) await http('PATCH', `/api/users/${u.id}`, { departmentIds: [...u.departmentIds, noc.id] }, T);
  }

  // ---------- Base de conhecimento ----------
  const existing = must(await http('GET', '/api/knowledge', null, T), 'base');
  for (const a of ARTIGOS) {
    const cur = existing.find((x) => x.title === a.title);
    must(cur ? await http('PATCH', `/api/knowledge/${cur.id}`, { ...a, active: true }, T) : await http('POST', '/api/knowledge', { ...a, active: true }, T), `artigo ${a.title}`);
  }

  // ---------- IA ----------
  const provider = process.env.AI_PROVIDER ?? 'gemini';
  const ai = must(await http('PUT', '/api/settings/ai', {
    enabled: true, provider, model: process.env.AI_MODEL ?? 'gemini-2.5-flash', baseUrl: process.env.AI_BASE_URL ?? null,
    assistantName: 'Lia',
    instructions: `Você atende os clientes da ${EMPRESA}, provedor de internet por fibra óptica no Rio Grande do Sul. ` +
      'Seja simpática, direta e use português do Brasil, com respostas curtas (no máximo 4 frases ou uma lista curta de passos). ' +
      'Nunca peça nem informe senhas. Nunca prometa descontos, prazos ou valores que não estejam na base de conhecimento.',
    autoClassify: true, autoSummary: true, maskSensitive: true, monthlyTokenLimit: 2_000_000,
    ...(process.env.AI_API_KEY ? { apiKey: process.env.AI_API_KEY } : {}),
  }, T), 'configuração da IA');

  // ---------- Fluxo ----------
  const N = (id, type, x, y, data = {}) => ({ id, type, position: { x, y }, data });
  const aiNode = (id, y, text, instructions) => N(id, 'ai', 1300, y, { text, instructions, maxTurns: 5 });
  const nodes = [
    N('start', 'start', 0, 500),
    N('menu', 'menu', 320, 420, {
      text: `Olá, {{contact.name}}! 👋 Bem-vindo(a) à ${EMPRESA}. Como posso ajudar?`,
      options: [
        { id: 'boleto', label: 'Segunda via de boleto / PIX' },
        { id: 'desbloqueio', label: 'Desbloqueio de conexão' },
        { id: 'lenta', label: 'Internet lenta ou Wi-Fi' },
        { id: 'semnet', label: 'Sem internet / queda na região' },
        { id: 'planos', label: 'Planos e contratação' },
        { id: 'financeiro', label: 'Outras dúvidas financeiras' },
      ],
      invalidText: 'Não entendi. Responda com o número da opção, por favor.', maxRetries: 3,
    }),
    // Autoatendimento: segunda via
    N('cpf_boleto', 'question', 700, 0, { title: 'CPF (boleto)', text: 'Informe o CPF do titular do contrato:', variable: 'cpf', validation: 'cpf', invalidText: 'CPF inválido. Digite os 11 números, por favor.' }),
    N('api_boleto', 'http', 1000, 0, { title: 'ERP: fatura em aberto', method: 'GET', url: `${ERP}/v1/clientes/{{vars.cpf}}/fatura-aberta`, saveAs: 'fatura', headers: [] }),
    N('msg_boleto', 'message', 1300, -80, { text: 'Encontrei, {{vars.fatura.nome}}! Fatura do plano {{vars.fatura.plano}}: R$ {{vars.fatura.valor}}, vencimento {{vars.fatura.vencimento}}.\n\nLinha digitável:\n{{vars.fatura.linhaDigitavel}}\n\nPIX copia e cola:\n{{vars.fatura.pix}}\n\nPagamentos por PIX são reconhecidos em até 1 hora.' }),
    N('fim_boleto', 'end', 1600, -80, { text: 'Posso ajudar em algo mais? É só mandar uma nova mensagem. 😉' }),
    N('tf_boleto', 'transfer', 1300, 80, { departmentId: financeiro.id, text: 'Não encontrei fatura em aberto para esse CPF. Vou te passar para o Financeiro.' }),
    // Autoatendimento: desbloqueio em confiança
    N('cpf_desb', 'question', 700, 220, { title: 'CPF (desbloqueio)', text: 'Para o desbloqueio em confiança, informe o CPF do titular:', variable: 'cpf', validation: 'cpf', invalidText: 'CPF inválido. Digite os 11 números, por favor.' }),
    N('api_desb', 'http', 1000, 220, { title: 'ERP: desbloqueio', method: 'POST', url: `${ERP}/v1/clientes/{{vars.cpf}}/desbloqueio-confianca`, saveAs: 'desb', headers: [] }),
    N('msg_desb', 'message', 1300, 180, { text: 'Pronto, {{vars.desb.nome}}! ✅ Sua conexão foi liberada em confiança até {{vars.desb.liberadoAte}}. Se a internet não voltar em alguns minutos, reinicie o roteador.\n\nPara regularizar: R$ {{vars.desb.valor}}\nLinha digitável: {{vars.desb.linhaDigitavel}}' }),
    N('fim_desb', 'end', 1600, 180, { text: 'Obrigado! Atendimento encerrado.' }),
    N('tf_desb', 'transfer', 1300, 300, { departmentId: financeiro.id, text: 'Não consegui liberar automaticamente: o desbloqueio em confiança vale só para conexões bloqueadas e pode ser usado uma vez a cada 30 dias. Vou te passar para o Financeiro analisar.' }),
    // Suporte (IA)
    aiNode('ia_suporte', 420, 'Certo! Me conta o que está acontecendo com a sua internet ou Wi-Fi.',
      'Ajude com internet lenta e Wi-Fi seguindo a base. Passe no máximo dois passos por vez e pergunte o resultado. ' +
      'Chame um atendente se o cliente já testou pelo cabo e a velocidade está abaixo de 80% do plano, se pedir troca de senha, ponto extra ou visita técnica.'),
    N('tf_suporte', 'transfer', 1600, 420, { departmentId: suporte.id, text: 'Vou te passar para um técnico do Suporte. Só um instante!' }),
    // NOC
    N('cidade', 'question', 700, 620, { title: 'Cidade', text: 'Vou verificar se há alguma ocorrência na sua região. Em qual cidade você está?', variable: 'cidade', validation: 'text' }),
    N('api_rede', 'http', 1000, 620, { title: 'ERP: status da rede', method: 'GET', url: `${ERP}/v1/rede/status?cidade={{vars.cidade}}`, saveAs: 'rede', headers: [] }),
    N('msg_rede', 'message', 1300, 580, { text: '⚠️ {{vars.rede.mensagem}}\nPrevisão de normalização: {{vars.rede.previsao}}.\nProtocolo do incidente: {{vars.rede.protocoloMassivo}}.\n\nNão é preciso abrir chamado: sua conexão volta sozinha assim que o reparo terminar.' }),
    N('fim_rede', 'end', 1600, 580, { text: 'Pedimos desculpas pelo transtorno. Atendimento encerrado.' }),
    aiNode('ia_semnet', 740, 'Não encontrei nenhuma ocorrência registrada na sua região. Vamos verificar juntos: quais luzes estão acesas na ONU (o aparelho onde chega o cabo de fibra) e de que cor?',
      'O cliente está sem internet e não há incidente conhecido na cidade dele. Use a base sobre luzes da ONU e sem internet. ' +
      'Se a luz LOS estiver vermelha, se houver cabo rompido ou vários vizinhos sem internet, chame um atendente imediatamente (a equipe de rede vai analisar o sinal). ' +
      'Se as luzes estiverem normais, oriente reiniciar e pergunte se voltou.'),
    N('tf_noc', 'transfer', 1600, 740, { departmentId: noc.id, text: 'Vou encaminhar para a nossa equipe de rede (NOC) analisar o sinal da sua fibra. Só um instante!' }),
    // Comercial (IA)
    aiNode('ia_comercial', 920, 'Ótimo! Posso te ajudar com planos, preços e cidades atendidas. O que você gostaria de saber?',
      'Ajude com planos, preços, cidades atendidas e regras de contratação, sempre com os valores da base. ' +
      'Quando o cliente quiser contratar, consultar viabilidade de um endereço, mudar de endereço ou cancelar, chame um atendente do Comercial.'),
    N('tf_comercial', 'transfer', 1600, 920, { departmentId: comercial.id, text: 'Vou te passar para um consultor do Comercial finalizar com você. Só um instante!' }),
    // Financeiro (IA)
    aiNode('ia_financeiro', 1100, 'Claro! Qual a sua dúvida sobre faturas e pagamentos?',
      'Responda dúvidas de vencimentos, formas de pagamento, atraso e bloqueio. ' +
      'Para trocar o vencimento, negociar dívida, contestar valor ou enviar comprovante, chame um atendente do Financeiro.'),
    N('tf_financeiro', 'transfer', 1600, 1100, { departmentId: financeiro.id, text: 'Vou te passar para o Financeiro. Só um instante!' }),
    N('fim_ia', 'end', 1900, 760, { title: 'Resolvido pela IA', text: 'Que bom que deu certo! Se precisar, é só chamar. 👋' }),
  ];
  const E = (source, sourceHandle, target) => ({ id: `${source}-${sourceHandle}`, source, sourceHandle, target });
  const edges = [
    E('start', 'next', 'menu'),
    E('menu', 'boleto', 'cpf_boleto'), E('cpf_boleto', 'next', 'api_boleto'), E('api_boleto', 'success', 'msg_boleto'), E('msg_boleto', 'next', 'fim_boleto'), E('api_boleto', 'error', 'tf_boleto'),
    E('menu', 'desbloqueio', 'cpf_desb'), E('cpf_desb', 'next', 'api_desb'), E('api_desb', 'success', 'msg_desb'), E('msg_desb', 'next', 'fim_desb'), E('api_desb', 'error', 'tf_desb'),
    E('menu', 'lenta', 'ia_suporte'), E('ia_suporte', 'handoff', 'tf_suporte'), E('ia_suporte', 'resolved', 'fim_ia'),
    E('menu', 'semnet', 'cidade'), E('cidade', 'next', 'api_rede'), E('api_rede', 'success', 'msg_rede'), E('msg_rede', 'next', 'fim_rede'), E('api_rede', 'error', 'ia_semnet'),
    E('ia_semnet', 'handoff', 'tf_noc'), E('ia_semnet', 'resolved', 'fim_ia'),
    E('menu', 'planos', 'ia_comercial'), E('ia_comercial', 'handoff', 'tf_comercial'), E('ia_comercial', 'resolved', 'fim_ia'),
    E('menu', 'financeiro', 'ia_financeiro'), E('ia_financeiro', 'handoff', 'tf_financeiro'), E('ia_financeiro', 'resolved', 'fim_ia'),
  ];
  const flows = must(await http('GET', '/api/flows', null, T), 'fluxos');
  const name = `${EMPRESA} — atendimento`;
  const flow = flows.find((f) => f.name === name) ?? must(await http('POST', '/api/flows', { name }, T), 'criar fluxo');
  must(await http('PATCH', `/api/flows/${flow.id}`, { draft: { nodes, edges } }, T), 'salvar fluxo');
  must(await http('POST', `/api/flows/${flow.id}/publish`, null, T), 'publicar fluxo');

  const webchat = must(await http('GET', '/api/channels', null, T), 'canais').find((c) => c.type === 'webchat');
  must(await http('PATCH', `/api/channels/${webchat.id}`, { name: `Chat ${EMPRESA}`, settings: { flowId: flow.id, color: '#15803d', greeting: `Olá! Você está falando com a ${EMPRESA}. 🌐` } }, T), 'canal');

  return { T, webchat, flow, depts: { suporte, comercial, financeiro, noc }, ai };
}

if (import.meta.url === `file://${process.argv[1]}`) {
  const r = await setup();
  console.log(`Pronto: ${ARTIGOS.length} artigos, setores com NOC, fluxo "${r.flow.name}" publicado no chat.`);
  console.log(`IA: ${r.ai.provider} / ${r.ai.model} — configurada: ${r.ai.configured}`);
  console.log(`Teste como cliente: ${process.env.API_URL ?? 'http://localhost:3001'}/demo.html?channel=${r.webchat.publicKey}`);
}
