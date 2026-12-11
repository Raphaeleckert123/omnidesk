# OmniDesk — Central de atendimento omnichannel (MVP)

Plataforma de atendimento multiempresa (SaaS) com fila, setores, distribuição automática, webchat,
WhatsApp Cloud API e painel em tempo real.

![Painel de atendimento](docs/screenshots/painel-atendimento.png)

## O que já funciona (Fase 1)

| Área | Recursos |
|---|---|
| **Multiempresa** | Cada empresa (tenant) tem usuários, setores, canais e conversas isolados. Cadastro de novas empresas opcional. |
| **Usuários e perfis** | Administrador, supervisor e atendente, com permissões diferentes. Limite de atendimentos simultâneos por pessoa. |
| **Setores** | Atendentes podem estar em vários setores. Três formas de distribuição: *menos ocupado*, *rodízio* ou *manual* (atendente puxa da fila). |
| **Menu automático (URA de texto)** | Saudação configurável e menu numerado para o cliente escolher o setor. Opção inválida é tratada. |
| **Fila e distribuição** | Conversas entram na fila do setor e vão para quem está online, disponível e com vaga. Quando alguém fica livre, puxa a próxima. Seguro com várias instâncias da API (trava no banco). |
| **Painel do atendente** | Abas Meus / Fila / Todos / Finalizados, busca, chat em tempo real, notas internas, respostas rápidas com `/atalho`, transferência para setor ou pessoa (com observação), finalizar, dados do contato e histórico de atendimentos anteriores. Aviso sonoro de nova conversa. |
| **Status do atendente** | Disponível / em pausa. Só quem está disponível recebe conversas automaticamente. |
| **Webchat** | Widget para qualquer site, com uma linha de código. Cor e nome configuráveis. Reconecta sozinho e recupera o histórico. |
| **WhatsApp (Cloud API oficial)** | Webhook com verificação da Meta e validação da assinatura HMAC; recebimento de texto, botões e respostas de listas; envio de texto; status de entrega (enviado/entregue/lido/falhou); eventos duplicados ignorados. |
| **Painel de indicadores** | Fila, em atendimento, finalizados hoje, espera média, tempo da 1ª resposta, duração média, situação por setor e por atendente. |
| **Auditoria** | Logins, falhas, bloqueios, 2FA, alterações de usuários, setores, canais, transferências e finalizações. |
| **API REST** | Tudo que o painel faz está disponível em `/api/*` (lista abaixo). |

## Segurança

- Senhas com **Argon2id**; política de senha forte; tempo de resposta igual para e-mail existente ou não.
- **2FA (TOTP)** com QR Code; segredo criptografado no banco.
- **Bloqueio de conta** após 5 tentativas erradas (15 min) e **limite de requisições** por IP (mais restrito no login).
- **Access token** de 15 minutos, guardado só na memória do navegador. **Refresh token** em cookie `HttpOnly` + `SameSite=Strict`, guardado no banco só como hash e **trocado a cada uso**. Se um token antigo for reutilizado (sinal de roubo), a sessão inteira é revogada.
- Desativar um usuário, mudar o perfil ou trocar a senha **derruba o acesso em até 10 segundos**, inclusive a conexão em tempo real.
- **Isolamento por empresa e por setor** em todas as consultas. Atendente só vê conversas dele ou da fila dos seus setores. Eventos em tempo real só vão para quem pode ver.
- Segredos dos canais (tokens da Meta) **criptografados com AES-256-GCM** e nunca devolvidos pela API.
- Validação estrita de todas as entradas (campos extras são recusados), limites de tamanho, cabeçalhos de segurança (Helmet/CSP), CORS restrito no painel.
- Tokens de visitante do webchat usam um segredo separado e não acessam o painel (e vice-versa).

> **Importante:** isso segue boas práticas, mas **não substitui** um teste de invasão (pentest) e uma revisão de segurança
> profissional antes de colocar dados reais de clientes em produção.

## Arquitetura

```
apps/
  api/   NestJS 12 + TypeORM + PostgreSQL + Redis + Socket.IO   (porta 3001)
  web/   Next.js 16 + React 19 + Tailwind 4                      (porta 3000)
tests/   testes de ponta a ponta (fluxo e segurança)
```

