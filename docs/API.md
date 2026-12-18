# API pública do OmniDesk (v1)

API REST para integrar o OmniDesk a CRM, ERP e BI. A especificação completa (OpenAPI 3.1) está em [`openapi.json`](openapi.json)
e também é servida pela própria instalação em `GET /api/v1/openapi.json` (sem autenticação, sem dados).
Para visualizar: cole o conteúdo de `openapi.json` em <https://editor.swagger.io> ou importe no Postman/Insomnia.

> Esta documentação descreve só a API **v1** (`/api/v1`). As rotas internas do painel (`/api/...`) não são API pública,
> não têm garantia de estabilidade e **não aceitam chave de API**.

## Autenticação

1. Entre como administrador em **Configurações → Integrações (API)** e crie uma chave. Ela aparece **uma única vez**; o servidor guarda só o hash.
2. Envie em todas as chamadas: `Authorization: Bearer odk_...` ou `X-Api-Key: odk_...`.

Cada chave tem:

| Permissão | Dá acesso a |
|---|---|
| `conversations:read` | listar/ler atendimentos e mensagens, setores e atendentes |
| `conversations:write` | responder, finalizar e transferir atendimentos |
| `customers:read` | listar e ler clientes |
| `customers:write` | cadastrar e alterar clientes |

Dê a cada integração **só** as permissões de que ela precisa, e restrinja a chave aos IPs do sistema que a usa (campo "IPs permitidos").
A API respeita a mesma restrição de rede do painel. Revogue a chave na mesma tela se vazar.

## Exemplos

```bash
export OMNI=https://atendimento.suaempresa.com.br
export KEY=odk_xxxxxxxxxxxxxxxx

# Atendimentos em andamento
curl -s -H "Authorization: Bearer $KEY" "$OMNI/api/v1/conversations?status=open&limit=20"

# Responder a um atendimento
curl -s -X POST -H "Authorization: Bearer $KEY" -H "Content-Type: application/json" \
  -d '{"text":"Seu chamado foi resolvido."}' "$OMNI/api/v1/conversations/<id>/messages"

# Buscar cliente por CPF/CNPJ, nome ou telefone
curl -s -H "Authorization: Bearer $KEY" "$OMNI/api/v1/customers?q=51999990000"

# Cadastrar cliente
curl -s -X POST -H "Authorization: Bearer $KEY" -H "Content-Type: application/json" \
  -d '{"name":"Maria Souza","document":"529.982.247-25","phone":"51 99999-0000"}' "$OMNI/api/v1/customers"
```

## Limites e erros

- 300 requisições por minuto por IP (`429` com `Retry-After`).
- `400` dados inválidos · `401` chave ausente, inválida, revogada ou IP não permitido · `403` chave sem a permissão · `404` não encontrado · `409` conflito (ex.: documento já cadastrado).
- Listas usam `limit`/`offset` (máximo 100 por página nos atendimentos, 200 nos clientes).

## O que a API **nunca** expõe

Isto é garantido por código e verificado nos testes automáticos (`tests/api-webhooks.test.mjs`):

- **Documento (CPF/CNPJ) completo:** nas respostas vem sempre mascarado (`•••.•••.247-25`). Na entrada vale o número completo, e a busca por ele funciona.
- **Notas internas** dos atendentes (nunca saem, nem pela API nem nos webhooks).
- **Usuários e senhas:** a lista de atendentes traz só `id`, `nome`, `perfil` e `ativo`: sem e-mail, hash de senha, 2FA, permissões ou tokens.
- **Chaves de API, segredos de webhook, configuração de canais e de IA, backups, auditoria, relatórios, fornecedores e campanhas:** não existem na API v1.
- **Painel:** a chave de API é recusada em qualquer rota do painel (e o login de um usuário é recusado na API v1).
- **Mídia:** os anexos vêm por URL assinada que vale por poucas horas (6 a 7); sem a assinatura o arquivo não abre. Quem tem a URL acessa o arquivo até ela vencer: não a registre em logs públicos.

O que a API entrega, dentro da permissão da chave, é o conteúdo dos atendimentos (textos, anexos, transcrições de áudio) e o cadastro de clientes
(nome, telefone, etiquetas e o documento mascarado). Trate a chave como senha: ela dá acesso a dados pessoais (LGPD).

## Webhooks de saída

Cadastre uma URL em **Integrações → Webhooks** e escolha os eventos: `conversation.created`, `conversation.queued`, `conversation.assigned`,
`conversation.closed`, `conversation.rated`, `message.received`, `message.sent` (e `ping`, para teste).

Cada entrega é um `POST` JSON com os cabeçalhos:

| Cabeçalho | Conteúdo |
|---|---|
| `X-OmniDesk-Event` | nome do evento |
| `X-OmniDesk-Delivery` | id da entrega (use para deduplicar) |
| `X-OmniDesk-Signature` | `t=<timestamp>,v1=<hex>` |

**Verifique a assinatura:** `v1` = HMAC-SHA256, em hexadecimal, de `"<t>.<corpo bruto>"` com o segredo do webhook.
Recuse se o `t` for muito antigo (sugestão: mais de 5 minutos) para evitar repetição.

```js
import { createHmac, timingSafeEqual } from 'node:crypto';
function valid(secret, header, rawBody) {
  const { t, v1 } = Object.fromEntries(header.split(',').map((p) => p.split('=')));
  if (Math.abs(Date.now() / 1000 - Number(t)) > 300) return false;
  const mine = createHmac('sha256', secret).update(`${t}.${rawBody}`).digest('hex');
  return mine.length === v1.length && timingSafeEqual(Buffer.from(mine), Buffer.from(v1));
}
```

Falhas são reenviadas automaticamente com espera crescente; o histórico e o botão de reenviar ficam na tela de Integrações.
Os destinos são validados contra SSRF (endereços internos são recusados). Os payloads usam o mesmo formato público da API (sem campos internos).

## Mantendo a documentação em dia

`docs/openapi.json` é gerado do código: depois de mudar `apps/api/src/integrations/openapi.ts`, rode
`npm run build` na API e `node scripts/gen-openapi.mjs`. O teste de CI falha se o arquivo estiver desatualizado.
