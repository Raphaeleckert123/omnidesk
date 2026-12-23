# Implantação do zero

Roteiro completo, na ordem, para sair de "nada" e chegar a um OmniDesk em produção: servidor, domínio, HTTPS, primeiro acesso, equipe, canais, telefone, aplicativo,
backup e conferência final. Os detalhes técnicos de cada etapa estão em [`deploy/README.md`](../deploy/README.md); aqui está o **caminho** e os **critérios de pronto**.

> Tempo estimado: uma tarde para o núcleo (etapas 1 a 7). WhatsApp oficial e linha telefônica dependem de aprovação de terceiros (Meta, operadora) e levam dias.

## Visão geral

```
Cliente ── WhatsApp / Telegram / e-mail / webchat / telefone ──▶ Internet ──▶ Caddy (HTTPS) ──▶ API ──▶ Postgres, Redis
Atendente ── navegador ou app Android ── (rede da empresa ou VPN) ──▶ Painel
                                                      Telefone: operadora ── SIP/RTP ──▶ Asterisk ◀── API
```

Decisões a tomar **antes** de começar:

| Decisão | Recomendação |
|---|---|
| Onde hospedar | Uma VPS **fora** da rede da empresa. Se o servidor ficar dentro dela, uma queda de fibra ou energia derruba o atendimento justamente quando o suporte mais precisa. |
| Quem acessa o painel | Só a rede da empresa e a VPN dos funcionários (padrão). Webchat e webhooks ficam públicos; o painel não. |
| Telefone | Opcional e feito por último. Pede um número fixo e um tronco SIP. |
| Licença | MIT: o código é aberto; a empresa que instala opera os próprios dados. |

## Etapa 1 — Servidor

- Linux (Ubuntu 22.04 ou 24.04 LTS), **2 vCPU, 4 GB de RAM, 40 GB de disco** para um time pequeno. Com PABX e gravações, mais disco.
- Docker e Docker Compose **2.24 ou mais novo**: `docker compose version`.
- Acesso SSH por chave (desative a senha). Usuário que não seja `root` para o dia a dia.
- IP público fixo. Se quiser IPv6, o servidor precisa de um.

Pronto quando: `docker compose version` funciona e você entra por SSH com chave.

## Etapa 2 — Domínio e firewall

1. Crie o registro DNS **A** de `atendimento.suaempresa.com.br` apontando para o IP do servidor (e **AAAA** se houver IPv6).
2. Libere só o necessário:
   ```sh
   ufw allow 22/tcp && ufw allow 80/tcp && ufw allow 443/tcp && ufw allow 443/udp && ufw enable
   ```
   (443/udp é o HTTP/3.) Com telefone, abra também a sinalização só para os IPs da operadora e a faixa de áudio (seção "Firewall" do `deploy/README.md`).

Pronto quando: `dig +short atendimento.suaempresa.com.br` devolve o IP do servidor.

## Etapa 3 — Baixar e configurar

```sh
git clone https://github.com/Raphaeleckert123/omnidesk.git && cd omnidesk
cp .env.example .env
```

Preencha o `.env` (cada segredo com o comando indicado ao lado dele no arquivo). Os essenciais:

| Variável | Como obter / o que é |
|---|---|
| `POSTGRES_PASSWORD`, `REDIS_PASSWORD` | `openssl rand -hex 24` |
| `JWT_ACCESS_SECRET`, `WEBCHAT_JWT_SECRET` | `openssl rand -base64 48`, um diferente para cada |
| `DATA_ENCRYPTION_KEY` | `openssl rand -base64 32`. **Guarde uma cópia fora do servidor** (cofre de senhas). Sem ela, mensagens e backups ficam ilegíveis para sempre. |
| `DOMAIN`, `ACME_EMAIL` | seu domínio e e-mail (aviso de certificado) |
| `PANEL_URL`, `PUBLIC_API_URL` | `https://atendimento.suaempresa.com.br` |
| `PANEL_ALLOWED_NETWORKS` | quem abre o painel; padrão `private_ranges` (rede local e VPN) |
| `ALLOW_SIGNUP` | `false` |

A API **recusa subir** com segredos de exemplo ou fracos: é proposital.

