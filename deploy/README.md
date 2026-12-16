# Colocando o OmniDesk em produção

Guia para um servidor Linux (VPS) com Docker. Tudo roda em containers e só as portas 80 e 443 ficam abertas.

```
Internet (IPv4/IPv6, HTTP/3) ──▶ Caddy ─┬─ webchat, webhook do WhatsApp, mídia ──▶ API ──▶ Postgres, Redis
                                         └─ painel: só rede local / VPN ─────────▶ painel (Next.js)
                                                             backup diário ──▶ ./backups
```

## 1. Antes de começar

- Um servidor com Docker e Docker Compose **2.24 ou mais novo** (`docker compose version`).
- Um domínio (ex.: `atendimento.suaempresa.com.br`) com registro DNS **tipo A** apontando para o IP do servidor.
- Para IPv6: o servidor com endereço IPv6 e um registro DNS **AAAA** apontando para ele (além do A).
- Firewall liberando só **22 (SSH), 80/tcp, 443/tcp e 443/udp** (o UDP é o HTTP/3). O `ufw` aplica as regras em IPv4 e IPv6:
  ```sh
  ufw allow 22/tcp && ufw allow 80/tcp && ufw allow 443/tcp && ufw allow 443/udp && ufw enable
  ```
- HTTP/3 rende melhor com buffers UDP maiores (opcional):
  ```sh
  echo 'net.core.rmem_max=7500000' >> /etc/sysctl.d/99-quic.conf
  echo 'net.core.wmem_max=7500000' >> /etc/sysctl.d/99-quic.conf
  sysctl --system
  ```

## 2. Configurar

```sh
git clone <seu repositório> omnidesk && cd omnidesk
cp .env.example .env
```

Preencha o `.env`. Gere cada segredo com o comando indicado ao lado dele. **Nunca** reaproveite valores de exemplo: a API se recusa a subir com eles.

| Variável | Valor |
|---|---|
| `POSTGRES_PASSWORD` | `openssl rand -base64 24` |
| `JWT_ACCESS_SECRET`, `WEBCHAT_JWT_SECRET` | `openssl rand -base64 48` (um diferente para cada) |
| `DATA_ENCRYPTION_KEY` | `openssl rand -base64 32` — cifra mensagens, anexos e segredos. **Guarde uma cópia fora do servidor** (cofre de senhas): sem ela, nem você lê os dados, nem os backups |
| `REDIS_PASSWORD` | `openssl rand -hex 24` |
| `BACKUP_AGE_RECIPIENT` | chave **pública** `age1...` para cifrar os backups (seção 5). Recomendado |
| `DOMAIN` | `atendimento.suaempresa.com.br` |
| `ACME_EMAIL` | seu e-mail (avisos do certificado) |
| `ALLOW_SIGNUP` | deixe `false` (você cria os usuários pelo painel) |
| `PANEL_ALLOWED_NETWORKS` | quem pode abrir o painel; padrão `private_ranges` (rede local e VPN). Veja a seção 4 |
| `PANEL_REMOTE_NETWORKS` | opcional: faixas da VPN de acesso remoto (celular, home office). Só entra quem o admin liberou e tem 2FA. Seção 4 |

## 3. Subir

```sh
docker compose -f docker-compose.yml -f deploy/docker-compose.prod.yml up -d --build
docker compose -f docker-compose.yml -f deploy/docker-compose.prod.yml exec api node dist/seed.js   # só na primeira vez, opcional
```

Abra `https://SEU_DOMINIO`. O certificado HTTPS é emitido sozinho na primeira visita.

**Primeiros passos de segurança no painel:**
1. Troque a senha do admin de demonstração (ou crie o seu admin e desative os de demonstração).
2. Ative o 2FA em *Minha conta*.

> Dica: crie um atalho  `alias omni='docker compose -f docker-compose.yml -f deploy/docker-compose.prod.yml'`
> e use `omni ps`, `omni logs -f api`, `omni up -d --build`.

## 4. Acesso ao painel só pela rede da empresa ou VPN

Por padrão, **o painel (login, atendimento, configurações) só abre na rede local ou pela VPN**. Da internet, só passa o que os clientes precisam:

