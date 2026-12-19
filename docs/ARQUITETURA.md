# Arquitetura e mapa do código

Para quem vai ler, manter ou estender o OmniDesk. Este documento responde: **onde está cada coisa, como um pedido percorre o sistema e como acrescentar uma funcionalidade
sem quebrar o resto.** Para instalar, veja [`IMPLANTACAO.md`](IMPLANTACAO.md); para o que está validado, [`STATUS.md`](STATUS.md).

## 1. Visão geral

```
                      ┌────────────── apps/web (Next.js 16, React, Tailwind v4) ──────────────┐
 atendente ─ navegador ─▶  painel: /inbox /customers /admin/... /login /setup                  │
 (ou app Android)     └──────────────┬────────────────────────────────────────────────────────┘
                                     │ HTTP /api/*  (o Next repassa)      WebSocket Socket.IO
                                     ▼                                          ▼
 cliente ─ WhatsApp/Telegram/…  ─▶  apps/api (NestJS, TypeScript, ESM) ─────────┤
        ─ webchat ─────────────────▶  controladores → serviços → entidades (TypeORM)
        ─ telefone ─▶ Asterisk ◀────▶  VoiceService (ARI)                       │
                                     │                                          │
                          Postgres 16 (dados cifrados)         Redis (estado volátil, filas, Socket.IO entre instâncias)
```

| Pasta | O que é |
|---|---|
| `apps/api` | Servidor: API REST, tempo real, integrações, PABX. NestJS. |
| `apps/web` | Painel dos atendentes e administradores. Next.js (App Router). |
| `apps/mobile` | Aplicativo Android (Capacitor): só abre o painel de um servidor escolhido pelo usuário. |
| `deploy/` | Produção: Caddy (HTTPS), Asterisk, Kamailio, fail2ban, backup/restauração, atualização. |
| `tests/` | Testes de ponta a ponta (rodam contra a API real e servidores simulados da Meta, Telegram, Asterisk, S3). |
| `docs/` | Documentação (esta pasta) e a API pública (`API.md`, `openapi.json`). |
| `simulacoes/` | Simulação de um provedor de internet (base de conhecimento, ERP falso) para testar atendimento com IA. |
| `scripts/` | Utilitários (ex.: geração do `openapi.json`). |

**Princípios do projeto**
- **Multiempresa (tenant):** toda tabela de negócio tem `tenantId` e toda consulta filtra por ele. Nunca consulte sem o `tenantId` do usuário autenticado.
- **Dados sensíveis cifrados em repouso** (mensagens, anexos, segredos de canais): colunas `encryptedText` e `encryptedJson`, com `DATA_ENCRYPTION_KEY`. Por isso não se busca texto de mensagem em SQL.
- **Segurança por camadas:** rede (o painel só abre na rede da empresa/VPN), autenticação, perfil e permissões, limite de requisições, auditoria.
- **Nada de segredo ou dado de cliente no código.** Configuração vem do `.env`.

## 2. API (`apps/api/src`)

Cada pasta é um **módulo de negócio**. O padrão é sempre o mesmo: `*.controller.ts` (rotas HTTP, validação e permissão) → `*.service.ts` (regra de negócio) → `entities/` (tabelas).

