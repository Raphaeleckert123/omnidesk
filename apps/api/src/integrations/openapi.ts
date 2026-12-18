import { API_SCOPES, WEBHOOK_EVENTS } from '../entities/integration.entity.js';

const ref = (name: string) => ({ $ref: `#/components/schemas/${name}` });
const json = (schema: object) => ({ content: { 'application/json': { schema } } });
const str = { type: 'string' };
const strN = { type: ['string', 'null'] };
const dateN = { type: ['string', 'null'], format: 'date-time' };
const uuid = { type: 'string', format: 'uuid' };
const idParam = { name: 'id', in: 'path', required: true, schema: uuid };
const errors = {
  400: { description: 'Dados inválidos', ...json(ref('Error')) },
  401: { description: 'Chave ausente, inválida, revogada ou fora dos IPs permitidos', ...json(ref('Error')) },
  403: { description: 'A chave não tem a permissão necessária', ...json(ref('Error')) },
  404: { description: 'Não encontrado', ...json(ref('Error')) },
  429: { description: 'Limite de requisições (300 por minuto por IP)' },
};
const op = (summary: string, scope: string, extra: Record<string, unknown> = {}) => ({
  summary, description: `Permissão: \`${scope}\``, security: [{ bearer: [] }, { apiKey: [] }], 'x-scope': scope, responses: errors, ...extra,
});
const ok = (schema: object, code = 200) => ({ [code]: { description: 'OK', ...json(schema) } });

