# Política de segurança

## Como reportar uma vulnerabilidade

**Não abra uma issue pública** com detalhes de falhas de segurança.

1. **Relato privado (preferido):** aba **Security → Report a vulnerability** deste repositório
   (<https://github.com/Raphaeleckert123/omnidesk/security/advisories/new>). Só a pessoa mantenedora vê o relato.
2. **Se esse botão não estiver disponível,** abra uma issue com o título "Contato de segurança" **sem nenhum detalhe técnico**
   (só diga que tem um relato). A pessoa mantenedora responde combinando um canal privado.

Inclua, se possível: o que acontece, como reproduzir (passos ou requisição), a versão (commit) e o impacto que você imagina.
**Não inclua** dados reais de clientes, senhas ou chaves de produção de terceiros nem teste em instalações que não sejam suas.

## O que você pode esperar

| Etapa | Prazo (meta) |
|---|---|
| Confirmação de que o relato foi recebido | até 7 dias |
| Avaliação inicial (aceito, precisa de mais dados ou fora do escopo) | até 14 dias |
| Correção de gravidade crítica ou alta | o quanto antes, em geral até 30 dias |
| Correção de gravidade média ou baixa | próximo ciclo de atualizações |

O projeto é mantido por uma pessoa, então os prazos são metas de boa-fé, não garantias. A gravidade segue o impacto real
(dados de outra empresa, execução de código e entrada sem senha primeiro).

## Divulgação coordenada

Pedimos que a falha **não seja divulgada publicamente antes da correção estar disponível** ou de 90 dias contados da confirmação,
o que vier primeiro. Depois da correção publicamos um aviso (Security Advisory) com a descrição, as versões afetadas e o
crédito a quem reportou, se a pessoa quiser. Quando couber, o aviso pede um identificador CVE.

## Porto seguro

Quem pesquisar e reportar de boa-fé, dentro desta política (sem acessar dados de terceiros além do mínimo necessário para provar a
falha, sem degradar o serviço, sem divulgar antes da correção), não sofrerá ação legal do projeto por causa da pesquisa.

## O que vale reportar

Falhas que permitam, por exemplo: acessar dados de outra empresa, entrar sem senha, escalar permissão, executar código,
ler arquivos do servidor, fazer a API chamar endereços internos (SSRF), vazar segredos ou chaves, burlar os limites de tentativa
ou a restrição de rede do painel, e falhas no aplicativo Android ou nos arquivos de implantação (`deploy/`).

Fora do escopo: ataques que exigem acesso físico ou o computador do usuário já comprometido, testes de negação de serviço em
massa, engenharia social, relatórios de scanner automático sem impacto demonstrável e vulnerabilidades em serviços de terceiros
(informe a eles).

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
