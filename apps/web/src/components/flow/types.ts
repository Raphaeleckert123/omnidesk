export type BlockType = 'start' | 'message' | 'menu' | 'question' | 'identify' | 'condition' | 'http' | 'ai' | 'transfer' | 'end';

export interface FlowGraph {
  nodes: { id: string; type: BlockType; position: { x: number; y: number }; data: Record<string, any> }[];
  edges: { id: string; source: string; sourceHandle: string | null; target: string }[];
}

export const BLOCKS: Record<BlockType, { label: string; color: string; description: string }> = {
  start: { label: 'Início', color: '#0f172a', description: 'Ponto de partida do fluxo' },
  message: { label: 'Mensagem', color: '#4f46e5', description: 'Envia um texto ao cliente' },
  menu: { label: 'Menu', color: '#7c3aed', description: 'Opções numeradas (URA)' },
  question: { label: 'Pergunta', color: '#0891b2', description: 'Pergunta e guarda a resposta' },
  identify: { label: 'Identificar cliente', color: '#0d9488', description: 'Pede o CPF/CNPJ e localiza o cadastro' },
  condition: { label: 'Condição', color: '#d97706', description: 'Horário ou valor de variável' },
  http: { label: 'Integração (API)', color: '#059669', description: 'Consulta um sistema externo' },
  ai: { label: 'Assistente IA', color: '#c026d3', description: 'IA responde com a base de conhecimento' },
  transfer: { label: 'Transferir', color: '#2563eb', description: 'Envia para a fila de um setor' },
  end: { label: 'Encerrar', color: '#dc2626', description: 'Finaliza o atendimento' },
};

export const OPERATORS: Record<string, string> = {
  equals: 'é igual a', not_equals: 'é diferente de', contains: 'contém', exists: 'foi preenchida', not_exists: 'está vazia', gt: 'maior que', lt: 'menor que',
};

export const VALIDATIONS: Record<string, string> = {
  text: 'Texto livre', email: 'E-mail', number: 'Número', cpf: 'CPF', cnpj: 'CNPJ', phone: 'Telefone',
};

/** Saídas de cada bloco (mesma regra do servidor). */
export function outputsOf(type: BlockType, data: Record<string, any>): { id: string; label: string }[] {
  switch (type) {
    case 'start': case 'message': case 'question': return [{ id: 'next', label: '' }];
    case 'menu': return [
      ...((data.options ?? []) as { id: string; label: string }[]).map((o, i) => ({ id: o.id, label: `${i + 1}. ${o.label || '(sem texto)'}` })),
      { id: 'invalid', label: 'Após erros' },
    ];
    case 'condition': return data.mode === 'business_hours'
      ? [{ id: 'open', label: 'Aberto' }, { id: 'closed', label: 'Fechado' }]
      : [{ id: 'true', label: 'Sim' }, { id: 'false', label: 'Não' }];
    case 'http': return [{ id: 'success', label: 'Sucesso' }, { id: 'error', label: 'Erro' }];
    case 'identify': return [{ id: 'found', label: 'Cliente encontrado' }, { id: 'notfound', label: 'Não encontrado' }];
    case 'ai': return [{ id: 'handoff', label: 'Chamar atendente' }, { id: 'resolved', label: 'Resolvido' }];
    default: return [];
  }
}

export function defaultData(type: BlockType): Record<string, any> {
  switch (type) {
    case 'message': return { text: 'Digite a mensagem' };
    case 'menu': return { text: 'Escolha uma opção:', options: [{ id: rid(), label: 'Opção 1' }, { id: rid(), label: 'Opção 2' }], invalidText: 'Opção inválida.', maxRetries: 3 };
    case 'question': return { text: 'Qual é o seu nome?', variable: 'nome', validation: 'text' };
    case 'identify': return { text: 'Para localizar seu cadastro, informe seu CPF ou CNPJ (só os números).', invalidText: 'Documento inválido. Confira e envie novamente (só os números).', maxRetries: 3, skipIfKnown: true };
    case 'condition': return { mode: 'business_hours' };
    case 'http': return { method: 'GET', url: 'https://', saveAs: 'resposta', headers: [] };
    case 'ai': return { text: 'Olá! Sou o assistente virtual. Como posso ajudar?', instructions: '', maxTurns: 6 };
    case 'transfer': return { departmentId: '', text: 'Vou te transferir para um atendente. Aguarde um instante.' };
    case 'end': return { text: 'Obrigado pelo contato!' };
    default: return {};
  }
}

export function rid() {
  return Math.random().toString(36).slice(2, 10);
}
