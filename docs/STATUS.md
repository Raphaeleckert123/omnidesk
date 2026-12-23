# OmniDesk — Estado atual: o que foi validado e o que falta

Atualizado em 18/12/2026. Este documento separa o que foi **comprovado** do que foi **só testado com simulação** e do que **ainda não foi feito**. A lista de
funcionalidades futuras está em [`ROADMAP.md`](ROADMAP.md); a implantação do zero em [`IMPLANTACAO.md`](IMPLANTACAO.md); o canal oficial do WhatsApp em
[`CANAL-OFICIAL-WHATSAPP.md`](CANAL-OFICIAL-WHATSAPP.md).

## Como ler os níveis de validação

| Nível | Significado |
|---|---|
| **A. Real** | Usado de verdade, em navegador ou celular, contra o componente verdadeiro (ex.: Asterisk real, Chromium real). |
| **B. Simulado** | Testado automaticamente contra um servidor falso que imita a API (Meta, Telegram, Asterisk, S3). Prova a lógica, **não** prova o comportamento do serviço real. |
| **C. Não testado** | Escrito, mas sem teste que o exercite, ou depende de algo que ainda não existe (número real, chave de terceiros). |

Os testes automáticos rodam no CI do GitHub e localmente com `tests/ci.sh` (último resultado completo: **1014 verificações OK, 0 falhas**).
O CI roda tudo contra servidores simulados, então um CI verde é nível B, nunca A.

## 1. Núcleo de atendimento

| Área | Nível | Observação |
|---|---|---|
| Fila, distribuição por setor, prioridade, SLA, reabrir, histórico, filtros | B + uso em A | Testes automáticos e uso no painel. |
| Webchat, notas internas, respostas rápidas, etiquetas, base de conhecimento | B + A | Uso diário no painel. |
| Clientes, CRM (campos, duplicados, mesclagem, linha do tempo, CSV) | B | Empresas e oportunidades **não existem ainda** (roadmap). |
| Relatórios e permissões granulares | B | |
| Campanhas de template (WhatsApp) | B | Depende de templates aprovados pela Meta (ver canal oficial). |
| Pesquisa de satisfação (CSAT) | B | |
| LGPD (exportar, anonimizar, retenção) | B | |
| API pública, webhooks de saída, `docs/API.md` e `openapi.json` | B | Testes confirmam que dado sensível não vaza (documento sempre mascarado). |
| Fornecedores | B | |
| Backup em nuvem (S3 compatível, chaves `age`), só os anexos novos a cada dia, restauração | B | Com 300 mil anexos (2,3 GB) e nada novo, o backup leva 12 s e ocupa 7 MB. **Falta** restaurar de verdade numa máquina limpa e cronometrar (ver pendências). |
| Criptografia em repouso, restrição do painel à rede da empresa/VPN, IPv6/HTTP3 | B | Pentest interno feito, com correções. |
| Carga: 400 clientes em minutos, 10 atendentes (`tests/carga-incidente.mjs`) | B | p95 do webhook ≤ 95 ms, nenhuma mensagem perdida. Achado aberto: puxar da fila na mão ignora `maxConcurrent`. |

## 2. Telefonia (PABX / VoIP) — ramais internos

O PABX é um Asterisk que só cuida do áudio; a API decide URA, filas e transferências. O atendente fala **no navegador** (SIP sobre WebSocket + WebRTC).

| Item | Nível | Observação |
|---|---|---|
| Ramal ↔ ramal pelo softphone do painel, com áudio nos dois sentidos | **A** | Usado em ambiente de teste real (Asterisk em Docker, perfil `voz`). |
| Gravação de ligação interna, arquivada e ouvível no histórico | **A** | Havia um defeito (a ligação interna não gravava); corrigido e revalidado. |
| Qualidade de áudio (eco, ruído, ganho, escolha de microfone/saída, indicador de qualidade) | **A** | Opus entre navegador e Asterisk. Melhorias de filtragem estão pendentes (seção 5). |
| Softphone flutuante, minimizável, fora da barra lateral; tom das teclas (DTMF) | **A** | Tom das teclas é novo e ainda não foi confirmado pelo usuário. |
| URA, fila ACD, espera com áudio, transferência, conferência, transbordo | **B** | `tests/voz.test.mjs` com Asterisk simulado (`mock-ari.mjs`). |
| Carga de voz (250 atendentes, 248 ligações simultâneas) | **B** | `tests/voz-carga.mjs`, simulada. |
| Escala automática dos motores (liga, divide as telas, repõe, desliga) | **B** | `tests/motores.test.mjs`, com processos de verdade: nenhum pedido perdido subindo de 1 para 3 e descendo. Com a carga geral (`tests/carga.sh`) numa máquina de 4 núcleos, começando em 1 motor: 300 atendentes de 139 para 63 ms (p95 da resposta) com 2 motores, 450 atendentes de 448 para 149 ms com 3, nenhum erro. **Falta** observar um dia inteiro de movimento real. |
| Carga geral: 450 atendentes de chat com 3 motores, ou 200 de chat e 250 de voz com backup rodando | **B** | `tests/carga.sh`, em 4 vCPUs. Resposta p95 ≤ 173 ms, sem erros. Áudio real medido à parte, sem WebRTC. |
| Número de saída por ramal, discagem para fora pelo telefone de mesa ou ATA, endereço do aparelho e trava | **B** | `tests/voz-numero.test.mjs` (simulado) e `tests/asterisk.test.mjs` (Asterisk real, operadora e aparelho simulados). **Falta** confirmar com a operadora e com um aparelho físico: cada operadora lê o número num cabeçalho. |
| Kamailio na frente de vários Asterisk | **B** | Testa só a configuração gerada e o segredo dos ramais. |
| Gravações novas compactadas em Opus, com conferência antes de apagar o original | **B** | `tests/gravacao.test.mjs` com voz de telefone (9 vezes menor, mesma duração) e `tests/asterisk.test.mjs` com gravação de um Asterisk de verdade. **Falta** ouvir uma ligação real da operadora. |
| Gravações em armazenamento S3 externo e prazo de guarda | **B** | S3 simulado que confere a assinatura. |
| Fail2ban, firewall, SIP/TLS | **C** | Arquivos prontos em `deploy/`; sem teste com tráfego real. |
| **Tronco SIP de operadora (ligações de fora para dentro e de dentro para fora)** | **C** | **Nunca foi testado com uma linha real.** Depende do número fixo (ver pendências). |
| Ramal com o app aberto no celular | **A (parcial)** | Funcionou em modo teste local (ver seção 4). Sem https não funciona fora desse modo. |