Pronto quando: nenhum valor do `.env` ficou vazio onde o arquivo pede segredo, e a cópia da `DATA_ENCRYPTION_KEY` está guardada fora do servidor.

## Etapa 4 — Subir

```sh
docker compose -f docker-compose.yml -f deploy/docker-compose.prod.yml up -d --build
docker compose -f docker-compose.yml -f deploy/docker-compose.prod.yml logs api | grep -A3 "PRIMEIRO ACESSO"   # código de instalação
```

Abra `https://atendimento.suaempresa.com.br` **de dentro da rede da empresa ou da VPN**. O certificado HTTPS é emitido na primeira visita.
De fora da rede, o painel deve responder "acesso restrito à rede da empresa": é o comportamento correto.

Pronto quando: o painel abre com cadeado, e a mesma URL aberta pelo 4G (sem VPN) é recusada.

## Etapa 5 — Primeiro acesso e segurança

1. O sistema **não tem usuário nem senha padrão**. Abra o painel: ele leva à tela de **primeiro acesso** (`/setup`). Digite o código de instalação (do log da API ou do `SETUP_CODE` do `.env`) e crie a empresa e o administrador. Faça isso logo após subir.
2. Ative o **2FA** em *Minha conta*.
3. Em **Usuários**, crie a equipe: supervisor e atendentes, cada um com o perfil e as permissões certas. Atendentes novos entram **em pausa**; peça que cliquem em *Disponível*.
4. Em **Setores**, crie os setores (ex.: Suporte, Financeiro, Vendas) e o **horário de atendimento**.

Pronto quando: ninguém usa mais as senhas de demonstração e cada pessoa tem login próprio.

## Etapa 6 — Canais de atendimento

| Canal | Onde configurar | Observação |
|---|---|---|
| Webchat | **Canais → Novo canal → Webchat**; cole o script no site | Funciona logo, sem terceiros. Bom primeiro teste. |
| Telegram | **Canais → Novo canal → Telegram** (token do BotFather) | Simples e gratuito. |
| E-mail | **Canais → Novo canal → E-mail** (IMAP + SMTP) | |
| Instagram / Messenger | **Canais** | Dependem de app e revisão na Meta. |
| **WhatsApp oficial** | [`CANAL-OFICIAL-WHATSAPP.md`](CANAL-OFICIAL-WHATSAPP.md) | Depende da Meta e de um número; faça em paralelo, ele demora. |

Pronto quando: você manda uma mensagem de teste por cada canal ligado e ela cai na fila do setor certo.

## Etapa 7 — Operação mínima

- **Backup:** em **Admin → Backups**, configure o destino na nuvem (S3 compatível) e a chave `age` para cifrar. Ver `deploy/README.md`, seção 5.
  **Restaure um backup numa máquina limpa uma vez e cronometre** (ver "Teste de restauração" abaixo). Backup não testado não conta como backup.
- **Cópia contínua do banco:** já vem ligada. Confira em **Admin → Backups** se aparece *Em dia* e se a nuvem está atualizada.
- **Monitoramento:** configure o alerta de queda (seção 7 do `deploy/README.md`).
- **Atualizar:** `sh deploy/update.sh` (puxa do GitHub, recompila e reinicia). Depois, Ctrl+F5 no navegador.
- **Segurança do repositório (se for seu):** no GitHub, ative Dependabot, secret scanning e proteção da branch `main`.

Pronto quando: existe um backup na nuvem, o restore foi testado e há alerta de queda.

## Etapa 8 — Telefone (PABX), opcional

Siga a seção 9 do [`deploy/README.md`](../deploy/README.md). Resumo do caminho:

1. **Contrate** um número fixo com um **tronco SIP** (também chamado "PABX IP"). Peça à operadora: servidor e porta SIP, usuário e senha (se houver registro),
   o(s) número(s) (DID), **os IPs de onde ela envia sinalização e áudio** e os codecs (G.711 `alaw`/`ulaw`).
