# Política de segurança

## Como reportar uma vulnerabilidade

**Não abra uma issue pública** para falhas de segurança.

Use o relato privado do GitHub: aba **Security → Report a vulnerability** deste repositório
(<https://github.com/Raphaeleckert123/omnidesk/security/advisories/new>).

Inclua, se possível: o que acontece, como reproduzir (passos ou requisição), a versão (commit) e o impacto que você imagina.
Você receberá uma resposta de que o relato foi recebido em até **7 dias**, e a correção é tratada por gravidade
(crítica e alta primeiro). Quem reportar de boa-fé será citado nos créditos da correção, se quiser.

## O que vale reportar

Falhas que permitam, por exemplo: acessar dados de outra empresa, entrar sem senha, escalar permissão, executar código,
ler arquivos do servidor, fazer a API chamar endereços internos (SSRF), vazar segredos ou chaves, burlar os limites de tentativa
ou a restrição de rede do painel.

Fora do escopo: ataques que exigem acesso físico ou o computador do usuário já comprometido, testes de negação de serviço em
massa, engenharia social, e achados sem impacto demonstrável.

## Versões com correção

Só a versão mais recente da branch `main` recebe correções. Quem usa o OmniDesk deve manter a instalação atualizada
(`sh deploy/update.sh`).

## Para quem instala o OmniDesk

Antes de colocar dados reais de clientes em produção:

- Siga o passo a passo de [docs/IMPLANTACAO.md](docs/IMPLANTACAO.md) e o checklist de [deploy/README.md](deploy/README.md).
- Não existe login ou senha padrão: o primeiro administrador é criado em `/setup` com o código de primeiro acesso.
  Nunca rode o `seed` (é só para desenvolvimento e testes).
- Mantenha `.env`, chaves de criptografia e backups fora do Git e com acesso restrito. Teste a restauração do backup.
- Restrinja o painel à rede da empresa ou VPN (`PANEL_ALLOWED_NETWORKS`).
- Faça um **teste de invasão (pentest) profissional** antes de operar com dados reais.

## Iscas (honeypots)

O sistema registra e bloqueia IPs que tocam em iscas (caminhos de scanner como `/.env`, logins de demonstração antigos e a chave
de API falsa `odk_0000exemplo0000chave0000falsa0000`). Isso **detecta**; não substitui as defesas reais. Detalhes na seção
Segurança do [README](README.md#segurança). Ajuste: `HONEYPOT_BAN_MINUTES` (0 desliga o bloqueio) e `HONEYPOT_EMAILS`.

## Verificação contínua

Cada mudança roda mais de mil verificações automáticas (inclusive isolamento entre empresas, força bruta, SSRF e
criptografia), e o Dependabot propõe atualizações de dependências toda semana.
