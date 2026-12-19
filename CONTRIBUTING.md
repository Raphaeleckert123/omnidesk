# Como contribuir

Obrigado por ajudar. Este guia mostra como rodar o projeto, o que esperar de uma mudança e como enviá-la. Para entender o código, comece por [`docs/ARQUITETURA.md`](docs/ARQUITETURA.md).

## Preparar o ambiente

Requisitos: Node.js 22+, PostgreSQL 14+ e Redis 6+ (ou Docker). O passo a passo está no [README](README.md), seção "Como rodar".

```bash
cd apps/api && cp .env.example .env && npm install && npm run dev      # API em :3001
cd apps/web && cp .env.example .env.local && npm install && npm run dev # painel em :3000
```

Não existe usuário padrão. No primeiro acesso o painel abre `/setup`; o código de instalação aparece no log da API. Para dados de teste em desenvolvimento:
`ALLOW_DEMO_SEED=true SEED_PASSWORD='<sua senha>' npm run seed` (nunca em produção).

## Antes de enviar

1. **Compile e confira os tipos:** `cd apps/api && npm run build` e `cd apps/web && npx tsc --noEmit`.
2. **Rode os testes** que a mudança toca, ou todos: `tests/ci.sh` (precisa de um banco descartável em `DATABASE_URL`; o script o recria). Todos devem passar.
3. **Teste novo para comportamento novo.** Corrigiu um defeito? Escreva primeiro o teste que o reproduz.
4. **Documentação:** atualize o README ou os documentos de `docs/` quando mudar algo que o usuário vê.
5. **Segredos:** nunca versione `.env`, chaves, tokens, IPs ou dados de clientes. Exemplos nos documentos devem ser genéricos (`192.168.0.10`, `suaempresa.com.br`).

## Convenções de código

- **TypeScript estrito.** Evite `any`; valide toda entrada externa com DTO (`class-validator`) no controlador.
- **Multiempresa:** toda consulta filtra por `tenantId`.
- **Comentários explicam o porquê**, não o óbvio. Funções e arquivos grandes ganham um comentário de abertura dizendo o que fazem e quando usar.
- **Arquivos pequenos e com um assunto só.** Passou de ~400 linhas ou mistura assuntos? Divida.
- **Idioma:** mensagens ao usuário, comentários e documentação em português do Brasil; nomes de código em inglês.
- **Painel:** sem classes `dark:` (o tema escuro usa variáveis CSS); cores de `Badge`: `gray|blue|green|yellow|red`.
- **Banco:** toda alteração de tabela tem migração (veja a seção 4 de `docs/ARQUITETURA.md`).

## Fluxo de trabalho

- Trabalhe numa **branch** (`feature/nome-curto`), nunca direto na `main`.
- Commits pequenos, com mensagem em português dizendo **o que mudou e por quê**.
- A `main` só recebe mudanças com o CI completo verde, porque os servidores se atualizam a partir dela.
- Não reescreva a história da `main` (sem `push --force`), salvo para remover dado sensível, e nesse caso avise todos.

## Segurança

Achou uma vulnerabilidade? Não abra uma issue pública com os detalhes: avise o mantenedor em particular primeiro. Veja o que já foi coberto em `docs/STATUS.md`.