2. No `.env`: `ARI_PASSWORD`, `ASTERISK_EXTERNAL_IP` (IP público, se houver NAT), `RTP_START`/`RTP_END`, e `COMPOSE_PROFILES=voz`. Suba de novo.
3. Firewall: sinalização **só dos IPs da operadora**; faixa RTP UDP liberada; a porta de controle do Asterisk só na rede interna do Docker.
4. No painel, em **Telefonia (PABX)** (menu Configurações): cadastre o tronco da operadora, a URA, as filas por setor, os ramais e a gravação.
5. **Testes, nesta ordem:**
   1. Ramal ↔ ramal entre dois atendentes (já validado em ambiente de teste).
   2. Ligar do celular de alguém para o número fixo: ouve a URA, escolhe o setor, cai na fila, o atendente atende no navegador.
   3. Ligar do painel para um celular externo (saída).
   4. A gravação aparece no atendimento e toca.
   5. Áudio nos dois sentidos, sem eco; indicador de qualidade em "boa".
6. **Atendentes fora da rede ou no celular:** precisam de servidor TURN (`VOIP_ICE_SERVERS`) e de **https** (o microfone só funciona em páginas seguras).

> O tronco SIP real **ainda não foi testado** (ver [`STATUS.md`](STATUS.md)): esta etapa é a primeira vez que o OmniDesk fala com uma operadora de verdade.
> Reserve tempo para ajustar codecs, NAT e IPs liberados com o suporte da operadora.

Pronto quando: ligação de fora entra, é atendida, gravada e transferida; ligação de saída sai com o número certo.

## Etapa 9 — Aplicativo Android, opcional

1. Pegue o APK (GitHub → Actions → *Android APK* → artefato, ou compile conforme o README, seção "Aplicativo Android").
2. Instale permitindo "fontes desconhecidas".
3. Na primeira abertura informe o domínio (`atendimento.suaempresa.com.br`). Fora da rede da empresa, conecte a VPN antes.
4. Ligações no celular exigem `https` válido. Para testar sem `https`, use o **Modo teste local (túnel)** descrito no README (só em rede interna, só para teste).

Limite atual: sem notificação com o app fechado (precisa de push do Firebase, pendente).

## Teste de restauração (faça antes de ir ao ar)

1. Suba uma máquina limpa, clone o repositório e copie o `.env` e a chave `DATA_ENCRYPTION_KEY` do cofre.
2. Baixe um backup da nuvem para `./backups` e rode o `restore.sh` conforme a seção 5 do `deploy/README.md`.
3. Entre no painel e confira que as conversas antigas **abrem legíveis**. Anote quantos minutos levou.

## Checklist de ida ao ar

- [ ] Painel só abre pela rede da empresa/VPN; webchat e webhooks abrem de fora.
- [ ] Nenhuma senha de demonstração ativa; 2FA no admin.
- [ ] `DATA_ENCRYPTION_KEY` guardada fora do servidor.
- [ ] Backup diário na nuvem e **restauração testada**.
- [ ] Alerta de queda configurado.
- [ ] Cada canal ligado recebeu e respondeu uma mensagem de teste.
- [ ] Equipe treinada: status *Disponível/Em pausa*, assumir da fila, transferir, encerrar com protocolo, responder rápido.
- [ ] Telefone (se usar): ligação de entrada, saída, gravação e transferência testadas com a linha real.
- [ ] WhatsApp oficial: número aprovado, templates aprovados, webhook verificado e ligação testada (ver o documento do canal).
- [ ] Plano de contingência escrito: "se cair, faça isto" (restaurar em outra máquina em N minutos).

## Quando algo dá errado

| Sintoma | Onde olhar |
|---|---|
| Painel não abre | `docker compose ps` e `docker compose logs caddy api` |
| Certificado não emite | DNS A/AAAA correto? Portas 80 e 443 abertas? |
| "Acesso restrito" para quem deveria entrar | `PANEL_ALLOWED_NETWORKS` e o IP real do usuário |
| API não sobe | segredo de exemplo ou fraco no `.env` (a API recusa) |
| Mensagem do WhatsApp não chega | webhook verificado na Meta? campo `messages` assinado? URL pública com https? |
| Ligação muda ou sem áudio | `ASTERISK_EXTERNAL_IP`, faixa RTP no firewall, TURN, `https` |
| Painel por IP fica "carregando" | use https; por `http://IP` há exceção só para rede privada (ver README) |
