# OmniDesk — Central de atendimento omnichannel

Plataforma de atendimento multiempresa (SaaS) com fila, setores, distribuição automática, webchat,
WhatsApp Cloud API, editor visual de fluxos (chatbot/URA), mídias e painel em tempo real.

![Painel de atendimento](docs/screenshots/painel-atendimento.png)

## Documentação

- [`docs/STATUS.md`](docs/STATUS.md): o que foi validado (em uso real, só em simulação ou ainda não testado) e o que está pendente
- [`docs/IMPLANTACAO.md`](docs/IMPLANTACAO.md): implantação do zero, com checklist de ida ao ar
- [`docs/CANAL-OFICIAL-WHATSAPP.md`](docs/CANAL-OFICIAL-WHATSAPP.md): canal oficial do WhatsApp com número fixo real e ligações
- [`deploy/README.md`](deploy/README.md): detalhes técnicos de produção (HTTPS, backup, PABX, monitoramento)
- [`docs/API.md`](docs/API.md) e [`docs/ROADMAP.md`](docs/ROADMAP.md)

## Fase 1 — Base do atendimento

| Área | Recursos |
|---|---|
| **Multiempresa** | Cada empresa (tenant) tem usuários, setores, canais e conversas isolados. Cadastro de novas empresas opcional. |
| **Usuários e perfis** | Administrador, supervisor e atendente, com permissões diferentes. Limite de atendimentos simultâneos por pessoa. |
| **Setores** | Atendentes podem estar em vários setores. Três formas de distribuição: *menos ocupado*, *rodízio* ou *manual* (atendente puxa da fila). |
| **Menu automático (URA de texto)** | Saudação configurável e menu numerado para o cliente escolher o setor. Opção inválida é tratada. |
| **Fila e distribuição** | Conversas entram na fila do setor e vão para quem está online, disponível e com vaga. Quando alguém fica livre, puxa a próxima. Seguro com várias instâncias da API (trava no banco). |
| **Painel do atendente** | Abas Meus / Fila / Todos / Finalizados, busca, chat em tempo real, notas internas, respostas rápidas com `/atalho`, transferência para setor ou pessoa (com observação), finalizar, dados do contato e histórico de atendimentos anteriores. Avisos sonoros em qualquer tela: conversa nova na fila, mensagem do cliente nos seus atendimentos e conversa atribuída a você (cada um com seu som; liga e desliga no menu lateral). |
| **Histórico do cliente** | Dentro de um atendimento novo, o atendente abre tudo o que o cliente já falou com a empresa, em qualquer canal e com qualquer setor: conversas, notas internas, anexos e gravações. Pesquisa por palavra, número ou nome de arquivo em todas as conversas de uma vez, inclusive na transcrição dos áudios e ligações, e abre direto na mensagem. Vale só para o cliente que está sendo atendido, fica na auditoria e o administrador pode tirar a permissão por usuário. |
| **Avisos no navegador** | Notificação do sistema (mesmo com o painel minimizado ou em outra aba) quando entra conversa na fila do setor, quando uma conversa é atribuída ao atendente e quando o cliente responde. Só pede permissão quando o atendente clica em ativar; escolhas em *Minha conta*; o texto da mensagem pode ficar de fora. Exige HTTPS (ou `localhost`). |
| **Status do atendente** | Disponível / em pausa. Só quem está disponível recebe conversas automaticamente. |
| **Webchat** | Widget para qualquer site, com uma linha de código. Cor e nome configuráveis. Reconecta sozinho e recupera o histórico. |
| **WhatsApp (Cloud API oficial)** | Webhook com verificação da Meta e validação da assinatura HMAC; recebimento de texto, botões e respostas de listas; envio de texto; status de entrega (enviado/entregue/lido/falhou); eventos duplicados ignorados. |
| **Telegram, Instagram, Messenger e e-mail** | Telegram pelo bot oficial (cola o token do @BotFather e o webhook é configurado sozinho, com segredo próprio). Instagram Direct e Messenger pela API oficial da Meta (webhook assinado, nome do perfil, anexos, lido/entregue). E-mail por qualquer caixa com IMAP e SMTP (respostas no mesmo assunto, sem a citação, com anexos e protocolo). Veja *Configurando os outros canais*. |
| **Painel de indicadores** | Fila, em atendimento, finalizados hoje, espera média, tempo da 1ª resposta, duração média, situação por setor e por atendente. |
| **Empresas clientes (plataforma)** | Tela só de quem administra o servidor: cria a empresa com o primeiro administrador (senha provisória mostrada uma vez), mostra o uso de cada cliente (usuários, canais, conversas, mensagens no período, arquivos, IA do mês, última mensagem) e suspende ou reativa. Suspensa, a equipe sai na hora, os canais e o telefone param de atender e nada é apagado. |
| **Auditoria** | Logins, falhas, bloqueios, 2FA, alterações de usuários, setores, canais, transferências e finalizações. |
| **API REST** | Tudo que o painel faz está disponível em `/api/*` (lista abaixo). |
| **API pública v1 documentada** | Para CRM/ERP/BI, com chave por permissão e IPs permitidos, e webhooks assinados. Guia em [docs/API.md](docs/API.md) e especificação OpenAPI em [docs/openapi.json](docs/openapi.json). Documento do cliente sai sempre mascarado. |

## Fase 2 — Automação e mídias

![Editor visual de fluxos](docs/screenshots/fase2-editor-fluxo.png)

| Área | Recursos |
|---|---|
| **Editor visual de fluxos (chatbot/URA)** | Monte o atendimento automático arrastando blocos: *Mensagem*, *Menu* (opções numeradas, limite de tentativas), *Pergunta* (valida e-mail, telefone, número, CPF e CNPJ e pode gravar no contato), *Condição* (horário de atendimento ou variáveis), *Integração (API)* (consulta o seu ERP/CRM e usa a resposta no texto), *Transferir* (para um setor) e *Encerrar*. Variáveis como `{{contact.name}}`, `{{protocol}}` e `{{vars.boleto.valor}}`. |
| **Rascunho e publicação** | O fluxo é editado em rascunho; só entra em produção ao **publicar**, depois de validado (bloco inicial, ligações, setores existentes). Conversas em andamento não quebram com a edição. Cada canal escolhe seu fluxo ou o menu simples de setores. |
| **Horário de atendimento** | Fuso horário, vários intervalos por dia, feriados e mensagem automática fora do expediente. O bloco *Condição* do fluxo usa o mesmo horário. |
| **Mídias** | Imagens, áudios, vídeos e documentos (até 16 MB) entram pelo WhatsApp e saem pelo painel (botão 📎, arrastar ou colar), também no webchat. Pré-visualização no painel e no widget. |
| **Templates do WhatsApp** | Lista os templates **aprovados** da sua conta (WABA), com variáveis e pré-visualização. O painel respeita a **janela de 24 h** da Meta: fora dela só permite template. |
| **Conversa ativa** | Botão *Nova conversa (WhatsApp)*: o atendente inicia o contato com um template, escolhendo o setor. Se o cliente já tiver atendimento aberto, o painel leva até ele. |

Segurança da Fase 2:

- **Integração (API)** dos fluxos protegida contra SSRF: endereços internos/privados são bloqueados (inclusive via DNS), sem redirecionamentos, com tempo e tamanho de resposta limitados e lista opcional de hosts permitidos (`FLOW_HTTP_ALLOWED_HOSTS`).
- **Mídias**: tipos permitidos conferidos pela assinatura real do arquivo (não só pela extensão), arquivos gravados com permissão restrita e entregues apenas por **links assinados que expiram** (HMAC), com `nosniff`, CSP `sandbox` e download forçado para tipos não exibíveis.
- Apenas quem está com a conversa pode enviar arquivos e templates; a regra das 24 h é verificada também na API.

## Fase 3 — Inteligência artificial

![Copiloto no atendimento](docs/screenshots/fase3-inbox-copiloto.png)

Funciona com **Claude (Anthropic)**, **ChatGPT (OpenAI)**, **Gemini (Google)**, **Groq**, **DeepSeek**, **Mistral**,
**OpenRouter**, **modelo local** (Ollama, LM Studio, vLLM...) e **qualquer outra API compatível com a da OpenAI**.
Cada empresa escolhe o provedor, o modelo e a própria chave em **Configurações → Inteligência artificial**.

| Área | Recursos |
|---|---|
| **Assistente IA nos fluxos** | Novo bloco *Assistente IA* no editor: responde o cliente usando só a base de conhecimento, com limite de respostas. Quando não sabe, o cliente pede uma pessoa ou há erro, segue pela saída *Chamar atendente*; quando o cliente se dá por satisfeito, pela saída *Resolvido*. |
| **Base de conhecimento** | Artigos (admin e supervisor) com busca em português (sem acentos, plural/singular) no próprio Postgres. Tela para testar quais artigos uma pergunta encontra. |
| **Copiloto do atendente** | Botão *✨ Sugerir resposta*: a IA lê a conversa e a base e escreve um rascunho; o atendente revisa e envia (a IA nunca envia sozinha por aqui). |
| **Classificação e resumo** | Assunto, sentimento, urgência e etiquetas ao entrar na fila; resumo ao finalizar (automáticos, podem ser desligados) ou sob demanda. Conversas urgentes ou com cliente insatisfeito ganham destaque na lista; resumos aparecem em *Atendimentos anteriores*. |
| **Testar o assistente** | Na tela de configuração, pergunte como se fosse um cliente e veja a resposta, a decisão (responder/chamar atendente) e as fontes. |
| **Controle de custo** | Limite mensal de tokens por empresa e consumo do mês. Ao atingir o limite, a IA para e os clientes vão para atendentes. |

Com Claude, o OmniDesk usa o SDK oficial da Anthropic com **saída estruturada** (JSON Schema), cache do prompt e
**fallback automático** do servidor quando um modelo recusa uma resposta (`claude-opus-5-5`, padrão, e `claude-sonnet-5-5`).
Os demais provedores usam o formato `/chat/completions`; se o modelo não aceitar JSON Schema, o OmniDesk pede o JSON
no próprio prompt e valida a resposta do mesmo jeito.

Segurança e LGPD da Fase 3:

- **Chaves dos provedores criptografadas** (AES-256-GCM), nunca devolvidas pela API; trocar de provedor apaga a chave antiga. Só o administrador configura.
- **CPF, CNPJ e números de cartão ocultados** antes de enviar ao provedor (ativado por padrão).
- **Notas internas nunca vão para o robô** (só para o copiloto do atendente).
- **Proteção contra injeção de prompt**: o texto do cliente fica delimitado e não consegue fechar as marcações do prompt; fontes citadas que não existem na base são descartadas; a resposta é validada contra um esquema.
- Chamadas aos provedores passam pela mesma **proteção contra SSRF** dos fluxos; um modelo local na rede interna só é alcançável se o host estiver em `AI_ALLOWED_PRIVATE_HOSTS`.
- Atendente só usa o copiloto nas conversas que pode ver; isolamento completo entre empresas (configuração, base e consumo).

## PABX virtual (telefone)

Primeira parte da Fase 5. Uma linha de telefone (tronco SIP da operadora) entra no OmniDesk como mais um canal:

| Área | Recursos |
|---|---|
| **URA** | Áudios próprios (saudação, menu, espera, fora do horário, sem atendimento), teclas por setor com prioridade, horário de atendimento. |
| **Filas (ACD)** | Fila por setor com prioridade, habilidade do atendente (1 a 10), quem está livre há mais tempo, tempo de toque, pós-atendimento, espera máxima com transbordo para outro setor. Quem não atende ou recusa é pausado e a chamada vai ao próximo. |
| **Telefone no navegador** | O atendente atende no painel (WebRTC), com espera, transferência para setor ou pessoa e pausas com motivo. |
| **Supervisão ao vivo** | Filas, atendentes, chamadas em curso, nível de serviço, espera e conversa médias do dia; pausar ou tirar atendente, encerrar chamada. |
| **Gravação** | Chamadas atendidas gravadas e guardadas cifradas no atendimento (cada ligação vira uma conversa com a linha do tempo da chamada e notas), já compactadas (Opus, cerca de 9 vezes menores). O cliente sempre ouve o aviso de gravação antes (áudio padrão ou o seu). Opcional: armazenamento compatível com S3 e prazo de guarda (LGPD). |
| **Clicar para ligar** | Ligação de saída a partir do atendimento, gravada, com regras contra fraude (tipos de número, limites por hora, por dia e simultâneas, horário). O número pode ser digitado sem DDD (vale o DDD local da linha) e com `+` ou `00` para outro país; o código da operadora de longa distância entra sozinho nas ligações para outro DDD. |
| **Número de saída por ramal** | O administrador escolhe com qual número cada ramal liga (o mesmo pode servir a vários), no navegador, no telefone de mesa ou no ATA. |
| **Telefone de mesa ou ATA** | Recebe da fila e disca ramais e números de fora pelo teclado, com as mesmas regras do botão Ligar. A central descobre o endereço do aparelho sozinha, avisa se ele mudar e permite travar o ramal naquele endereço. |
| **Relatórios** | Por dia, hora, setor e atendente, com nível de serviço e abandono; planilha CSV. |
| **Diagnóstico da linha** | Na tela de Telefonia: se cada linha está registrada ou respondendo na operadora, o que conferir e por que a última ligação não passou. |
| **Segurança da linha** | Só IPs da operadora falam com o PABX, bloqueio automático (fail2ban), SIP sobre TLS e áudio criptografado (SRTP), limite de linhas. |