| Aberto para a internet | Só rede local / VPN |
|---|---|
| Webhook oficial do WhatsApp (Meta), webchat do site e o script do widget, links de mídia assinados, `/api/health` | Todo o resto: painel, login, API interna, tempo real dos atendentes |

O bloqueio é feito **duas vezes**: no Caddy e dentro da API. Se um dos dois for mal configurado, o outro segura.

**Quem pode entrar** é definido em `PANEL_ALLOWED_NETWORKS` (faixas separadas por espaço):

| Situação | Valor |
|---|---|
| Rede local e VPN WireGuard (10.x) | `private_ranges` (padrão) |
| + Tailscale sem regra extra (todos da VPN entram) | `private_ranges 100.64.0.0/10 fd7a:115c:a1e0::/48` |
| + uma filial com IP fixo | `private_ranges 203.0.113.10` |

**VPN para os funcionários** (escolha uma):
- **WireGuard** no próprio servidor (ex.: `wg-easy`): os funcionários recebem IPs `10.x`, já cobertos por `private_ranges`.
- **Tailscale**: instala nos computadores e no servidor, sem abrir portas; acrescente as faixas do Tailscale acima.

### Acesso remoto pelo celular ou de casa (recomendado: com 2FA obrigatório)

Para atendentes trabalharem fora da empresa sem abrir o painel para a internet, use uma **zona remota**:
as faixas da VPN vão em `PANEL_REMOTE_NETWORKS` (e **não** em `PANEL_ALLOWED_NETWORKS`). Por ela o painel só abre para
quem o administrador liberou em *Usuários > Editar > Acesso remoto (VPN)* **e** tem a verificação em duas etapas ativa.
Quem não cumpre isso recebe *"Acesso remoto não liberado para esta conta"*, mesmo com a senha certa (e a tentativa fica na auditoria).

Regras que valem pela VPN:
- O 2FA é ativado em *Minha conta* **estando na rede da empresa**; pela VPN não dá para desligá-lo.
- Tirar a liberação ou desativar a conta derruba a pessoa na hora (inclusive o tempo real).
- `PANEL_REMOTE_NETWORKS` não aceita `*` nem `private_ranges`: a API se recusa a subir assim.

**Passo a passo com Tailscale (sem abrir portas):**
1. Crie uma conta no Tailscale e gere uma *auth key* em *Settings > Keys* (marque *Reusable* só se for reinstalar o servidor).
2. No `.env`:
   ```sh
   PANEL_REMOTE_NETWORKS=100.64.0.0/10 fd7a:115c:a1e0::/48
   TS_AUTHKEY=tskey-auth-...
   TS_ROUTES=203.0.113.10/32     # o IP PÚBLICO do servidor, com /32
   ```
3. Suba com o perfil do Tailscale:
   ```sh
   docker compose -f docker-compose.yml -f deploy/docker-compose.prod.yml --profile tailscale up -d
   ```
4. No painel do Tailscale (*Machines*), aprove a rota anunciada pelo servidor (`omnidesk`).
5. Instale o app do Tailscale no celular, entre na mesma conta (ou convide o atendente) e ligue a VPN.
   O celular passa a chegar em `https://SEU_DOMINIO` pelo túnel, com o certificado normal.

`TS_ROUTES` faz o celular mandar para o túnel o tráfego do IP público do servidor; assim o endereço do painel é o mesmo de
sempre e quem chega pelo túnel aparece com IP `100.x`. **Teste antes de liberar para a equipe:**
- com a VPN do celular **desligada**, no 4G, `https://SEU_DOMINIO/login` deve recusar;
- com a VPN **ligada**, a conta liberada e com 2FA entra; uma conta não liberada recebe a mensagem acima.

Se o login com a VPN ligada ainda recusar, o tráfego não está passando pelo túnel: confira se a rota foi aprovada
e se o app do celular está com *Use Tailscale subnets* ativo. Com WireGuard próprio, use a faixa dele em `PANEL_REMOTE_NETWORKS`.

**Instalar no celular:** com a VPN ligada, abra o painel no navegador e use *Adicionar à tela inicial*
(Safari no iPhone: botão Compartilhar; Chrome no Android: menu ⋮). O OmniDesk abre em tela cheia, direto nos atendentes,
Os avisos do navegador aparecem enquanto o painel está aberto; com o celular bloqueado ou o app fechado
há muito tempo, o sistema do celular encerra a conexão e os avisos param até abrir de novo.