- O painel chama `/api/*` no próprio domínio e o Next.js repassa para a API (por isso o cookie pode ser `SameSite=Strict`).
- Tempo real via Socket.IO com **adapter Redis**: dá para rodar várias instâncias da API atrás de um balanceador.
- Canais são plugáveis: `ConversationsService.handleInbound()` recebe mensagens de qualquer canal e
  `ChannelDispatcher` entrega as respostas. Para um canal novo (Instagram, Telegram, e-mail...), basta um
  controlador de entrada e um `case` no dispatcher.

## Como rodar

### Opção 1 — Docker (recomendado para servidor)

```bash
cp .env.example .env          # preencha os segredos (comandos de geração estão no arquivo)
docker compose up -d --build
docker compose exec api node dist/seed.js   # opcional: dados de demonstração
```

Painel em http://localhost:3000. Em produção a API aplica as migrações do banco sozinha ao iniciar (`DB_SYNC=false`).

### Opção 2 — Desenvolvimento local

Requisitos: Node.js 22+, PostgreSQL 14+ e Redis 6+.

```bash
# API
cd apps/api
cp .env.example .env          # gere os segredos indicados
npm install
npm run dev                   # cria as tabelas (DB_SYNC=true) e sobe em :3001
npm run seed                  # em outro terminal: empresa de demonstração

# Painel
cd apps/web
cp .env.example .env.local
npm install
npm run dev                   # http://localhost:3000
```

**Usuários de demonstração** (senha `SENHA-REMOVIDA`):
`admin@teste.invalid`, `supervisor@teste.invalid`, `ana@teste.invalid`, `bruno@teste.invalid`.

O comando `npm run seed` mostra o link da página de teste do webchat (`/demo.html?channel=...`).
Abra-a em outra janela para conversar como cliente.

### Testes

Com a API rodando e o seed aplicado num banco limpo:

```bash
cd tests && npm install && npm test
```

São 57 verificações: menu automático, distribuição, isolamento entre setores e empresas, notas internas,
transferência, finalização, 2FA, rotação e roubo de sessão, bloqueio de conta, revogação de acesso e
assinatura do webhook do WhatsApp.

## Configurando o WhatsApp

1. Crie um app em developers.facebook.com, adicione o produto **WhatsApp** e gere um **token permanente** (usuário do sistema).
2. No painel: **Canais → + WhatsApp**. Informe o *Phone number ID*, o *access token* e o *app secret*.
3. Copie a **URL do webhook** e o **token de verificação** exibidos e cole na configuração de webhook do app da Meta
   (assine o campo `messages`). A URL precisa ser pública e com HTTPS.

Observações: a Meta só permite mensagens livres até 24 h após a última mensagem do cliente. Depois disso é preciso usar
**templates aprovados**, previstos para a próxima fase. Mídias (áudio, imagem, documento) chegam como aviso de texto por enquanto.

## Endpoints principais

| Método | Rota | Uso |
|---|---|---|
| POST | `/api/auth/login`, `/api/auth/2fa/verify`, `/api/auth/refresh`, `/api/auth/logout` | Sessão |
| GET/POST | `/api/conversations?view=mine\|queue\|all\|closed`, `/api/conversations/:id/messages` | Conversas e mensagens |
| POST | `/api/conversations/:id/accept` · `/transfer` · `/close` | Ações de atendimento |
| GET/POST/PATCH | `/api/users`, `/api/departments`, `/api/channels`, `/api/quick-replies` | Administração |
| GET | `/api/dashboard`, `/api/audit-logs` | Gestão |
| GET/POST | `/api/public/webchat/...` | Widget (público) |
| GET/POST | `/api/webhooks/whatsapp/:chave` | Webhook da Meta |

## Próximas fases

| Fase | Entrega |
|---|---|
| 2. Automação | Editor visual de fluxos (chatbot/URA), horário de atendimento, mensagens fora do expediente, templates do WhatsApp, mídias |
| 3. IA | Assistente com base de conhecimento (RAG), resumo de conversa, sugestão de resposta, classificação de intenção, passagem para humano |
| 4. Integrações | Chaves de API por empresa, webhooks de saída, documentação OpenAPI, integrações com CRM/ERP |
| 5. Voz e gestão | URA de voz (Asterisk/Twilio), relatórios exportáveis, pesquisa de satisfação (CSAT/NPS), Instagram/Messenger/e-mail |
| 6. Endurecimento | Ferramentas de LGPD (exportar/anonimizar dados), retenção de dados, testes de carga, monitoramento, pentest |