/** Documento OpenAPI 3.1 da API pública v1 (servido em /api/v1/openapi.json). */
export function openApiDocument() {
  const conversationPaths = {
    '/conversations': {
      get: op('Lista atendimentos (mais recentes primeiro)', 'conversations:read', {
        parameters: [
          { name: 'status', in: 'query', schema: { type: 'string', enum: ['bot', 'queued', 'open', 'closed'] } },
          { name: 'updatedSince', in: 'query', description: 'Só com movimento a partir desta data', schema: { type: 'string', format: 'date-time' } },
          { name: 'contactId', in: 'query', schema: uuid },
          { name: 'customerId', in: 'query', schema: uuid },
          { name: 'limit', in: 'query', schema: { type: 'integer', minimum: 1, maximum: 100, default: 50 } },
          { name: 'offset', in: 'query', schema: { type: 'integer', minimum: 0, default: 0 } },
        ],
        responses: { ...errors, ...ok({ type: 'object', properties: { total: { type: 'integer' }, limit: { type: 'integer' }, offset: { type: 'integer' }, items: { type: 'array', items: ref('Conversation') } } }) },
      }),
    },
    '/conversations/{id}': { get: op('Um atendimento', 'conversations:read', { parameters: [idParam], responses: { ...errors, ...ok(ref('Conversation')) } }) },
    '/conversations/{id}/messages': {
      get: op('Mensagens do atendimento (sem notas internas), da mais antiga para a mais nova', 'conversations:read', {
        parameters: [idParam, { name: 'before', in: 'query', description: 'Paginação: mensagens anteriores a esta data', schema: { type: 'string', format: 'date-time' } },
          { name: 'limit', in: 'query', schema: { type: 'integer', minimum: 1, maximum: 200, default: 100 } }],
        responses: { ...errors, ...ok({ type: 'object', properties: { items: { type: 'array', items: ref('Message') } } }) },
      }),
      post: op('Envia mensagem ao cliente (ou nota interna)', 'conversations:write', {
        description: 'Permissão: `conversations:write`. Valem as regras do canal: no WhatsApp, texto livre só até 24 h depois da última mensagem do cliente; no telefone, só notas internas.',
        parameters: [idParam],
        requestBody: { required: true, ...json({ type: 'object', required: ['text'], properties: { text: { type: 'string', maxLength: 4000 }, internal: { type: 'boolean', default: false } } }) },
        responses: { ...errors, ...ok(ref('Message'), 201) },
      }),
    },
    '/conversations/{id}/close': { post: op('Finaliza o atendimento', 'conversations:write', { parameters: [idParam], responses: { ...errors, ...ok(ref('Conversation')) } }) },
    '/conversations/{id}/transfer': {
      post: op('Transfere para um setor (fila) ou atendente', 'conversations:write', {
        parameters: [idParam],
        requestBody: { required: true, ...json({ type: 'object', properties: { departmentId: uuid, userId: uuid, note: { type: 'string', maxLength: 500 } } }) },
        responses: { ...errors, ...ok(ref('Conversation')) },
      }),
    },
  };
  const customerPaths = {
    '/customers': {
      get: op('Busca clientes por nome, documento ou telefone', 'customers:read', {
        parameters: [{ name: 'q', in: 'query', schema: str }, { name: 'limit', in: 'query', schema: { type: 'integer', maximum: 200 } }, { name: 'offset', in: 'query', schema: { type: 'integer' } }],
        responses: { ...errors, ...ok({ type: 'object', properties: { total: { type: 'integer' }, items: { type: 'array', items: ref('Customer') } } }) },
      }),
      post: op('Cadastra cliente', 'customers:write', { requestBody: { required: true, ...json(ref('CustomerInput')) }, responses: { ...errors, ...ok(ref('Customer'), 201), 409: { description: 'Documento já cadastrado' } } }),
    },
    '/customers/{id}': {
      get: op('Um cliente (com os contatos ligados a ele)', 'customers:read', { parameters: [idParam], responses: { ...errors, ...ok(ref('Customer')) } }),
      patch: op('Atualiza cliente', 'customers:write', { parameters: [idParam], requestBody: { required: true, ...json(ref('CustomerInput')) }, responses: { ...errors, ...ok(ref('Customer')) } }),
    },
    '/departments': { get: op('Setores e seus atendentes', 'conversations:read', { responses: { ...errors, ...ok({ type: 'array', items: { type: 'object', properties: { id: uuid, name: str, agentIds: { type: 'array', items: uuid } } } }) } }) },
    '/agents': { get: op('Usuários da equipe', 'conversations:read', { responses: { ...errors, ...ok({ type: 'array', items: { type: 'object', properties: { id: uuid, name: str, role: str, active: { type: 'boolean' } } } }) } }) },
  };
  const webhookOp = (event: string) => ({
    post: {
      summary: `Evento ${event}`,
      description: 'Enviado por POST ao endereço cadastrado. Confira a assinatura e responda 2xx em até 10 s; sem 2xx, o OmniDesk tenta de novo (10 s, 1 min, 5 min, 30 min e 2 h).',
      parameters: [
        { name: 'X-OmniDesk-Event', in: 'header', schema: str },
        { name: 'X-OmniDesk-Delivery', in: 'header', description: 'Id único da entrega (use para ignorar repetições)', schema: uuid },
        { name: 'X-OmniDesk-Signature', in: 'header', description: 't=<unix>,v1=<hex HMAC-SHA256 de "<t>.<corpo>" com o segredo do webhook>', schema: str },
      ],
      requestBody: { ...json(ref(event.startsWith('message.') ? 'MessageEvent' : 'ConversationEvent')) },
      responses: { 200: { description: 'Recebido' } },
    },
  });
  return {
    openapi: '3.1.0',
    info: {
      title: 'OmniDesk — API pública',
      version: '1.0.0',
      description: [
        'API para integrações (CRM, ERP, BI). Crie uma chave em **Configurações → Integrações (API)**: ela aparece uma única vez.',
        'Envie em `Authorization: Bearer odk_...` ou `X-Api-Key: odk_...`. A API segue a mesma regra de rede do painel e cada chave pode ter seus próprios IPs permitidos.',
        `Permissões: ${API_SCOPES.map((s) => `\`${s}\``).join(', ')}. Eventos de webhook: ${WEBHOOK_EVENTS.map((e) => `\`${e}\``).join(', ')}.`,
      ].join('\n\n'),
    },
    servers: [{ url: '/api/v1' }],
    components: {
      securitySchemes: {
        bearer: { type: 'http', scheme: 'bearer', description: 'Chave de API (odk_...)' },
        apiKey: { type: 'apiKey', in: 'header', name: 'X-Api-Key' },
      },
      schemas: {
        Error: { type: 'object', properties: { statusCode: { type: 'integer' }, message: { oneOf: [str, { type: 'array', items: str }] } } },
        Conversation: {
          type: 'object',
          properties: {
            id: uuid, protocol: str, status: { type: 'string', enum: ['bot', 'queued', 'open', 'closed'] },
            channel: { type: 'object', properties: { id: uuid, type: str, name: str } },
            contact: { type: 'object', properties: { id: uuid, name: str, email: strN, phone: strN } },
            customer: { type: ['object', 'null'], properties: { id: uuid, name: str } },
            department: { type: ['object', 'null'], properties: { id: uuid, name: str } },
            agent: { type: ['object', 'null'], properties: { id: uuid, name: str } },
            tagIds: { type: 'array', items: uuid },
            createdAt: { type: 'string', format: 'date-time' }, queuedAt: dateN, assignedAt: dateN, closedAt: dateN, lastMessageAt: dateN,
            csat: { type: ['object', 'null'], properties: { score: { type: 'integer', minimum: 1, maximum: 5 }, comment: strN, answeredAt: dateN } },
            summary: { ...strN, description: 'Resumo da IA, se houver' },
          },
        },
        Message: {
          type: 'object',
          properties: {
            id: uuid, conversationId: uuid, direction: { type: 'string', enum: ['in', 'out'] },
            sender: { type: 'string', enum: ['contact', 'agent', 'bot', 'system'] }, senderName: strN,
            type: { type: 'string', enum: ['text', 'image', 'audio', 'video', 'document', 'template', 'call'] }, text: strN,
            attachment: { type: ['object', 'null'], properties: { fileName: str, mimeType: str, size: { type: 'integer' }, url: { ...str, description: 'Link temporário (algumas horas)' }, transcript: strN } },
            deliveryStatus: str, createdAt: { type: 'string', format: 'date-time' },
          },
        },
        Customer: {
          type: 'object',
          properties: {
            id: uuid, name: str, document: { ...strN, description: 'Na resposta vem sempre mascarado (ex.: •••.•••.247-25); na entrada vale CPF/CNPJ com ou sem pontuação. A busca por documento completo funciona.' }, phone: strN, tagIds: { type: 'array', items: uuid },
            optOut: { type: 'boolean', description: 'Pediu para não receber campanhas' }, conversations: { type: 'integer' }, lastConversationAt: dateN,
          },
        },
        CustomerInput: {
          type: 'object',
          properties: { name: { type: 'string', maxLength: 120 }, document: strN, phone: strN, tagIds: { type: 'array', items: uuid }, optOut: { type: 'boolean' } },
        },
        ConversationEvent: {
          type: 'object',
          properties: { id: uuid, event: str, createdAt: { type: 'string', format: 'date-time' }, data: { type: 'object', properties: { conversation: ref('Conversation') } } },
        },
        MessageEvent: {
          type: 'object',
          properties: { id: uuid, event: str, createdAt: { type: 'string', format: 'date-time' }, data: { type: 'object', properties: { message: ref('Message') } } },
        },
      },
    },
    paths: { ...conversationPaths, ...customerPaths },
    webhooks: Object.fromEntries(WEBHOOK_EVENTS.map((e) => [e, webhookOp(e)])),
  };
}