**Atenção, confira depois de subir:**
1. **Pelo 4G do celular (fora da rede)**, abra `https://SEU_DOMINIO/login`: tem que aparecer *"Acesso permitido apenas pela rede da empresa ou pela VPN"*.
   Se abrir o login, o seu roteador está trocando o IP de quem vem da internet por um IP interno (NAT com *masquerade* na entrada). Nesse caso, ajuste o roteador para encaminhar as portas sem trocar o IP de origem.
2. **Na rede local**, o domínio deve apontar para o **IP interno** do servidor (DNS local do roteador, Pi-hole, ou o arquivo `hosts`). Assim o tráfego não sai para a internet e volta.

## 5. Backup

O serviço `backup` faz um **backup completo** todo dia às `BACKUP_HOUR` horas (horário do container, UTC) e sempre que
o administrador pede no painel (**Configurações → Backups → Fazer backup agora**). Os arquivos ficam em `./backups`
por `BACKUP_KEEP_DAYS` dias, todos com o mesmo rótulo de data e hora (ex.: `2026-12-15_030000`):

| Arquivo | O que tem |
|---|---|
| `omni_*.dump` | Banco inteiro: conversas, mensagens, contatos, usuários, setores, fluxos, configurações e auditoria |
| `media_*.tar.gz` | Anexos (fotos, áudios, documentos) |
| `keys_*.tar.gz` | **Chaves**: o `.env` do servidor, com a `DATA_ENCRYPTION_KEY` e os demais segredos. **Só em backup cifrado** |
| `logs_*.tar.gz` | Logs da API (um arquivo por dia), log de acesso do Caddy, log dos backups e a auditoria em CSV |
| `app_*.tar.gz` | A aplicação: código, `docker-compose`, `Caddyfile` e scripts (sem `.env`, dependências nem compilados) |
| `manifest_*.json` | Versão da aplicação, tamanhos e contagens (sem segredos, nunca cifrado) |
| `checksums_*.sha256` | Conferência de integridade de cada arquivo |

No painel aparecem o último backup, se está cifrado, se as chaves foram incluídas, a versão e o histórico (inclusive
falhas, com o motivo). Os backups cobrem **o servidor inteiro** (todas as empresas), então só o administrador da
plataforma vê essa tela: os e-mails em `BACKUP_ADMIN_EMAILS` ou, se vazio, os administradores da primeira empresa
cadastrada. A tela não baixa arquivos: eles só saem do servidor por quem tem acesso a ele.

### Cifrar os backups (recomendado, e obrigatório para levar as chaves)

No **seu computador**, não no servidor:

```sh
age-keygen -o omnidesk-backup.key      # mostra "Public key: age1..."
```

Coloque a chave pública em `BACKUP_AGE_RECIPIENT` no `.env` do servidor e guarde `omnidesk-backup.key` com você
(cofre de senhas + uma cópia offline). Todos os arquivos de dados passam a sair como `.age`: quem copiar a pasta de
backups, ou o servidor inteiro, não consegue abri-los. Pode mandá-los para qualquer nuvem.

**Como as chaves ficam protegidas:** o `.env` só entra em backup **cifrado** (sem `BACKUP_AGE_RECIPIENT`, ele nunca
entra, e o painel avisa). Assim, com o backup e a chave privada do age você monta um servidor novo do zero. A
contrapartida: **a chave privada do age passa a abrir tudo**, então ela não pode ficar no servidor nem junto dos
backups. Se preferir guardar as chaves só no cofre de senhas, use `BACKUP_INCLUDE_KEYS=false`.

### Comandos

```sh
omni exec backup sh /backup.sh now                 # backup agora (ou pelo painel)
omni exec backup sh /backup.sh verify 2026-12-15_030000   # confere a integridade de um backup
```

- **Copie a pasta `backups/` para fora do servidor** (outro servidor, Google Drive com `rclone`, S3...). Backup que
  fica só no mesmo disco não protege contra perda do servidor.

### Testar a restauração (faça pelo menos uma vez por mês)

```sh
AGE_KEY=/caminho/omnidesk-backup.key sh deploy/restore.sh --teste 2026-12-15_030000
```