Asterisk faz só o áudio; filas e regras ficam na API e no Redis, com várias instâncias da API e vários Asterisk
(e Kamailio na frente para crescer, com configuração pronta em `deploy/kamailio`). Instalação, firewall, NAT e capacidade medida em
**[deploy/README.md](deploy/README.md#9-pabx-virtual-telefone)**.

## Clientes, etiquetas e campanhas

| Área | Recursos |
|---|---|
| **Cadastro de clientes** | Só o essencial: nome, documento (CPF/CNPJ, validado e único) e telefone. Busca por qualquer um dos três, importação de planilha CSV (cria ou atualiza pelo documento) e histórico de atendimentos de todos os canais. |
| **Reconhecimento de quem volta** | Pelo telefone (WhatsApp e ligações, inclusive números antigos sem o nono dígito); pelo **documento informado no chatbot** (bloco "Identificar cliente" do editor de fluxos) e **na URA** (o cliente digita o CPF/CNPJ e tecla #). O atendente recebe uma nota com o cliente identificado. |
| **Etiquetas** | De cliente (permanentes, ficam no cadastro e aparecem em todos os atendimentos) e de atendimento (valem só para aquela conversa). Filtro na lista de atendimentos e de clientes. |
| **Campanhas (rotinas)** | Disparo de template aprovado do WhatsApp para clientes da base (por etiquetas) ou para uma lista CSV, cujas colunas viram variáveis (`{{nome}}`, `{{vencimento}}`...). Agora, agendado ou repetindo todo dia, semana ou mês; limite de envios por minuto; pausar, retomar e cancelar; entregue, lido, falhas e quem respondeu. A resposta do cliente abre o atendimento já com a mensagem da campanha e uma etiqueta; quem responde "SAIR" deixa de receber. |

O documento fica cifrado no banco; a busca usa um índice cego (HMAC) e o atendente vê o documento mascarado
(`•••.•••.247-25`). Campanhas e importações são só de administradores e supervisores, e ficam na auditoria.

## Pesquisa de satisfação e IA por canal

| Área | Recursos |
|---|---|
| **Pesquisa de satisfação (CSAT)** | Ao finalizar um atendimento humano no WhatsApp ou no webchat, o cliente recebe uma pergunta e responde com uma nota de 1 a 5 ("4", "nota 4", "4/5", "5 - ótimo" ou estrelas ⭐). Nota até 3 pede um comentário. Prazo para responder configurável (padrão 24 h); depois dele, ou se o cliente escrever outra coisa, a mensagem abre um atendimento novo. A nota aparece no atendimento, no histórico e no **Painel** (média, % de satisfeitos, distribuição, por atendente e por canal). Comentários cifrados no banco. |
| **URA e assistente de IA por canal** | Cada canal escolhe o seu atendimento automático: menu de setores, um fluxo do editor (chatbot/URA) ou **"Assistente de IA atende primeiro"** (sem precisar montar fluxo: a IA responde pela base de conhecimento e passa para um humano quando precisa, no setor padrão ou pelo menu de setores). Na seção **Assistente de IA neste canal**: igual ao da empresa, desligado no canal ou personalizado (nome, orientações próprias somadas às da empresa, modelo, limite de respostas, copiloto, classificação e resumo), com botão para testar. O canal de voz tem URA por teclas e a mesma seção (resumo e classificação das ligações). |

## Módulo de IA: transcrição, resumo, avaliação e escrita

| Área | Recursos |
|---|---|
| **Transcrição de áudio e ligações** | Mensagens de voz dos clientes (e áudios enviados) e gravações de ligações (clientes e entre ramais) viram texto, mostrado embaixo do áudio. Serviço próprio, separado do modelo de texto: **OpenAI (Whisper)**, **Groq**, **servidor local** (whisper.cpp, faster-whisper, Speaches — o áudio não sai da rede) ou outra API compatível com `/audio/transcriptions`. Automático ou pelo botão **Transcrever**; limite de minutos por mês; arquivos WAV longos divididos em partes. Texto cifrado no banco; o visitante do webchat nunca recebe a transcrição. |
| **Resumo dos atendimentos** | Ao finalizar (e depois de transcrever uma ligação gravada) a IA resume o atendimento; as transcrições entram no resumo, no copiloto e na classificação. |
| **Avaliação do atendente** | A IA avalia o atendente humano (não o cliente nem o robô) em **cordialidade, clareza e escrita, empatia, resolução, agilidade e procedimentos** (1 a 5), com nota de 0 a 100, comentários, pontos fortes, o que melhorar e **alertas** (grosseria, promessa indevida, dado sensível). Mede também os tempos de resposta. Usa as **regras da empresa** cadastradas. Automática ao finalizar ou pelo botão do supervisor. Tela **Qualidade**: médias por atendente e por critério, notas baixas e cada avaliação; o atendente vê só as próprias, se a empresa liberar. |
| **Melhorar escrita** | No campo de resposta, **✨ Melhorar**: corrigir, mais cordial, mais formal, mais curto ou mais claro — sem mudar o sentido nem inventar informação, com **Desfazer**. Segue o copiloto do canal. |

## Privacidade (LGPD)

| Área | Recursos |
|---|---|
| **Relatório do titular** | No cadastro do cliente (ou no atendimento, para quem não tem cadastro), **Baixar dados** gera um arquivo com cadastro, contatos dos canais, atendimentos (mensagens, anexos e transcrições, sem as notas internas da equipe), ligações e envios de campanha. |
| **Anonimização** | **Anonimizar** (com confirmação digitada) apaga mensagens, anexos, gravações, transcrições e análises da IA da pessoa, troca nome e identificadores dos contatos, tira o número de ligações e campanhas e exclui o cadastro de cliente. Ficam só os números para os relatórios. Se o mesmo número voltar a escrever, é tratado como pessoa nova. |
| **Prazos de guarda** | Em *Configurações → Privacidade (LGPD)*: dias para guardar conversas finalizadas, gravações (clientes e entre ramais) e anexos; opção de anonimizar contatos sem cadastro cujas conversas já foram apagadas. Aplicado de hora em hora (ou na hora, pelo botão), com prévia do que será apagado. |
| **Rastro** | Relatórios, anonimizações e prazos aplicados ficam na auditoria, sem nomes, documentos ou telefones. |

## API pública e webhooks

Em *Configurações → Integrações (API)* (só administrador):

| Área | Recursos |
|---|---|
| **Chaves de API** | Uma chave por sistema (`odk_...`, mostrada uma única vez, guardada só como hash). Permissões por chave: `conversations:read`, `conversations:write`, `customers:read`, `customers:write`. Opcionalmente, só aceita chamadas de alguns IPs ou faixas. Pode ser revogada na hora; o último uso aparece na lista. |
| **Endpoints** | `/api/v1`: atendimentos (listar com filtros, ver, mensagens sem as notas internas, responder, transferir, finalizar), clientes (listar, ver, cadastrar, alterar), setores e atendentes. Chave em `Authorization: Bearer odk_...` ou `X-Api-Key`. A API segue a mesma regra de rede do painel (`PANEL_ALLOWED_NETWORKS`). |
| **Webhooks** | POST JSON a cada evento escolhido: `conversation.created`, `.queued`, `.assigned`, `.closed`, `.rated`, `message.received`, `message.sent`. Assinatura `X-OmniDesk-Signature: t=<unix>,v1=<HMAC-SHA256 hex de "t.corpo">`, mais `X-OmniDesk-Event` e `X-OmniDesk-Delivery` (para ignorar repetidas). Endereço https (http só para hosts em `FLOW_HTTP_ALLOWED_HOSTS`). |
| **Entregas** | Fila no banco, conteúdo cifrado. Sem resposta 2xx em 10 s, tenta de novo após 10 s, 1 min, 5 min, 30 min e 2 h. Após 50 falhas seguidas o webhook é desligado. Botões para testar, ver as entregas com o conteúdo, reenviar e trocar o segredo. |
| **Documentação** | OpenAPI 3.1 em `/api/v1/openapi.json` (importe no Postman, Insomnia ou Swagger Editor). |

## Segurança

- Senhas com **Argon2id**; política de senha forte; tempo de resposta igual para e-mail existente ou não.
- **2FA (TOTP)** com QR Code; segredo criptografado no banco.
- **Proteção contra força bruta sem permitir que estranhos tranquem contas:** 5 senhas erradas bloqueiam só o par conta + IP por 15 min; ataques distribuídos (muitas falhas na conta ou na empresa) passam a exigir um aparelho já conectado, e quem já está logado naquele navegador continua entrando. Contadores no Redis. Mais **limite de requisições** por IP (mais restrito no login).
- **2FA resistente a força bruta e reuso:** no máximo 5 códigos por login e 15 por conta a cada 15 min; cada etapa de verificação e cada código valem uma única vez.
- **Sessão roubada não chuta senha nem código:** trocar a senha e ligar ou desligar o 2FA aceitam 5 erros por conta a cada 15 min (registrados na auditoria); o código do 2FA usado uma vez não serve de novo.
- **2FA perdido:** o administrador desliga o 2FA de outra pessoa (*Usuários > Editar > Desligar 2FA*); as sessões dela caem na hora e o fato fica na auditoria.
- **Contas que administram o servidor protegidas** (as de `PLATFORM_ADMIN_EMAILS` e `BACKUP_ADMIN_EMAILS`): outros administradores da mesma empresa não trocam a senha, não rebaixam, não desativam nem desligam o 2FA delas, e ninguém de fora da lista cria conta com um e-mail reservado. Criar, suspender e reativar empresas clientes exige 2FA ligado.
- **Webchat:** limite de mensagens por visitante (não só por IP).
- **IA protegida contra falas forjadas:** cada mensagem vai ao modelo marcada com quem a enviou, e o cliente não consegue se passar por atendente dentro do texto.
- **Painel só pela rede da empresa ou VPN** (`PANEL_ALLOWED_NETWORKS`): da internet, só o webchat, o webhook oficial do WhatsApp e links de mídia assinados respondem. Conferido no Caddy e na API.
- **Acesso remoto só com liberação e 2FA** (`PANEL_REMOTE_NETWORKS`): pela VPN de acesso remoto (Tailscale ou WireGuard), o painel só abre para contas que o administrador liberou e que têm 2FA ativo; o 2FA não pode ser desligado de fora da empresa, e chaves de API não valem por ali. Passo a passo em [deploy/README.md](deploy/README.md), seção 4.
- **IPv6 e HTTP/3** em produção; limites de tentativa contam a faixa /64 inteira, e a proteção SSRF reconhece IPv4 escondido em formatos IPv6.
- **Logout encerra o token de acesso na hora** (não só a renovação) e derruba o tempo real daquela sessão.
- **Painel com Content-Security-Policy (nonce por requisição) e HSTS**; a API recusa subir com segredos de exemplo, com os dois segredos JWT iguais ou com `DB_SYNC=true` em produção.
- **Access token** de 15 minutos, guardado só na memória do navegador. **Refresh token** em cookie `HttpOnly` + `SameSite=Strict`, guardado no banco só como hash e **trocado a cada uso** (de forma atômica: dois pedidos simultâneos com o mesmo token não abrem duas sessões). Se um token antigo for reutilizado (sinal de roubo), a sessão inteira é revogada.
- Desativar um usuário, mudar o perfil ou trocar a senha **derruba o acesso** (na hora no servidor que recebeu a mudança, em até 10 segundos nos demais), inclusive a conexão em tempo real.
- **Isolamento por empresa e por setor** em todas as consultas. Atendente só vê conversas dele ou da fila dos seus setores. Eventos em tempo real só vão para quem pode ver.
- **Segredos nunca em claro:** tokens dos canais, senha SIP e de e-mail, chaves de IA e de transcrição, segredo do destino de backup, segredos de webhook e do 2FA, e agora também os **fluxos** (cabeçalhos de blocos HTTP, como `Authorization`) ficam cifrados no banco; senhas só como hash Argon2id. Um teste de vazamento (`tests/vazamento.test.mjs`) planta chaves-isca em tudo isso e procura em banco inteiro, Redis, logs, anexos, backups e respostas da API. Exceções declaradas: o `verifyToken` da Meta e o ID da chave de acesso do bucket são mostrados ao administrador (não dão acesso a dados), e cada segredo gerado aparece uma única vez na criação.
- **Erros que não entregam nada:** um filtro global troca qualquer falha por mensagem fixa (sem pilha de execução, caminho do servidor, SQL, nome de biblioteca nem eco do que foi enviado); o detalhe vai só para o log. Um teste (`tests/erros-seguros.test.mjs`) provoca centenas de erros (JSON quebrado, UUID/URL inválidos, injeção, corpo gigante, duplicidade, integrações) e varre corpo e cabeçalhos das respostas.
- **Modo incidente:** numa falha em massa (ex.: rompimento de fibra) o supervisor abre o incidente (ou a fila grande abre sozinha); quem escreve recebe o aviso com a previsão de normalização, sem entrar na fila, e escolhe ser avisado na normalização (1) ou falar com um atendente mesmo assim (2). Ao encerrar, só quem pediu é avisado. Configurável em Canais.
- **Flood de atendimentos:** cliente que dispara mensagens sem parar é contido e silenciado; canal que recebe atendimentos novos demais entra em contenção automática (só clientes cadastrados ou com atendimento em andamento passam, os outros recebem um aviso), com alerta em tempo real ao supervisor. Tudo configurável em Canais.
- **Upload seguro:** o tipo é conferido pelo conteúdo (não só pelo que o cliente diz); SVG, HTML e executáveis nunca entram; imagem acima de 16 000 px por lado ou 100 megapixels é recusada (bomba de pixels); zip e Office são lidos sem descompactar e recusados se declararem mais de 300 MB abertos, taxa de compressão absurda ou caminho `../` (zip slip); fotos JPEG e PNG perdem GPS, modelo do aparelho e comentários (só a orientação fica); a extensão do nome sempre bate com o tipo real; o arquivo é guardado cifrado e entregue por link assinado, com `nosniff` e CSP `sandbox`. Código em `apps/api/src/media/upload-safety.ts`.
- **Detecção de abuso:** varreduras, tentativas com credenciais que não existem e outros acessos que nenhum usuário legítimo faz bloqueiam o IP por um tempo e avisam o administrador, com registro na auditoria. Isso **detecta e reage**; não substitui as defesas reais acima.
- Segredos dos canais (tokens da Meta) **criptografados com AES-256-GCM** e nunca devolvidos pela API.
- **Conteúdo criptografado em repouso**: texto das mensagens, prévias, nomes e arquivos de anexo, análises da IA
  e estado do robô ficam cifrados (AES-256-GCM) no banco e no disco. Redis com senha; backups cifrados com `age`.
  Detalhes e limites em [deploy/README.md](deploy/README.md#6-criptografia).
- Validação estrita de todas as entradas (campos extras são recusados), limites de tamanho, cabeçalhos de segurança (Helmet/CSP), CORS restrito no painel.
- Tokens de visitante do webchat usam um segredo separado e não acessam o painel (e vice-versa).

> **Importante:** isso segue boas práticas, mas **não substitui** um teste de invasão (pentest) e uma revisão de segurança
> profissional antes de colocar dados reais de clientes em produção.

## Arquitetura

```
apps/
  api/   NestJS 12 + TypeORM + PostgreSQL + Redis + Socket.IO   (porta 3001)
  web/   Next.js 16 + React 19 + Tailwind 4                      (porta 3000)
tests/   testes de ponta a ponta (fluxo, segurança e fase 2) e um servidor falso da Meta
```

- O painel chama `/api/*` no próprio domínio e o Next.js repassa para a API (por isso o cookie pode ser `SameSite=Strict`).
- Tempo real via Socket.IO com **adapter Redis**: várias instâncias da API (motores) trabalham juntas. A quantidade é automática, conforme o movimento e o tamanho do servidor (`src/engines`), com aviso quando é hora de aumentar a máquina.
- Canais são plugáveis: `ConversationsService.handleInbound()` recebe mensagens de qualquer canal e
  `ChannelDispatcher` entrega as respostas. Para um canal novo (Instagram, Telegram, e-mail...), basta um
  controlador de entrada e um `case` no dispatcher.

## Como rodar

### Opção 1 — Docker (recomendado para servidor)

```bash
cp .env.example .env          # preencha os segredos (comandos de geração estão no arquivo)
docker compose up -d --build
docker compose logs api | grep -A3 "PRIMEIRO ACESSO"   # código de instalação
```

Painel em http://localhost:3000. **Não existe usuário nem senha padrão:** no primeiro acesso o painel abre a tela `/setup`, onde você cria a empresa e o administrador
com o código de instalação (do log da API ou do `SETUP_CODE` do `.env`). Em produção a API aplica as migrações do banco sozinha ao iniciar (`DB_SYNC=false`).
As mídias ficam no volume `media`; faça backup dele junto com o banco.

### Opção 2 — Desenvolvimento local

Requisitos: Node.js 22+, PostgreSQL 14+ e Redis 6+.

```bash
# API
cd apps/api
cp .env.example .env          # gere os segredos indicados
npm install
npm run dev                   # cria as tabelas (DB_SYNC=true) e sobe em :3001
# opcional, só em desenvolvimento: empresa de teste (o seed se recusa a rodar sem as duas variáveis)
ALLOW_DEMO_SEED=true SEED_PASSWORD='<senha forte sua>' npm run seed

# Painel
cd apps/web
cp .env.example .env.local
npm install
npm run dev                   # http://localhost:3000
```

**Usuários do seed de desenvolvimento** (senha: a que você definiu em `SEED_PASSWORD`; não existe senha padrão):
`admin@teste.invalid`, `supervisor@teste.invalid`, `ana@teste.invalid`, `bruno@teste.invalid`. Nunca use o seed em produção.

O comando `npm run seed` mostra o link da página de teste do webchat (`/demo.html?channel=...`).
Abra-a em outra janela para conversar como cliente.

### Chat na rede local (demonstração)

1. Em **Canais**, copie o `data-channel` do webchat para `CHAT_PAGE_CHANNEL` no `.env` e rode `docker compose up -d`.
2. Num celular ou computador da mesma rede, abra `http://IP-DO-COMPUTADOR:3001/chat` (chat em tela cheia) ou
   `http://IP-DO-COMPUTADOR:3001/demo.html?channel=CHAVE` (site de exemplo com o widget).
3. Se não abrir, libere a porta TCP 3001 no firewall do computador.

Na rede local o chat é HTTP, sem criptografia: use só para demonstração.

**Painel, telefone e interfone em outro computador:** o navegador só libera o microfone com HTTPS. No `.env`, preencha
`LAN_IP` (IP deste computador) e `COMPOSE_PROFILES=voz,lan`, rode `docker compose up -d --build` e abra `https://LAN_IP`.
O certificado é próprio, então o navegador avisa na primeira vez. Cada usuário tem um ramal (1001, 1002...) e liga para
os colegas pelo telefone flutuante (canto da tela). Ligações entre ramais também passam pela central: ficam gravadas
(cifradas) e aparecem em **Telefone → Ligações entre ramais**. O interfone é uma linha criada em **Telefonia (PABX)**.

**Telefone do painel:** fica flutuando no canto da tela; arraste pela alça e minimize no `–` (vira uma pílula com o
tempo da ligação e abre sozinho quando chega chamada). Na aba **Áudio** escolha microfone e fone, volume e os
tratamentos de voz (eco, ruído, ganho), com medidor e teste de som. Durante a ligação: mudo, teclado (tons para menus
automáticos), espera, transferir e o indicador de qualidade (perda, variação e atraso da rede). O menu lateral recolhe
na seta `‹` e o tema (claro, escuro ou do sistema, com ou sem a animação de cores) fica no rodapé do menu.

### Testes

Com a API rodando e o seed aplicado num banco limpo (`ALLOW_DEMO_SEED=true SEED_PASSWORD=...`; os testes leem a mesma `SEED_PASSWORD`):

```bash
cd tests && npm install && npm test     # Fase 1: fluxo de atendimento + segurança (57 verificações)
node fase2.test.mjs                     # Fase 2 (51 verificações)
node fase3.test.mjs                     # Fase 3 (54 verificações)
node cripto.test.mjs                    # criptografia em repouso (depois da Fase 2/3; precisa de DATABASE_URL e MEDIA_DIR)
node backup.test.mjs                    # backup completo e restauração (depois do cripto; precisa do age, LOG_DIR e BACKUP_DIR)
node notificacoes.test.mjs              # regras dos avisos do navegador aplicadas aos eventos reais da API
node whatsapp-conexao.test.mjs          # conexão rápida do WhatsApp contra a Meta simulada (META_* de teste, ver tests/ci.sh)
node clientes-campanhas.test.mjs        # clientes, etiquetas e campanhas (API com CAMPAIGN_TICK_MS=500; precisa de DATABASE_URL)
node csat-ia-canal.test.mjs             # pesquisa de satisfação e IA por canal (API como na fase 3; precisa de DATABASE_URL)
node ia-modulo.test.mjs                 # transcrição, avaliação do atendente e melhoria de escrita (API como na fase 3)
node lgpd.test.mjs                      # LGPD: relatório do titular, anonimização e prazos de guarda
node api-webhooks.test.mjs              # API pública, chaves, permissões e webhooks (assinatura, novas tentativas)
node canais.test.mjs                    # Telegram, Messenger, Instagram e e-mail (IMAP/SMTP de teste)
node gravacao.test.mjs                  # compactação das gravações: tamanho, duração, som e volta ao original na dúvida
node voz.test.mjs                       # PABX (precisa do Asterisk falso: node mock-ari.mjs; veja tests/ci.sh)
node voz-carga.mjs                      # carga do PABX (CARGA_ATENDENTES, CARGA_CHAMADAS, CARGA_POR_SEGUNDO)
node voz-numero.test.mjs                # número de saída por ramal, telefone de mesa ligando para fora, endereço e trava (API com VOIP_DEVICE_NETS)
node motores.test.mjs                   # escala automática: regra de decisão e processos de verdade, sem perder pedido (com a API desligada)
node escala.test.mjs                    # vários atendentes no mesmo IP, limites por pessoa e listas atualizadas pelo tempo real
sh carga.sh                             # teste de carga completo num ambiente separado (Docker), com backup rodando e gráficos
bash continuo.test.sh                   # cópia contínua do banco em Docker: engano, quedas, disco cheio e perda total do servidor
sh producao.test.sh                     # Compose e Caddy de produção: sobem sem os itens opcionais e com vários motores
node voz-kamailio.test.mjs              # PABX com Kamailio na frente (API com VOIP_SIP_PROXY e VOIP_KAMAILIO_SECRET)
node voz-linha.test.mjs                 # diagnóstico das linhas: registro, resposta da operadora e última falha
node endurecimento.test.mjs             # tentativas com sessão aberta, renovação simultânea, reset do 2FA, conta do admin da plataforma
node plataforma.test.mjs                # empresas clientes: criar, consumo, suspender (painel, canais, API) e reativar
node acesso-remoto.test.mjs             # zona remota (VPN; PANEL_* de teste em tests/ci.sh): só contas liberadas e com 2FA, nada de desligar o 2FA de fora
```

`tests/ci.sh` roda tudo isso em sequência com banco limpo, como no GitHub Actions.

Para os testes da Fase 2, suba a API com `WHATSAPP_GRAPH_URL=http://localhost:4010 FLOW_HTTP_ALLOWED_HOSTS=localhost`:
o teste liga um servidor falso da Meta na porta 4010 (envio, mídias e templates) e um "ERP" de exemplo.

Para os testes da Fase 3, suba a API também com `ANTHROPIC_BASE_URL=http://localhost:4010 AI_ALLOWED_PRIVATE_HOSTS=localhost`
e **sem** `ANTHROPIC_API_KEY`: o mesmo servidor falso imita a API do Claude e uma API compatível com a OpenAI.

Cobrem menu automático, distribuição, isolamento entre setores e empresas, notas internas, transferência,
finalização, 2FA, rotação e roubo de sessão, bloqueio de conta, revogação de acesso, assinatura do webhook,
fluxos (validação, publicação, menu, perguntas, integração, horário), proteção contra SSRF, mídias (tipos,
links assinados e expirados), templates, janela de 24 h e conversa ativa. Os testes respeitam o limite de
requisições da API (esperam quando recebem 429).

## Configurando o WhatsApp

**Conexão rápida:** com o app da Meta de quem hospeda configurado no servidor, o administrador clica em
**Canais → Conectar WhatsApp**, entra com o Facebook, escolhe a conta e o número, e o canal fica pronto, sem copiar
tokens nem configurar webhook. O que configurar na Meta e no servidor está em
[docs/whatsapp-conexao-rapida.md](docs/whatsapp-conexao-rapida.md). Testada só contra uma Meta simulada.

**Conexão manual** (cada empresa com o próprio app da Meta):

1. Crie um app em developers.facebook.com, adicione o produto **WhatsApp** e gere um **token permanente** (usuário do sistema).
2. No painel: **Canais → + WhatsApp**. Informe o *Phone number ID*, o *access token* e o *app secret*.
3. Copie a **URL do webhook** e o **token de verificação** exibidos e cole na configuração de webhook do app da Meta
   (assine o campo `messages`). A URL precisa ser pública e com HTTPS.

4. Para usar **templates** e **conversa ativa**, informe também o **WABA ID** (ID da conta do WhatsApp Business) no canal.
   Os templates são criados e aprovados no Gerenciador do WhatsApp da Meta; o OmniDesk lista os aprovados.
5. Opcional: escolha um **fluxo publicado** no canal (senão é usado o menu simples de setores).

### Testar no próprio computador, sem domínio (Tailscale Funnel)

O Funnel dá um endereço HTTPS público ao webhook. Publique **só o caminho do webhook**: `tailscale funnel 3001`
colocaria a API inteira na internet.

1. Instale o [Tailscale](https://tailscale.com/download), entre na sua conta e rode (na primeira vez ele mostra um link
   para você autorizar o Funnel):

   ```
   tailscale funnel --bg --set-path=/api/webhooks/whatsapp http://127.0.0.1:3001/api/webhooks/whatsapp
   tailscale funnel status
   ```

2. Cadastre o canal em **Canais → + WhatsApp** (passo 2 acima).
3. Na Meta, em **WhatsApp → Configuração → Webhook**, preencha:
   - *URL de callback*: `https://SEU-COMPUTADOR.SUA-REDE.ts.net/api/webhooks/whatsapp/CHAVE`. A CHAVE é o final da URL
     mostrada no canal; troque só o começo (`http://localhost:3001`) pelo endereço do Funnel.
   - *Token de verificação*: o mostrado no canal.
   - Clique em **Verificar e salvar** e assine o campo **`messages`**.
4. Cadastre o seu celular como destinatário de teste na Meta e envie o template `hello_world`:

   ```
   docker compose exec api node dist/whatsapp-test.js 5511999998888
   ```

5. Responda pelo celular: a conversa aparece em **Atendimentos**, e a janela de 24 h para texto livre se abre.

Se a Meta pedir uma *URL da Política de Privacidade* para publicar o app, use a da sua empresa. Sem uma, preencha
`PRIVACY_NAME` e `PRIVACY_CONTACT` no `.env`, recrie a API e publique também a página (`https://.../privacidade`):

```
docker compose up -d api
tailscale funnel --bg --set-path=/privacidade http://127.0.0.1:3001/api/public/privacidade
```

Para tirar do ar: `tailscale funnel reset`. O token temporário da Meta vence em cerca de 24 h; depois, atualize-o no canal.

Observações: a Meta só permite mensagens livres até 24 h após a última mensagem do cliente; depois disso o painel
oferece apenas templates.

### Ligações pelo WhatsApp (Calling API)

O OmniDesk recebe ligações feitas pelo WhatsApp do cliente para o número da empresa (Calling API da Meta, ligação **recebida**; ela é gratuita
para a empresa segundo a Meta). A voz vai por WebRTC direto entre o navegador do atendente e a Meta; a API só faz a sinalização.

1. No **WhatsApp Manager → número → Calling**, ative as chamadas no número (precisa estar na Cloud API). Confira na Meta se o seu número e país são elegíveis.
2. No app da Meta, assine o campo **`calls`** do webhook do WhatsApp (o mesmo URL e a mesma assinatura das mensagens).
3. Em **Admin → Canais**, no canal do WhatsApp, use **Ligar** em "Ligações pelo WhatsApp". Isso também ativa as chamadas no número pela API.
4. Quando o cliente liga, o atendimento entra na fila do setor (o padrão do canal ou `callingDepartmentId`) e toca para quem pode atender;
   quem clicar em **Atender** primeiro fica com a ligação e com o atendimento. Ninguém atendendo em ~28 s, a ligação é recusada e fica registrada como perdida.
5. Para funcionar fora da rede local, o navegador precisa de um servidor TURN (`VOIP_ICE_SERVERS`, o mesmo do telefone).

Limites atuais: não grava a ligação, não há ligação de saída (só recebida) e a espera não passa pela fila de voz do PABX. A integração é testada com uma Meta
simulada e com o WebRTC do Chromium (`tests/whatsapp-chamadas.test.mjs`); **valide com o seu número antes de ir para produção**, pois não foi testada contra a Meta real.

## Configurando os outros canais

Em **Canais → + Novo canal**:

| Canal | O que fazer |
|---|---|
| **Telegram** | No Telegram, fale com o **@BotFather**, use `/newbot` e cole o token no OmniDesk. Ele confere o bot e aponta o webhook para `PUBLIC_API_URL` (precisa ser https e acessível pela internet). Só conversas privadas com o bot viram atendimento; se o cliente compartilhar o telefone, o cadastro é reconhecido. |
| **Messenger** | No app da Meta, adicione **Messenger**, gere o token da página (permissão `pages_messaging`) e informe token, *app secret* e, se quiser, o ID da página. Cole a URL do webhook e o token de verificação mostrados no canal (campos `messages`, `messaging_postbacks`, `message_deliveries`, `message_reads`). |
| **Instagram** | Conta profissional ligada a uma página. No mesmo app, adicione **Instagram** e use o token da página com `instagram_manage_messages`. Mesma configuração de webhook (campo `messages`). |
| **E-mail** | Endereço, senha (no Gmail/Outlook, senha de app) e os servidores IMAP e SMTP. **Testar conexão** confere os dois. A caixa é lida a cada minuto (`EMAIL_POLL_MS`); respostas automáticas, *no-reply* e listas são ignoradas. |

Instagram e Messenger: a Meta permite responder até 24 h depois da última mensagem do cliente, e até 7 dias com a marcação de atendimento humano (usada sozinha). Depois disso, o painel avisa e espera o cliente escrever. Anexos enviados pelo atendente vão por um link assinado e temporário (`/api/media`), que precisa ser acessível pela Meta.

### Limitações conhecidas

- As integrações com a Meta e o Telegram foram testadas contra servidores falsos que imitam as APIs oficiais, e o e-mail contra servidores IMAP e SMTP de teste, não contra contas reais.
  Faça um teste com um número de teste da Meta antes de colocar em produção.
- O `docker compose` foi validado (`docker compose config`), mas a subida completa das imagens não pôde ser testada
  neste ambiente.
- Mídias ficam em disco local (`MEDIA_DIR`). Com mais de uma instância da API, use um volume compartilhado
  (ou troque por S3/compatível).
- Templates: só variáveis do corpo (`{{1}}`, `{{2}}`...); cabeçalho com mídia e botões dinâmicos ainda não.
- No webchat, o visitante ainda não envia arquivos (só recebe).
- IA: testada contra servidores falsos que imitam as APIs do Claude e da OpenAI, não contra os provedores reais.
  Faça um teste com sua chave na tela *Testar o assistente* antes de ligar o bloco *Assistente IA* em produção.
- Servidor atrás de proxy: defina `OUTBOUND_PROXY_URL` para as integrações e a IA saírem por ele (a checagem de
  endereços internos continua). Modelos lentos (ex.: modelo local em CPU): aumente a espera com `AI_TIMEOUT_MS`.
- Simulação completa de um provedor de internet (base de conhecimento, ERP simulado e um teste por setor) em
  [`simulacoes/provedor-rs`](simulacoes/provedor-rs/README.md).
- IA: a busca na base é por palavras (busca textual do Postgres), sem embeddings; escreva artigos com as palavras que
  os clientes usam. A resposta do robô é gerada durante o processamento da mensagem (até ~45 s em provedores lentos).

## Aplicativo Android

O app é só **outra tela do mesmo servidor OmniDesk** (mesma API e mesmo tempo real): nada roda no celular além do painel. Na primeira abertura ele pede o endereço do
servidor (`https://atendimento.suaempresa.com.br`; `http://` só em rede privada) e guarda. Se o servidor só existe na rede interna, conecte a VPN antes. Na tela de
login há **Trocar servidor**.

- **Painel no celular:** o menu vira uma gaveta (☰) e a caixa de entrada mostra a lista e a conversa em telas separadas. Isso vale também no navegador do celular.
- **Instalar sem APK (PWA):** no Chrome do celular, menu ⋮ → *Instalar app*.
- **APK:** o workflow `.github/workflows/android.yml` compila (Actions → *Android APK* → *Run workflow* → artefato `omnidesk-debug-apk`). Para compilar na sua máquina
  (precisa de JDK 21 e Android SDK): `cd apps/mobile && npm ci && npm run apk`; o arquivo sai em `android/app/build/outputs/apk/debug/`.
  Dentro do app abre só o servidor escolhido na primeira tela; links para outros sites abrem no navegador do celular.
  Instale no celular permitindo "fontes desconhecidas". Sem chave de assinatura o workflow gera só um APK de **teste (debug)**. Para um APK de release assinado com a SUA chave (não debuggable, atualiza sobre o anterior; o caminho para a Play Store), gere um keystore (`keytool -genkeypair -v -keystore omnidesk.jks -alias omnidesk -keyalg RSA -keysize 2048 -validity 10000`) e salve em Settings → Secrets do GitHub: `ANDROID_KEYSTORE_BASE64` (`base64 -w0 omnidesk.jks`), `ANDROID_KEYSTORE_PASSWORD`, `ANDROID_KEY_ALIAS`, `ANDROID_KEY_PASSWORD`. Guarde o keystore em lugar seguro: sem ele não há como atualizar o app.
- **Servidor por IP na rede (`http://192.168.0.10:3000`):** o painel carrega e o tempo real usa o mesmo IP na porta 3001. Para o tempo real ser aceito, inclua o endereço em `CORS_ORIGINS` no `.env` (ex.: `CORS_ORIGINS=http://localhost:3000,http://192.168.0.10:3000`) e reinicie. Liberar a porta 3000 e 3001 no firewall do computador.
- **Teste local da telefonia sem https:** na tela de conexão, com IP da rede interna, marque **Modo teste local (túnel)**. O app encaminha `127.0.0.1` (que o Android trata como origem segura) para o servidor nas portas do painel, 3001 e 8088, e o microfone funciona. Inclua `http://127.0.0.1:3000` em `CORS_ORIGINS`; o WebSocket dos ramais (8088) precisa estar acessível pela rede (por padrão o Docker o prende ao próprio servidor). É só para teste; em produção use https.
- **Ligações (WhatsApp e ramal):** usam o microfone; o app pede a permissão na primeira ligação. Exigem `https` no servidor.
- **Limite atual:** não há notificação com o app fechado (isso exige push do Firebase, ver `docs/ROADMAP.md`). Com o app aberto, os avisos sonoros e as
  ligações funcionam como no painel.

## Endpoints principais

| Método | Rota | Uso |
|---|---|---|
| POST | `/api/auth/login`, `/api/auth/2fa/verify`, `/api/auth/refresh`, `/api/auth/logout` | Sessão |
| GET/POST | `/api/conversations?view=mine\|queue\|all\|closed`, `/api/conversations/:id/messages` | Conversas e mensagens |
| POST | `/api/conversations/:id/accept` · `/transfer` · `/close` | Ações de atendimento |
| POST | `/api/conversations/:id/attachments` (multipart) · `/template` · `/api/conversations/outbound` | Arquivos, templates e conversa ativa |
| GET/POST/PATCH/DELETE | `/api/flows`, `/api/flows/:id/publish` | Fluxos (chatbot/URA) |
| GET/PUT | `/api/settings/business-hours` | Horário de atendimento |
| GET | `/api/channels/:id/templates` · `/api/media/:id?exp&sig` | Templates aprovados · mídia (link assinado) |
| GET/POST/PATCH | `/api/users`, `/api/departments`, `/api/channels`, `/api/quick-replies` | Administração |
| GET/POST/PATCH/DELETE · POST | `/api/customers` · `/api/customers/import` | Clientes e importação CSV |
| GET/POST/PATCH/DELETE · PUT | `/api/tags` · `/api/conversations/:id/tags` · `/api/conversations/:id/customer` | Etiquetas e cliente do atendimento |
| GET/POST/PATCH/DELETE · POST | `/api/campaigns` · `/api/campaigns/preview` · `/api/campaigns/:id/start\|pause\|resume\|cancel` | Campanhas de template |
| GET/PUT · GET | `/api/settings/csat` · `/api/dashboard/csat?days=30` | Pesquisa de satisfação: configuração e resultados |
| GET | `/api/ai/status?channelId=` | IA e copiloto ligados no canal |
| GET | `/api/dashboard`, `/api/audit-logs` | Gestão |
| GET/PUT · POST | `/api/settings/ai`, `/api/ai/providers`, `/api/ai/status` · `/api/ai/test` | Configuração e teste da IA |
| GET/POST/PATCH/DELETE · POST | `/api/knowledge` · `/api/knowledge/search` | Base de conhecimento |
| POST | `/api/conversations/:id/ai/suggest` · `/api/conversations/:id/ai/analyze` | Copiloto: sugestão, classificação e resumo |
| GET/PUT · GET | `/api/settings/transcription` · `/api/ai/transcription/providers` | Transcrição de áudio: configuração e serviços |
| POST | `/api/conversations/:id/media/:mediaId/transcribe` | Transcrever um áudio (fila; o resultado chega pelo evento `message_update`) |
| GET · POST | `/api/conversations/:id/review` · `/api/conversations/:id/ai/review` | Avaliação do atendente: ver e avaliar de novo |
| POST | `/api/ai/rewrite` | Melhorar escrita (`mode`: corrigir, cordial, formal, curto, claro) |
| GET | `/api/quality/summary?days=30` · `/api/quality/reviews?agentId=&low=true` | Qualidade: médias e avaliações |
| GET · POST | `/api/privacy/export?customerId=\|contactId=` · `/api/privacy/anonymize` | LGPD: relatório do titular e anonimização (`confirm: "ANONIMIZAR"`) |
| GET/PUT · POST | `/api/settings/privacy` · `/api/privacy/retention/run` | LGPD: prazos de guarda e aplicar agora |
| GET/POST/DELETE | `/api/integrations/api-keys` · `/api/integrations/webhooks` (+ `/:id/test`, `/:id/deliveries`, `/:id/secret`) | Chaves de API e webhooks (admin) |
| GET | `/api/v1/openapi.json` | Especificação da API pública |
| GET/POST | `/api/v1/conversations` · `/api/v1/customers` · `/api/v1/departments` · `/api/v1/agents` | API pública (chave `odk_...`) |
| GET/POST | `/api/public/webchat/...` | Widget (público) |
| GET/POST | `/api/webhooks/whatsapp/:chave` | Webhook da Meta |
| GET/POST | `/api/webhooks/messenger/:chave` · `/api/webhooks/instagram/:chave` | Webhooks do Messenger e do Instagram |
| POST | `/api/webhooks/telegram/:chave` | Webhook do bot do Telegram (segredo no cabeçalho) |
| POST | `/api/channels/:id/test` | Testar conexão do e-mail / reconectar o bot do Telegram |

## Atualizar

`sh deploy/update.sh` baixa a versão nova do GitHub, faz backup, recompila os containers e volta sozinho para a
versão anterior se a API não subir. Detalhes em [deploy/README.md](deploy/README.md#8-atualizar).

## Produção

Para colocar no ar em um servidor próprio, com HTTPS automático (IPv4, IPv6 e HTTP/3), painel restrito à rede da empresa ou VPN, backup e monitoramento, siga **[deploy/README.md](deploy/README.md)**.

**Prioridade e SLA:** cada setor pode ter meta de primeira resposta, de resolução e limite de atendimento parado; o painel avisa atendente e supervisor (uma vez por situação), mostra "SLA estourado", ordena a fila por prioridade (normal/alta/urgente), permite reabrir protocolos finalizados, tem histórico de movimentações por atendimento e filtros (situação, prioridade, canal, setor, período) e pesquisa por protocolo.

**Backup do que não dá para reconstruir:** o banco (com as chaves de API e tokens dos canais, cifrados), o `.env` com a
chave de criptografia (só em backup cifrado) e, se quiser, anexos e logs. A aplicação não entra: volta do GitHub. Todo dia
e quando pedido no painel (*Administração → Backups*), cifrado com `age`, **enviado para a nuvem** (S3, Backblaze B2,
Cloudflare R2, Wasabi, Google Cloud Storage, Spaces, MinIO...) com tentativas automáticas e prazo de retenção, conferência
de integridade, teste de restauração (`sh deploy/restore.sh --teste ROTULO`) e passo a passo para servidor novo. Os anexos e
gravações são copiados uma vez só: cada backup leva os novos e reaproveita os que já estavam copiados.
Entre um backup e outro, a **cópia contínua do banco** guarda cada mudança e envia para a nuvem a cada minuto, com os anexos e gravações do dia: se o servidor
morrer, perdem-se minutos, e um engano se desfaz voltando ao instante anterior a ele (`sh deploy/restore.sh --momento`).
Detalhes em [deploy/README.md](deploy/README.md#5-backup).

## Próximas fases

| Fase | Entrega |
|---|---|
| ~~2. Automação~~ | ✅ Concluída: editor de fluxos, horário de atendimento, mídias, templates e conversa ativa |
| ~~3. IA~~ | ✅ Concluída: assistente nos fluxos com base de conhecimento, copiloto, classificação e resumo, vários provedores (Claude, ChatGPT, Gemini, local...), transcrição de áudios e ligações, avaliação do atendente e melhoria de escrita |
| 4. Integrações | ✅ Chaves de API com permissões, API pública, webhooks de saída assinados, documentação OpenAPI. Falta: conectores prontos para CRM/ERP |
| 5. Voz e gestão | ✅ PABX virtual (URA, filas, telefone no navegador, supervisão, gravação, clicar para ligar, relatórios, gravações em S3, Kamailio). ✅ Pesquisa de satisfação (texto). ✅ Telegram, Instagram, Messenger e e-mail. Falta: rtpengine, pesquisa por teclas na ligação |
| 6. Endurecimento | ✅ LGPD (relatório do titular, anonimização, prazos de guarda). ✅ Teste de carga com backup rodando (`tests/carga.sh`). Falta: pentest externo |

## Licença

[MIT](LICENSE) — pode usar, modificar e distribuir, inclusive comercialmente, mantendo o aviso de copyright.
O software é fornecido "como está", sem garantia: quem instala e opera cada servidor é responsável por ele.
