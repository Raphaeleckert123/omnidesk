import type { FlowGraph, FlowNode } from '../entities/flow.entity.js';

export const VARIABLE_NAME = /^[a-zA-Z_][a-zA-Z0-9_]{0,39}$/;
export const VALIDATIONS = ['text', 'email', 'number', 'cpf', 'cnpj', 'phone'] as const;
export const CONDITION_OPERATORS = ['equals', 'not_equals', 'contains', 'exists', 'not_exists', 'gt', 'lt'] as const;
const MAX_NODES = 300;

/** Saídas possíveis de cada tipo de bloco. */
export function outputsOf(node: FlowNode): string[] {
  switch (node.type) {
    case 'start': case 'message': case 'question': return ['next'];
    case 'menu': return [...(node.data.options ?? []).map((o: { id: string }) => o.id), 'invalid'];
    case 'condition': return node.data.mode === 'business_hours' ? ['open', 'closed'] : ['true', 'false'];
    case 'http': return ['success', 'error'];
    case 'ai': return ['handoff', 'resolved'];
    case 'identify': return ['found', 'notfound'];
    default: return [];
  }
}

const str = (v: unknown, max: number) => typeof v === 'string' && v.trim().length > 0 && v.length <= max;

/** Confere se o fluxo pode ser publicado. Devolve a lista de problemas encontrados (vazia = ok). */
export function validateFlow(graph: FlowGraph, departmentIds: Set<string>): string[] {
  const errors: string[] = [];
  const nodes = graph.nodes ?? [];
  const edges = graph.edges ?? [];
  if (nodes.length > MAX_NODES) errors.push(`O fluxo pode ter no máximo ${MAX_NODES} blocos.`);

  const byId = new Map(nodes.map((n) => [n.id, n]));
  const starts = nodes.filter((n) => n.type === 'start');
  if (starts.length !== 1) errors.push('O fluxo precisa ter exatamente um bloco de Início.');

  const label = (n: FlowNode) => `Bloco "${n.data?.title || n.type}"`;
  for (const n of nodes) {
    const d = n.data ?? {};
    switch (n.type) {
      case 'start': break;
      case 'message':
        if (!str(d.text, 4000)) errors.push(`${label(n)}: informe o texto da mensagem.`);
        break;
      case 'menu':
        if (!str(d.text, 4000)) errors.push(`${label(n)}: informe a pergunta do menu.`);
        if (!Array.isArray(d.options) || d.options.length === 0) errors.push(`${label(n)}: adicione ao menos uma opção.`);
        else if (d.options.length > 20) errors.push(`${label(n)}: no máximo 20 opções.`);
        else if (d.options.some((o: { label?: unknown }) => !str(o.label, 100))) errors.push(`${label(n)}: todas as opções precisam de texto.`);
        break;
      case 'question':
        if (!str(d.text, 4000)) errors.push(`${label(n)}: informe a pergunta.`);
        if (!VARIABLE_NAME.test(d.variable ?? '')) errors.push(`${label(n)}: nome de variável inválido (use letras, números e _).`);
        if (d.validation && !VALIDATIONS.includes(d.validation)) errors.push(`${label(n)}: validação desconhecida.`);
        break;
      case 'condition':
        if (d.mode !== 'business_hours') {
          if (!VARIABLE_NAME.test(d.variable ?? '')) errors.push(`${label(n)}: informe a variável a comparar.`);
          if (!CONDITION_OPERATORS.includes(d.operator)) errors.push(`${label(n)}: operador inválido.`);
        }
        break;
      case 'http': {
        let ok = false;
        try { ok = /^https?:$/.test(new URL(String(d.url).replace(/\{\{[^}]+\}\}/g, 'x')).protocol); } catch { /* inválida */ }
        if (!ok) errors.push(`${label(n)}: URL inválida (use http:// ou https://).`);
        if (!['GET', 'POST', 'PUT', 'PATCH', 'DELETE'].includes(d.method)) errors.push(`${label(n)}: método HTTP inválido.`);
        if (!VARIABLE_NAME.test(d.saveAs ?? '')) errors.push(`${label(n)}: informe em qual variável salvar a resposta.`);
        break;
      }
      case 'ai': {
        const turns = Number(d.maxTurns ?? 6);
        if (!Number.isInteger(turns) || turns < 1 || turns > 20) errors.push(`${label(n)}: o limite de respostas da IA deve ser de 1 a 20.`);
        if (d.instructions != null && (typeof d.instructions !== 'string' || d.instructions.length > 4000)) errors.push(`${label(n)}: orientações longas demais (máx. 4000 caracteres).`);
        if (d.text != null && (typeof d.text !== 'string' || d.text.length > 4000)) errors.push(`${label(n)}: mensagem inicial longa demais.`);
        break;
      }
      case 'identify': {
        if (d.text != null && (typeof d.text !== 'string' || d.text.length > 4000)) errors.push(`${label(n)}: pergunta longa demais.`);
        const tries = Number(d.maxRetries ?? 3);
        if (!Number.isInteger(tries) || tries < 1 || tries > 10) errors.push(`${label(n)}: tentativas devem ser de 1 a 10.`);
        break;
      }
      case 'transfer':
        if (!departmentIds.has(d.departmentId)) errors.push(`${label(n)}: escolha o setor de destino.`);
        break;
      case 'end': break;
      default: errors.push(`Tipo de bloco desconhecido: ${String((n as FlowNode).type)}`);
    }
  }

  for (const e of edges) {
    const src = byId.get(e.source);
    if (!src || !byId.has(e.target)) { errors.push('Há uma ligação apontando para um bloco que não existe.'); continue; }
    if (!outputsOf(src).includes(e.sourceHandle ?? 'next')) errors.push(`${label(src)}: ligação de uma saída inexistente.`);
  }
  if (starts[0] && !edges.some((e) => e.source === starts[0]!.id)) errors.push('Ligue o bloco de Início ao primeiro passo do fluxo.');
  return [...new Set(errors)];
}
