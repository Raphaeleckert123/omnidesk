# OmniDesk — Roadmap (somente o que falta)

Itens já entregues foram descartados desta lista (ver README). Referência de segurança: OWASP ASVS nível 2.
Regras de cada entrega: analisar o código existente, pequenas entregas, testes automatizados, documentação e nada de "seguro" sem evidência.

## 1. Atendimento (prioridade alta)
- [x] Prioridade do atendimento (normal/alta/urgente) com ordenação na fila
- [x] SLA por setor: primeira resposta e resolução, indicador e alerta (escalonamento automático fica na etapa de automação)
- [x] Alerta de atendimento parado (sem resposta há X min) para o atendente e o supervisor
- [x] Reabrir protocolo encerrado (mantendo o número) e histórico de movimentações (quem fez o quê)
- [x] Histórico do cliente dentro do atendimento: ler e pesquisar todas as conversas, transcrições e arquivos, de qualquer canal
- [x] Pesquisa por protocolo, nome, telefone e e-mail
- [ ] Pesquisa pelo conteúdo das mensagens — exige índice sobre texto cifrado
- [x] Filtros avançados: canal, etiqueta, período, SLA, prioridade, sem resposta
- [ ] Agendamento de mensagens
- [ ] Menções (@) em notas internas, com aviso ao mencionado
- [ ] Indicador de digitação e presença (verificar o que já existe)
- [ ] Atalhos de teclado e navegação otimizada para grande volume

## 2. Omnichannel
- [ ] Várias contas do mesmo canal por empresa (revisar o que o modelo já permite)
- [ ] Unificação de contatos entre canais (mesma pessoa em WhatsApp + e-mail)
- [ ] Regras específicas por canal (horário, mensagem de ausência, limites)

## 3. CRM
- [x] Campos personalizados de cliente/contato
- [x] Detecção e mesclagem de duplicados
- [x] Linha do tempo do relacionamento
- [ ] Empresas (vínculo pessoa ↔ empresa-cliente), cadastro leve
- ~~Oportunidades e pipeline de vendas~~: fora do escopo (é CRM de vendas/ERP, não atendimento)
- CRM no que importa para o atendimento (retomado a pedido): **comunicação com o cliente** e **integração com outros sistemas**
  - [ ] Ficha única do cliente com todo o histórico entre canais, empresa vinculada e responsável (carteira)
  - [ ] Preferências de contato e consentimento por canal (canal preferido, não perturbe, horário), respeitados por campanhas e automações
  - [ ] Retornos e lembretes: "ligar de volta / responder até", com aviso ao responsável e vínculo à conversa
  - [ ] Segmentos salvos de clientes (tag, canal, última interação, campo personalizado) para campanhas e relatórios
  - [ ] Sincronização com CRM/ERP externo: importação e atualização periódica (API/CSV/HTTP) com mapeamento de campos e chave de ligação (CPF/CNPJ, e-mail, ID externo)
  - [ ] Eventos de entrada: sistema externo dispara mensagem ou abre atendimento por API (ex.: boleto vencendo, pedido enviado), com idempotência
  - [ ] Eventos de saída padronizados (cliente criado/atualizado, atendimento encerrado, CSAT) para o CRM externo
- [x] Exportação CSV de clientes (importação já existe)

## 4. Automação
- [x] Gatilhos por evento (SLA estourado, atendimento parado, encerrado, reaberto) com condições (setor, prioridade) e ações (prioridade, transferir, avisar, nota, mensagem ao cliente). Falta o gatilho "nova tag"
- [x] Histórico de execuções com repetição automática em falha (3 tentativas). Execução agendada por horário ainda não
- [x] Escalonamento automático por SLA (regra "SLA estourar → prioridade urgente / transferir / avisar")
- [x] Disjuntor da IA: em incidente em massa (botão do supervisor ou fila acima de N) ou consumo de tokens acima do teto por hora, a IA para de atender: o cliente recebe um aviso e vai direto para a fila humana; volta sozinha após um período de calma. Também limita as respostas da IA por conversa (corta laços e abuso)
- [x] Modo incidente completo: em falha em massa (botão do supervisor ou fila acima de N) quem escreve recebe o aviso com a previsão de normalização, sem abrir atendimento; responde 1 para ser avisado quando normalizar ou 2 para falar com atendente mesmo assim; encerra (à mão ou sozinho quando a fila acalma) e avisa só quem pediu. Limite: no WhatsApp o aviso final só chega dentro da janela de 24 h (o painel mostra quantos não foram entregues)
- [x] Limite ao puxar da fila: respeita o limite de cada atendente (configurável em Usuários), com vagas extras e opção "sem limite" em Setores → Regras da fila; supervisores podem ser isentos. Aviso automático de alta demanda ao cliente (fila acima de N, mensagem com {{fila}})
- [x] Perguntas sem resposta: o que a IA não achou na base de conhecimento vira uma lista (agrupada e contada, texto cifrado); a equipe responde (vira artigo), ignora, reabre ou exclui
- [x] Proteção dos canais: arquivos recebidos com limites por cliente (tamanho, tipos, arquivos por minuto, cota diária) e inspeção contra bombas e conteúdo ativo (zip em camadas ou com programa/senha, macros do Office, PDF com JavaScript, CSV com fórmula perigosa); lista de links permitidos nas mensagens recebidas (domínio de verdade, encurtadores e IP removidos)
- [x] Mensagens de erro validadas: filtro global com mensagens fixas (JSON inválido, zlib, 404 sem eco do caminho, raiz em JSON), 500 genérico com o detalhe só no log; teste que provoca erros em todas as rotas e varre as respostas
- [x] Flood de atendimentos: limite de mensagens por minuto por cliente (quem insiste é silenciado 30 min), contenção automática do canal com atendimentos novos demais (só clientes cadastrados ou com atendimento em andamento passam; os outros recebem um aviso uma vez), alerta em tempo real ao supervisor e botão para liberar