## 3. WhatsApp

| Item | Nível | Observação |
|---|---|---|
| Mensagens (receber e responder), templates, conversa ativa, janela de 24 h | **B** | Meta simulada. Uma parte foi exercitada com a Meta real pelo Tailscale Funnel e número de teste durante o desenvolvimento, mas **não** com um número de produção. |
| Ligações **recebidas** pelo WhatsApp (Calling API): toque, atender no navegador, perdida/recusada | **B** + WebRTC do Chromium real | `tests/whatsapp-chamadas.test.mjs` (40 verificações). A resposta SDP e a conexão WebRTC foram validadas num Chromium real com microfone falso. |
| Contra a **Meta real** | **C** | Os nomes de endpoints e campos da Calling API vieram de guias de terceiros, porque a documentação da Meta não estava acessível na ocasião. **Confirme contra a documentação oficial ao ligar o número real.** |
| Gravação da ligação do WhatsApp, ligação de saída, espera na fila de voz | **C** | Não existem (roadmap). |

## 4. Aplicativo Android

| Item | Nível | Observação |
|---|---|---|
| Painel responsivo no celular (gaveta, lista/conversa) | **A** | Verificado em celular real e em emulação. |
| PWA instalável | **B** | Manifesto e ícones conferidos por teste estático; instalação pelo Chrome não foi confirmada pelo usuário. |
| APK (Capacitor), escolha de servidor por domínio ou IP | **A** | Instalado e usado em celular real. |
| Modo teste local (túnel `127.0.0.1`) liberando o microfone sem https | **A** | Confirmado no celular ("funcionou"). Só para teste. |
| Microfone em produção (`https`) | **C** | Esperado funcionar (contexto seguro); não testado ainda. |
| Notificação com o app fechado, toque de ligação em segunda plano | **C** | Não existe: exige push (Firebase). Sem isso o app só avisa aberto. |
| APK assinado, publicação na Play Store | **C** | O APK gerado é de teste (debug). |

## 5. Pendências e próximos passos

**Para entrar em produção de verdade (ordem sugerida):**
1. Número fixo real, contratado numa operadora: tronco SIP no Asterisk e teste de ligação de fora para dentro e de dentro para fora. → [`IMPLANTACAO.md`](IMPLANTACAO.md), seção do PABX.
2. Canal oficial do WhatsApp com esse número (ou outro) e validação da Calling API contra a Meta real. → [`CANAL-OFICIAL-WHATSAPP.md`](CANAL-OFICIAL-WHATSAPP.md).
3. Servidor com domínio e `https` (necessário para microfone no celular e no navegador fora do `localhost`).
4. Restaurar um backup numa máquina limpa e cronometrar.
5. Ativar no GitHub: Dependabot, secret scanning e proteção da branch `main` (hoje desligados).

**Funcionalidades pendentes (detalhes em [`ROADMAP.md`](ROADMAP.md)):**
- Qualidade de áudio: redução de ruído por IA, Opus ajustado para voz (FEC/DTX), filtros de voz, aviso de áudio ruim, qualidade por chamada nos relatórios.
- Push Android (Firebase) e toque de ligação em tela cheia.
- Modo incidente (aviso automático de falha em massa) e limite ao puxar da fila.
- Gravação e ligação de saída pelo WhatsApp.
- Agenda com Google/Microsoft/CalDAV, empresas e oportunidades no CRM, automações por evento.
- Redundância: já há vários motores da API na mesma máquina, que se substituem sozinhos, e cópia contínua do banco. Falta um segundo servidor de prontidão (banco réplica) e a troca automática entre eles.

## 6. Riscos conhecidos a ter em mente

- **Dependência da Meta:** regras e elegibilidade da Calling API variam por país e mudam; confirme com a conta real antes de prometer o recurso a um cliente.
- **Chave de criptografia:** `DATA_ENCRYPTION_KEY` perdida = dados e backups ilegíveis. Guarde cópia fora do servidor.
- **Hospedagem:** se o servidor ficar dentro da rede da empresa, uma queda de fibra ou energia derruba o atendimento junto.
- **Mídias em disco local** (`MEDIA_DIR`): com mais de uma instância, use volume compartilhado ou S3.