| Pasta | Responsabilidade |
|---|---|
| `auth/` | Login, 2FA (TOTP), sessões (refresh token em cookie httpOnly), bloqueio por tentativas, **primeiro acesso (`/setup`)**. |
| `users/`, `departments/` | Usuários, perfis, permissões, setores e membros. |
| `conversations/` | **Núcleo do atendimento:** conversas, mensagens, fila, roteamento (`routing`), SLA, CSAT, envio por canal (`channel-dispatcher`). |
| `channels/` | Canais: Telegram, Instagram/Messenger, e-mail (IMAP/SMTP) e o cadastro de todos os canais. |
| `whatsapp/` | WhatsApp Cloud API: webhook de mensagens, envio, templates e **ligações recebidas** (`whatsapp-calls`). |
| `webchat/` | Chat do site: visitante anônimo com token próprio. |
| `flows/` | Editor/execução de fluxos (chatbot e URA por texto). |
| `ai/` | IA: assistente por canal, base de conhecimento, transcrição de áudio, resumo e avaliação. Provedores em `providers.ts`. Disjuntor em `ai-breaker.service.ts` (incidente e teto de tokens). Perguntas sem resposta em `unanswered.service.ts`. |
| `voice/` | **PABX:** `voice.service` (URA, fila, distribuição, ligações), `ari.client` (fala com o Asterisk), `asterisk-config` (gera a configuração), `voice-reports.service` (relatórios e CSV), `internal-calls` (ramal↔ramal), `acd.store` (estado da fila no Redis). |
| `media/` | Anexos (cifrados), disco local ou S3: gravação, link assinado e `upload-safety.ts` (tipo real, bombas de pixel/zip, remoção de GPS/EXIF). |
| `security/` | **Iscas (honeypots):** `honeypot.service` bloqueia IP que toca em caminho de scanner, login de demonstração antigo ou chave de API falsa. **Entrada dos canais:** `inbound-guard.service` limita arquivos por cliente e remove links fora da lista permitida; a inspeção de arquivos está em `media/upload-safety.ts`. **Incidente em massa:** `incident.service` (aviso com previsão, inscritos para a normalização, gatilho pela fila). **Flood:** `flood-guard.service` limita mensagens por cliente e põe o canal em contenção quando entram atendimentos novos demais. |
| `automation/` | **Automações:** regras "quando X, faça Y" sobre os eventos do atendimento (SLA, parado, encerrado, reaberto), com histórico e repetição. |
| `customers/`, `suppliers/` | Cadastro de clientes (com campos personalizados, duplicados, linha do tempo) e fornecedores. |
| `campaigns/` | Disparos em massa de templates do WhatsApp, com ritmo e opt-out. |
| `reports/`, `dashboard/` | Relatórios e painel de indicadores. |
| `integrations/` | **API pública** (chaves `odk_…`, escopos), webhooks de saída e geração do OpenAPI. |
| `privacy/` | LGPD: exportar, anonimizar, retenção, página de privacidade. |
| `backups/` | Backup agendado, cifrado, com envio para nuvem (S3 compatível). |
| `audit/` | Registro de quem fez o quê. |
| `realtime/` | Socket.IO: namespaces `/agents` (painel) e `/webchat` (visitantes), salas por empresa/setor/usuário, adaptador Redis para várias instâncias. |
| `common/` | Peças compartilhadas: criptografia, guardas de acesso, permissões, rede/IP, cliente HTTP seguro (`safe-fetch`), CSV, telefone. |
| `entities/` | Todas as tabelas (TypeORM). Registre as novas em `entities/index.ts`. |
| `migrations/` | Alterações do banco, aplicadas sozinhas ao iniciar em produção. |
| `config.ts` | **Único** lugar que lê variáveis de ambiente (e recusa segredos fracos). |
| `app.module.ts` | Registro de controladores e serviços. |
| `seed.ts`, `remove-demo.ts` | Só para desenvolvimento/testes e para limpar instalações antigas. |

### Caminho de um pedido HTTP

```
Requisição ─▶ main.ts: helmet, cookies, limite de corpo, restrição de rede do painel (PANEL_ALLOWED_NETWORKS)
          ─▶ ClientThrottlerGuard       limite de requisições por IP
          ─▶ JwtAuthGuard               token de acesso (ou chave de API `odk_…` nas rotas públicas com @ApiScope); @Public() libera
          ─▶ RolesGuard                 @Roles(...) e @Can('permissão')
          ─▶ ValidationPipe             valida o corpo pelo DTO (class-validator)
          ─▶ Controller ─▶ Service ─▶ TypeORM ─▶ Postgres (sempre filtrando por tenantId)
```

Os guardas globais estão em `common/guards.ts` e registrados em `app.module.ts`. O estado do usuário (ativo, versão da sessão, permissões) fica em cache por 10 s.

### Caminho de uma mensagem recebida (WhatsApp)

1. A Meta chama `POST /api/webhooks/whatsapp/:chave` (`whatsapp/whatsapp.controller.ts`), que confere a **assinatura** com o App Secret.
2. `ConversationsService.handleInbound` (`conversations/conversations.service.ts`) acha ou cria contato e conversa numa transação, trata a pesquisa de satisfação e o menu simples de setores, e chama o fluxo/IA do canal quando houver. `MessagingService.save` **cifra e grava** a mensagem; `MessagingService.publish` avisa painel e webhooks.
3. Sem atendente, `routing.service.ts` escolhe a distribuição do setor (menos ocupado, rodízio ou manual); a conversa entra na **fila**.
4. `realtime.service.ts` avisa o painel pela sala certa (`tenant`, `dept`, `user`); o painel toca o som e atualiza a lista.
5. A resposta do atendente faz o caminho inverso: `ConversationsService.sendMessage` → `MessagingService` → `ChannelDispatcher` (escolhe o cliente do canal) → API do canal.

### Telefone (PABX)

O Asterisk só cuida do áudio. `voice.service.ts` recebe os eventos pelo ARI, executa a URA, coloca na fila (`acd.store.ts`, estado no Redis) e liga ao atendente, cujo navegador atende por SIP/WebRTC
(`apps/web/src/lib/phone.tsx`). Ligações do WhatsApp são outro caminho: sinalização na API (`whatsapp-calls.service.ts`) e voz direta entre o navegador e a Meta (`apps/web/src/components/WaCallDock.tsx`).