## 5. Telefonia
- [x] Ligações recebidas pelo WhatsApp (Calling API): toque, atender no navegador via WebRTC, perdida/recusada, histórico (falta validar com a Meta real)
- [ ] Ligações do WhatsApp: gravação, ligação de saída (com permissão do cliente) e passagem pela fila de voz
- [ ] Construtor visual de URA de voz com DTMF e fluxos condicionais (hoje a URA é por texto)
- [ ] Mensagens de espera personalizadas e TTS/reconhecimento de voz

## 5b. Aplicativo Android
- [x] PWA instalável, painel responsivo no celular e app Android (Capacitor) com escolha do servidor; APK gerado pelo GitHub Actions
- [ ] Notificação com o app fechado (push FCM: tabela de dispositivos na API + chave do Firebase fornecida por você, nunca versionada)
- [ ] Toque de ligação em tela cheia com o app em segundo plano; APK assinado para a Play Store

## 6. Inteligência artificial
- [ ] RAG com busca semântica (embeddings) na base de conhecimento
- [ ] Classificação automática de intenção e de prioridade
- [ ] Roteamento de modelo por complexidade e orçamento mensal em valor (hoje há limite de tokens)
- [ ] Aprovação humana para ações sensíveis do agente

## 7. Administração e relatórios
- [x] Permissões granulares por usuário (equipes continuam pendentes)
- [x] Relatórios: TMA, primeira resposta, taxa de resolução, volume por canal, SLA
- [x] Exportação de relatórios em CSV (PDF pendente)

## 8. Segurança (continuar)
- [ ] Mapear e cobrir o ASVS nível 2 com testes (matriz de requisitos)
- [ ] Testes automatizados de isolamento entre empresas em todos os endpoints novos
- [ ] Rotação da chave mestra de criptografia (hoje manual)

- [x] Teste de vazamento de segredos (banco, Redis, logs, anexos, backups, API) e fluxos cifrados. Falta: rotação da chave mestra e cifrar também o ID da chave do bucket
- [x] Segurança de upload (tipo real, bomba de pixels e de zip, GPS/EXIF, extensão). Falta: varredura de vírus (ClamAV) e remover metadados de WebP/áudio/vídeo
- [x] Detecção de abuso com bloqueio de IP e alerta; `SECURITY.md` e Dependabot. Ainda manual no GitHub: ativar secret scanning, alertas do Dependabot e proteção da `main`

### Auditoria externa (relatório de 19/12/2026): correções
- [x] Lote 1: OMNI-04 (texto `enc1:` de cliente), OMNI-09 (troca de senha derruba o tempo real), OMNI-11 (status de campanha com tenant), OMNI-16 (compose base em loopback), OMNI-18 (refresh atômico), OMNI-19 (alertas de abuso só para a empresa da plataforma), OMNI-24/28 (assinatura fora do log, tenant do token), OMNI-27 (parcial: `cap_drop` e `no-new-privileges` em api/web)
- [x] Lote 2: OMNI-03 (anti-SSRF em e-mail/SIP), OMNI-05 (teto de IA padrão), OMNI-06 (backup só com `BACKUP_ADMIN_EMAILS`), OMNI-08 (2FA com senha), OMNI-10 (expiração da chave de API)
- [x] Lote 3: teste de isolamento entre empresas (HTTP e tempo real, sem vazamentos); OMNI-12 (download de anexo Meta recusa rede interna e lê com teto em streaming)
- [x] OMNI-20: teto de 100 itens por webhook e limite de anexos baixados (20/min por cliente, 300/min por canal) antes do download
- [x] Lote 3b (mobile): OMNI-01 (túnel só abre pela tela do próprio app, portas permitidas, `stop`), OMNI-14 (host privado = IPv4 literal), OMNI-15 (APK de release assinado com a chave do dono, via segredos do GitHub)
- [ ] Lote 4 (produto): OMNI-02 (identify com prova), OMNI-13 (e-mail autenticado), OMNI-07 (LGPD completa), OMNI-25, OMNI-17/26, OMNI-21/22/23 e o grupo OMNI-28

## 9. API e ecossistema
- [ ] OAuth2 para integrações
- [ ] Limite de consumo por chave de API
- [ ] Eventos internos padronizados (barramento) e SDK
- [ ] Plugins extensíveis

## 10. Interface
- [ ] Layout personalizável e identidade visual por empresa (logo/cores)
- [ ] Acessibilidade (auditoria WCAG) e ajuste para listas muito grandes (paginação virtual)

## Ordem sugerida
1. Atendimento: prioridade + SLA + alertas + reabrir + histórico + filtros/pesquisa
2. Relatórios e permissões granulares
3. CRM (campos, duplicados, empresas)
4. Automação por eventos
5. IA (RAG, classificação) e telefonia visual
6. Ecossistema (OAuth2, SDK, plugins)

## Riscos e débitos
- Texto de mensagens é cifrado em repouso: pesquisa por conteúdo precisa de índice próprio (ex.: hash de termos) ou busca só em memória por período.
- Sem rotação de chave de criptografia.
- Telefonia depende de Asterisk/Kamailio externos; testada só em laboratório.