Não mexe em nada: confere a integridade, abre cada arquivo e restaura o banco numa base temporária, comparando
o número de empresas, usuários, contatos, conversas, mensagens e registros de auditoria com o do momento do backup.
Leve a chave privada para o servidor só durante o teste e apague depois.

### Restaurar no mesmo servidor

```sh
AGE_KEY=/caminho/omnidesk-backup.key sh deploy/restore.sh 2026-12-15_030000
```

Pede confirmação, para a API, o painel e o serviço de backup, troca o banco e os anexos pelos do backup e sobe tudo
de novo. O `.env` precisa ter a mesma `DATA_ENCRYPTION_KEY` do backup. Backups antigos (só banco e anexos) também
restauram: `sh deploy/restore.sh backups/omni_....dump.age backups/media_....tar.gz.age`.

### Servidor novo (perdi o servidor)

Com os arquivos do backup e a chave privada do age:

```sh
mkdir omnidesk && age -d -i omnidesk-backup.key app_2026-12-15_030000.tar.gz.age | tar -xz -C omnidesk
cd omnidesk && mkdir backups && cp /onde/estao/os/backups/*2026-12-15_030000* backups/
AGE_KEY=../omnidesk-backup.key sh deploy/restore.sh --chaves 2026-12-15_030000 .env   # recupera o .env
docker compose -f docker-compose.yml -f deploy/docker-compose.prod.yml up -d --build
AGE_KEY=../omnidesk-backup.key sh deploy/restore.sh 2026-12-15_030000
```

Ajuste `DOMAIN` no `.env` se mudou e aponte o DNS para o servidor novo. Logs e aplicação de um backup podem ser
abertos para consulta com `sh deploy/restore.sh --extrair ROTULO pasta`.

### Logs

- API: `omni logs -f api` e, em arquivo, um por dia no volume `api_logs` (guardados por `LOG_KEEP_DAYS` dias).
- Caddy (acessos): `omni exec caddy tail -f /var/log/caddy/access.log` (gira a cada 20 MB, até 30 dias).
- Backups: `omni logs backup` e `backups/backup.log`.

## 6. Criptografia

| Camada | O que protege | Como |
|---|---|---|
| Na rede (internet) | Tudo entre o navegador/WhatsApp e o servidor | HTTPS com TLS 1.2/1.3 e HTTP/3 (Caddy, certificado automático) + HSTS |
| No banco | Texto das mensagens, prévia da última mensagem, nomes de anexos, análises da IA, estado do robô, tokens dos canais, chaves de IA, segredos do 2FA | AES-256-GCM, chave derivada da `DATA_ENCRYPTION_KEY` |
| No disco | Arquivos de anexo (fotos, PDFs, áudios) | AES-256-GCM, chave própria derivada da mesma chave mestra |
| Senhas | Senhas dos usuários e tokens de sessão | Hash (Argon2 / SHA-256), não dá para reverter |
| Redis | Sessões, bloqueios de login | Senha obrigatória, só na rede interna do Docker |
| Backups | Banco, anexos, chaves, logs e aplicação | `age` com chave pública; a privada não fica no servidor. As chaves só entram em backup cifrado |
| Disco inteiro | Todo o resto (logs, cache, swap) | **LUKS** — recomendado, ver abaixo |

**O que fica em claro de propósito:** nome, telefone e e-mail dos contatos (são usados na busca e na
distribuição), datas e números de protocolo. Fluxos e configurações também.

**Limite honesto:** a chave mestra precisa estar no servidor para o sistema funcionar. Isso protege contra
cópia do banco, dump vazado, backup roubado, disco descartado e acesso só ao Postgres. **Não** protege contra
alguém que tenha acesso de administrador (root) ao servidor ligado: essa pessoa consegue ler a chave. Por isso
o acesso SSH, as atualizações e quem tem a senha do servidor continuam sendo a parte mais importante.

**Criptografia do disco (LUKS):** instale o Linux com "criptografar o disco" marcado (Ubuntu/Debian oferecem
na instalação). Protege se o servidor ou o HD for roubado ou descartado. Em servidor na nuvem, ative a criptografia
do volume no painel do provedor. Sem LUKS, quem levar o disco ainda não lê mensagens nem anexos, mas lê o `.env`.

**Trocar a chave mestra:** hoje não há rotação automática. Se a `DATA_ENCRYPTION_KEY` vazar, restaure um backup
num servidor novo, troque as senhas e tokens dos canais e gere novas chaves de IA. A rotação automática fica
como melhoria futura.