## 3. Painel (`apps/web/src`)

| Pasta | Conteúdo |
|---|---|
| `app/` | **Rotas** (cada pasta com `page.tsx` é uma tela). `(app)/` é a área logada, com o menu e o telefone; `login/`, `setup/`, `signup/` ficam fora dela. |
| `app/(app)/inbox/` | Tela de atendimento (lista de conversas, conversa, composição, painéis do cliente, IA, transferência). |
| `app/(app)/admin/` | Telas de configuração (usuários, canais, PABX, fluxos, IA, backups…). |
| `components/` | Peças reutilizáveis: `ui.tsx` (botões, campos, modal), `PhoneWidget` (telefone flutuante), `WaCallDock` (ligação do WhatsApp), `sound-alerts`. |
| `lib/` | Lógica compartilhada: `api.ts` (chamadas HTTP e renovação de sessão), `auth.tsx`, `socket.tsx` (tempo real), `phone.tsx` (softphone), `sounds.ts` (avisos e tom das teclas), `origin.ts`, `theme.tsx`. |
| `proxy.ts` | Cabeçalhos de segurança (CSP com nonce) em cada resposta. |

Convenções do painel: componentes funcionais com hooks; estilos Tailwind; **não use `dark:`** (o tema escuro é por variáveis CSS); cores de `Badge` são `gray|blue|green|yellow|red`;
telas pequenas ficam em `_components/` ao lado da `page.tsx`.

## 4. Banco de dados

- Postgres 16, TypeORM. Em produção `DB_SYNC=false` e as **migrações** em `apps/api/src/migrations` rodam ao iniciar.
- Para criar uma migração: compile (`npm run build`), aplique as migrações num banco vazio, rode `migration:generate` e revise o arquivo (apague linhas que não sejam suas).
- Redis guarda o que é volátil: estado da fila de voz, limites de requisição, sessões revogadas, comunicação entre instâncias do Socket.IO.

## 5. Como acrescentar uma funcionalidade

1. **Tabela nova?** Crie a entidade em `entities/`, registre em `entities/index.ts` (import, export e lista `ENTITIES`) e gere a migração.
2. **Módulo:** crie a pasta com controlador e serviço e registre em `app.module.ts`.
3. **Acesso:** proteja a rota. Defina a permissão em `common/permissions.ts` e use `@Can('…')` ou `@Roles(…)`. Rota sem decorador exige login; só use `@Public()` para o que realmente é público (e então limite as requisições e valide tudo).
4. **Dados do cliente:** filtre sempre por `tenantId`; se o dado for sensível, use as colunas cifradas.
5. **Tela:** crie a `page.tsx` em `app/(app)/…`, adicione ao menu em `app/(app)/layout.tsx` com a permissão certa.
6. **Teste de ponta a ponta:** acrescente um `tests/*.test.mjs` e registre em `tests/ci.sh`. Mexeu na API pública? Rode `node scripts/gen-openapi.mjs` e confira `docs/openapi.json`.
7. **Documente:** README (para o usuário), este arquivo (se criou módulo) e `STATUS.md` (o que foi validado e como).

## 6. Mapa rápido: "quero mudar X, onde mexo?"

| Quero… | Arquivo |
|---|---|
| Regra de distribuição de conversas | `conversations/routing.service.ts` |
| Prazos de SLA e alertas de parado | `conversations/sla.service.ts` |
| Tela de atendimento | `apps/web/src/app/(app)/inbox/` |
| Mensagem do WhatsApp (envio/recebimento) | `whatsapp/`, `conversations/channel-dispatcher.service.ts` |
| Ligação do WhatsApp | `whatsapp/whatsapp-calls.service.ts`, `apps/web/src/components/WaCallDock.tsx` |
| URA/fila do telefone | `voice/voice.service.ts`, `voice/acd.store.ts` |
| Automações (regras por evento) | `automation/automation.service.ts`; eventos vêm de `conversations/conversation-events.ts` |
| Relatórios de telefonia | `voice/voice-reports.service.ts` |
| Softphone, áudio, microfone | `apps/web/src/lib/phone.tsx`, `components/PhoneWidget.tsx` |
| Permissões | `common/permissions.ts` |
| Quem acessa o painel por rede | `common/network.ts` |
| Variáveis de ambiente | `config.ts` e `.env.example` |
| Sons de aviso e tom das teclas | `apps/web/src/lib/sounds.ts` |
| Backup e restauração | `backups/`, `deploy/backup.sh`, `deploy/restore.sh` |
| Aplicativo Android | `apps/mobile/` |