**Dados que já existiam:** ao atualizar, a migração cifra sozinha as mensagens, prévias e anexos antigos (faça um
backup antes). Pode demorar alguns minutos em bases grandes.

## 7. Monitoramento

- Docker reinicia sozinho qualquer serviço que cair (`restart: unless-stopped`) e confere a API a cada 30 s.
- `GET /api/health` responde `200 {"status":"ok"}` se banco e Redis estiverem de pé, e `503` se não.
- **Alerta no celular** (opcional): suba o Uptime Kuma junto:
  ```sh
  omni --profile monitor up -d
  ssh -L 3002:localhost:3002 usuario@servidor   # e abra http://localhost:3002
  ```
  Crie um monitor HTTP para `https://SEU_DOMINIO/api/health` e ligue um aviso (Telegram, e-mail, WhatsApp...).
  Ele fica acessível só pelo túnel SSH, não pela internet.
- Alternativa sem instalar nada: um monitor gratuito externo (UptimeRobot, Better Stack) apontando para o mesmo endereço.

## 8. Atualizar

```sh
git pull
omni up -d --build
```

As migrações do banco rodam sozinhas quando a API sobe. Faça um backup antes de atualizar (painel ou `omni exec backup sh /backup.sh now`).

## 9. Empresas clientes (vender o OmniDesk para outras empresas)

Cada cliente é uma empresa separada no mesmo servidor, com dados isolados. Quem administra a plataforma
(`PLATFORM_ADMIN_EMAILS`; vazio = mesma regra dos backups: a primeira empresa cadastrada, a sua) vê no menu
*Plataforma > Empresas clientes*:

- **Nova empresa:** nome da empresa, nome e e-mail do administrador. A senha provisória aparece **uma única vez**:
  passe por um canal seguro e peça para ele trocar a senha e ativar o 2FA no primeiro acesso.
- **Uso de cada cliente:** usuários, canais, conversas e mensagens (recebidas e enviadas) no período escolhido,
  espaço dos arquivos, consumo de IA no mês e a data da última mensagem. Serve de base para a cobrança.
- **Suspender** (com motivo opcional, que só você vê): a equipe do cliente sai do painel na hora e não consegue entrar,
  o chat do site some e as mensagens novas do WhatsApp **não entram no sistema** enquanto durar a suspensão
  (o webhook responde normalmente para a Meta não insistir). Nada é apagado.
- **Reativar:** tudo volta como estava; a equipe entra de novo com as mesmas senhas.

A sua empresa (a primeira) nunca pode ser suspensa. Criações, suspensões e reativações ficam na auditoria da
plataforma e na do cliente; tentativas de login durante a suspensão também.

Para criar, suspender ou reativar empresas, **ative o 2FA** em *Minha conta* (a tela recusa sem ele).
Recomendado preencher `PLATFORM_ADMIN_EMAILS` com o seu e-mail: assim outro administrador da sua empresa não consegue
trocar a sua senha, desligar o seu 2FA, rebaixar ou desativar a sua conta.

Deixe `ALLOW_SIGNUP=false` para que só você crie empresas.

## Por que assim (segurança)

- **Só o Caddy fica exposto**, em IPv4 e IPv6, com HTTP/1.1, HTTP/2 e HTTP/3. API e painel escutam só em `127.0.0.1`; banco e Redis ficam na rede interna do Docker.
- **Painel só na rede da empresa / VPN**, conferido no Caddy e na API (seção 4).
- **IPv6:** limites de tentativa contam a faixa /64 inteira do cliente (trocar de endereço dentro da própria faixa não ajuda o atacante), e a proteção contra acesso à rede interna (SSRF) reconhece endereços IPv4 escondidos em formatos IPv6 (mapeado, 6to4, NAT64).
- **IP real do cliente:** o Caddy descarta o `X-Forwarded-For` enviado pelo navegador e coloca o IP verdadeiro da conexão, então ninguém foge dos limites de tentativa de login fingindo outro IP. Por isso **não exponha a API nem o painel diretamente** (sem o Caddy na frente).
- **HTTPS obrigatório:** o painel envia HSTS e Content-Security-Policy; o cookie de sessão é `Secure`.
