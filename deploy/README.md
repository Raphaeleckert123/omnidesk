# Colocando o OmniDesk em produção

Guia para um servidor Linux (VPS) com Docker. Tudo roda em containers e só as portas 80 e 443 ficam abertas.

```
Internet (IPv4/IPv6, HTTP/3) ──▶ Caddy ─┬─ webchat, webhook do WhatsApp, mídia ──▶ API ──▶ Postgres, Redis
                                         └─ painel: só rede local / VPN ─────────▶ painel (Next.js)
                                                             backup diário ──▶ ./backups
Operadora de telefone (SIP/RTP, opcional) ──▶ Asterisk ◀── API   (seção 9)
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
| `BACKUP_AGE_RECIPIENT` | opcional: chave **pública** `age1...` inicial; o normal é configurar pelo painel (seção 5) |
| `DOMAIN` | `atendimento.suaempresa.com.br` |
| `ACME_EMAIL` | seu e-mail (avisos do certificado) |
| `ALLOW_SIGNUP` | deixe `false` (você cria os usuários pelo painel) |
| `PANEL_ALLOWED_NETWORKS` | quem pode abrir o painel; padrão `private_ranges` (rede local e VPN). Veja a seção 4 |
| `PANEL_REMOTE_NETWORKS` | opcional: faixas da VPN de acesso remoto (celular, home office). Só entra quem o admin liberou e tem 2FA. Seção 4 |

## 3. Subir

```sh
docker compose -f docker-compose.yml -f deploy/docker-compose.prod.yml up -d --build
docker compose -f docker-compose.yml -f deploy/docker-compose.prod.yml logs api | grep -A3 "PRIMEIRO ACESSO"   # mostra o código de instalação
```

Abra `https://SEU_DOMINIO`. O certificado HTTPS é emitido sozinho na primeira visita.

**Primeiro acesso.** O OmniDesk **não vem com nenhum usuário nem senha padrão**. Com o banco vazio, o login leva para `/setup`, onde você cria a empresa e o administrador.
A tela exige o **código de instalação**: ele aparece no log da API (comando acima) ou é o valor que você definir em `SETUP_CODE` no `.env`. O código existe para que, num
servidor exposto, ninguém que ache o endereço antes de você consiga criar o administrador. Depois do primeiro usuário, `/setup` deixa de funcionar.
Use o painel só na rede da empresa/VPN (seção 4) e crie o administrador logo após subir.

**Primeiros passos de segurança no painel:**
1. Ative o 2FA do administrador em *Minha conta*.
2. Crie os demais usuários em *Usuários*.

**Instalação antiga, criada com o seed de demonstração?** Desative os logins de demonstração: `docker compose exec api node dist/remove-demo.js`.
(O seed só existe para desenvolvimento e testes e se recusa a rodar sem `ALLOW_DEMO_SEED=true` e `SEED_PASSWORD`.)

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
3. **Docker Desktop (Windows ou Mac) não serve para abrir na internet.** Ele entrega todos os acessos de fora do computador como um mesmo IP interno: a restrição a redes privadas não barra ninguém, o bloqueio automático não dispara e o limite de tentativas de login é dividido entre todos. Use no computador só para testes e para a rede local, **sem encaminhar portas no roteador** (para acesso de fora, Tailscale); para abrir na internet, hospede em Linux.

## 5. Backup

O serviço `backup` guarda **o que não dá para reconstruir**: o banco (que já contém as chaves de API de IA e os tokens
dos canais, cifrados) e o `.env` com a `DATA_ENCRYPTION_KEY`. **A aplicação não entra**: ela volta do GitHub com
`sh deploy/update.sh`. Roda todo dia e sempre que o administrador pede no painel. Tudo se configura em
**Administração → Backups → Configurações do backup** (as variáveis `BACKUP_*` do `.env` só valem até o painel ser salvo).
Os arquivos têm o mesmo rótulo de data e hora (ex.: `2026-12-15_030000`):

| Arquivo | O que tem |
|---|---|
| `omni_*.dump` | Banco inteiro: conversas, contatos, usuários, fluxos, configurações, auditoria e chaves de API/canais (cifradas) |
| `keys_*.tar.gz` | **Chaves**: o `.env` do servidor, com a `DATA_ENCRYPTION_KEY`. **Só em backup cifrado** |
| `medialist_*.tsv.gz` | Lista dos anexos e gravações de chamadas, com a parte em que cada um está (opcional, ligado por padrão) |
| `media_*-N.tar` | Parte de anexos: **só os que eram novos** no dia. Serve também aos backups seguintes |
| `logs_*.tar.gz` | Logs da API/Caddy e a auditoria em CSV (opcional, desligado por padrão) |
| `manifest_*.json` | Versão da aplicação, tamanhos e contagens (sem segredos, nunca cifrado) |
| `checksums_*.sha256` | Conferência de integridade de cada arquivo |

**Anexos: cada backup copia só os novos.** Um anexo nunca muda depois de gravado, então é copiado uma vez e fica numa
parte, que os backups seguintes reaproveitam. O backup diário fica rápido e pequeno, e **cada backup continua completo**:
o manifesto diz quais partes ele usa, e a restauração pega todas.

- **Não apague arquivos `media_*` à mão.** Uma parte antiga pode estar em uso pelo backup de hoje. O serviço apaga sozinho
  as que nenhum backup guardado usa.
- Cada parte é relida por inteiro uma vez por semana (`BACKUP_MEDIA_CHECK_DAYS`). Se sumiu ou o disco a estragou, os anexos
  dela são copiados de novo e o painel avisa.
- **Anexo apagado do sistema** (LGPD, prazo de guarda) não volta numa restauração de backup feito depois. O conteúdo
  sai das partes em até 30 dias (`BACKUP_MEDIA_REWRITE_DAYS`) e desaparece de vez quando vencem os backups que já existiam
  (dias no servidor e dias na nuvem).
- Partes de até 20 GB (`BACKUP_MEDIA_PART_MB`). Trocar a chave de criptografia faz o backup seguinte copiar tudo de novo
  com a nova. Gravações guardadas direto num S3 (`MEDIA_S3_*`) não entram neste backup.
- O primeiro backup depois da atualização copia tudo; os do formato antigo (`media_ROTULO.tar.gz`) continuam restaurando e
  saem pelo prazo normal.

No painel você define: o que entra, a **chave pública de criptografia** (ou clica em *Gerar par de chaves*, que baixa
a privada uma única vez), o horário, quantos dias guardar no servidor e o **destino na nuvem**. Os backups cobrem o
servidor inteiro (todas as empresas), então só quem você nomear vê a tela: defina `BACKUP_ADMIN_EMAILS` no `.env` (e-mails
separados por vírgula). **Vazio = ninguém gerencia pelo painel** (o backup diário e o restore pelo terminal seguem normais).

### Enviar para a nuvem

Qualquer armazenamento compatível com S3: Amazon S3, Backblaze B2, Cloudflare R2, Wasabi, Google Cloud Storage (chave
HMAC), DigitalOcean Spaces, MinIO ou NAS. No painel escolha o serviço (preenche o endereço), informe bucket, pasta, access
key e secret key e use **Salvar e testar destino** (grava, lê e apaga um arquivo de teste). Detalhes:

- Só backups **cifrados** são enviados; por isso a nuvem exige a chave pública configurada.
- Cada backup vai para `BUCKET/PASTA/ROTULO/`, e as partes de anexos, para `BUCKET/PASTA/anexos/`, uma vez só. Arquivos
  grandes sobem em pedaços. Se o envio falha, tenta de novo
  (1 min, 5 min, 30 min, 2 h) e depois marca *Falhou o envio*, com botão **Reenviar**; o backup local continua válido.
- A secret key fica cifrada no banco. Use uma chave de acesso só com permissão de listar, ler, gravar e apagar naquele bucket.
- *Guardar na nuvem por (dias)* apaga da nuvem os backups mais antigos (0 = nunca apaga). A parte de anexos só sai quando
  nenhum backup de lá precisa dela, e o backup mais recente nunca é apagado. **Não ponha regra de expiração no bucket**:
  ela apagaria partes ainda em uso.
- O serviço de backup entrega os arquivos ao usuário da API (`BACKUP_FILE_OWNER`, padrão `1000:1000`), que faz o envio.

### Cópia contínua do banco (perder segundos, não um dia)

O backup diário protege até a madrugada. Entre um e outro, o serviço `wal` recebe do Postgres cada mudança do banco, na
hora em que acontece, e a cada 60 segundos fecha um trecho, cifra, guarda em `backups/continuo/` e a API manda para a
nuvem. Já vem ligado e não precisa de configuração. Serve para duas coisas:

- **O servidor morreu:** você perde no máximo os últimos minutos de conversas e cadastros, e não o dia inteiro.
- **Alguém apagou ou estragou dados:** você volta o banco ao instante anterior ao engano, dentro dos últimos 7 dias.

**Administração → Backups** mostra desde quando dá para voltar, até onde a nuvem já tem, e avisa se a cópia parou.

```sh
sh deploy/restore.sh --momento                                        # até onde dá para voltar
AGE_KEY=/caminho/omnidesk-backup.key sh deploy/restore.sh --momento "2026-12-15 14:29" --teste   # só confere
AGE_KEY=/caminho/omnidesk-backup.key sh deploy/restore.sh --momento "2026-12-15 14:29"           # volta de verdade
```

O horário é o do servidor; `ultimo` no lugar da data vai até a última mudança guardada. O banco é recuperado à parte, com
o sistema no ar: o comando mostra a última gravação e quantos registros há e **só troca depois que você digita
RESTAURAR**. O banco que estava em uso fica guardado num volume do Docker, com o nome mostrado no final, até você apagar.

- **Anexos e gravações do dia vão para a nuvem um a um, assim que chegam** (pasta `continuo/anexos/`), e saem de lá quando
  o backup diário os leva. Voltam junto com `--momento`. Vão cifrados com a `DATA_ENCRYPTION_KEY`, que está no backup das
  chaves: sem ela não abrem. Um anexo apagado do sistema (LGPD, prazo de guarda) sai da nuvem em até uma hora. Se *anexos*
  estiver desligado nas configurações do backup, nada disso é enviado.
- **Sem chave pública de criptografia, a cópia fica só no servidor** e não protege contra a perda dele.
- Uma cópia-base do banco inteiro é refeita a cada 7 dias, no horário do backup, e o que passou do prazo sai do servidor e
  da nuvem. Por isso o destino precisa permitir **listar** o bucket; sem essa permissão o envio funciona, mas os trechos
  antigos se acumulam lá, os anexos do dia não vão, e o painel avisa.
- **Não apague arquivos de `backups/continuo/` à mão.** Se faltar um trecho, o serviço percebe e faz outra cópia-base, mas
  não dá mais para voltar a um instante anterior a ela.
- Se o serviço ficar parado, o banco guarda no máximo 4 GB de mudanças à espera dele (`BACKUP_CONTINUOUS_MAX_WAL`), e com
  menos de 5 GB livres em disco a cópia para (`BACKUP_CONTINUOUS_MIN_FREE_MB`): **o atendimento vem antes da cópia**.
- Para desligar: `BACKUP_CONTINUOUS=false` no `.env` e `omni up -d wal`. Dias guardados: `BACKUP_CONTINUOUS_DAYS`.

### Cifrar os backups (obrigatório para a nuvem e para levar as chaves)

Pelo painel (*Gerar par de chaves e baixar a privada*) ou, no seu computador, com `age-keygen -o omnidesk-backup.key`
(mostra `Public key: age1...`). Guarde a **chave privada fora do servidor** (cofre de senhas + cópia offline): o
OmniDesk não guarda cópia, e sem ela nenhum backup abre.

**Como as chaves ficam protegidas:** o `.env` só entra em backup **cifrado**. Com o backup e a chave privada você monta
um servidor novo do zero. A contrapartida: a chave privada abre tudo, então não deve ficar no servidor nem junto dos
backups. Se preferir guardar as chaves só no cofre de senhas, use `BACKUP_INCLUDE_KEYS=false`.

### Comandos

```sh
omni exec backup sh /backup.sh now                 # backup agora (ou pelo painel)
omni exec backup sh /backup.sh verify 2026-12-15_030000   # confere a integridade de um backup
sh deploy/restore.sh --partes 2026-12-15_030000    # quais partes de anexos o backup usa, e se falta alguma
```

- **Copie a pasta `backups/` para fora do servidor** (outro servidor, Google Drive com `rclone`, S3...). Backup que
  fica só no mesmo disco não protege contra perda do servidor.

### Testar a restauração (faça pelo menos uma vez por mês)

```sh
AGE_KEY=/caminho/omnidesk-backup.key sh deploy/restore.sh --teste 2026-12-15_030000
```

Não mexe em nada: confere a integridade, abre cada arquivo, confere se todos os anexos da lista estão nas partes e
restaura o banco numa base temporária, comparando
o número de empresas, usuários, contatos, conversas, mensagens e registros de auditoria com o do momento do backup.
Leve a chave privada para o servidor só durante o teste e apague depois.

### Restaurar no mesmo servidor

```sh
AGE_KEY=/caminho/omnidesk-backup.key sh deploy/restore.sh 2026-12-15_030000
```

Pede confirmação, para a API, o painel e o serviço de backup, troca o banco e os anexos pelos do backup e sobe tudo
de novo. `sh deploy/restore.sh --anexos ROTULO` troca só os anexos. O `.env` precisa ter a mesma `DATA_ENCRYPTION_KEY` do backup. Backups antigos (só banco e anexos) também
restauram: `sh deploy/restore.sh backups/omni_....dump.age backups/media_....tar.gz.age`.

### Servidor novo (perdi o servidor)

Com os arquivos do backup e a chave privada do age:

```sh
git clone https://github.com/Raphaeleckert123/omnidesk.git && cd omnidesk && mkdir backups
# da nuvem: baixe a pasta PASTA/2026-12-15_030000/ do bucket para ./backups (aws s3 cp --recursive, rclone, console...)
#             e também a pasta PASTA/anexos/ (as partes dos anexos), para a mesma ./backups
# ou copie do disco a pasta de backups inteira: cp /onde/estao/os/backups/* backups/
AGE_KEY=../omnidesk-backup.key sh deploy/restore.sh --chaves 2026-12-15_030000 .env   # recupera o .env
docker compose -f docker-compose.yml -f deploy/docker-compose.prod.yml up -d --build
AGE_KEY=../omnidesk-backup.key sh deploy/restore.sh 2026-12-15_030000
```

Isso volta à madrugada. **Para recuperar também o que veio depois dela** (conversas, cadastros, anexos e gravações), baixe do
bucket a pasta `PASTA/continuo/` inteira para `./backups/continuo/` e, no fim, rode:

```sh
sh deploy/restore.sh --momento                  # mostra os bancos que há na pasta: o antigo e o que acabou de nascer aqui
BACKUP_SISTEMA=NUMERO_DO_ANTIGO AGE_KEY=../omnidesk-backup.key sh deploy/restore.sh --momento ultimo
```

Ajuste `DOMAIN` no `.env` se mudou e aponte o DNS para o servidor novo. Os logs de um backup podem ser
abertos para consulta com `sh deploy/restore.sh --extrair ROTULO pasta`. Backups antigos com `app_*` ainda abrem.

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
| Backups | Banco, chaves, anexos e (opcional) logs; destino na nuvem | `age` com chave pública; a privada não fica no servidor. As chaves só entram em backup cifrado |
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
  Quem já usava a versão 1: na primeira subida o banco dele é convertido para a versão 2 (de segundos a alguns minutos;
  não interrompa) e uma cópia do antigo fica em `kuma-v1/`, no mesmo volume.
- Alternativa sem instalar nada: um monitor gratuito externo (UptimeRobot, Better Stack) apontando para o mesmo endereço.

## 8. Atualizar

Um comando, na pasta do projeto:

```sh
sh deploy/update.sh
```

Ele baixa as novidades do GitHub, mostra a lista do que mudou e pergunta se pode atualizar. Depois:

1. **faz um backup** do banco e dos anexos (com o serviço `backup` na produção; no notebook, um dump em `backups/`);
2. avança o código, **sem nunca apagar alterações feitas no computador** (se houver, ele para e avisa);
3. confere se o `.env` tem tudo o que a versão nova pede (se faltar algo, para antes de mexer nos containers);
4. **recompila e reinicia os containers**; as migrações do banco rodam sozinhas quando a API sobe;
5. espera a API responder. **Se ela não subir, volta sozinho para a versão anterior.**

O banco, os anexos e os backups ficam nos volumes do Docker e não são apagados. Os atendimentos ficam fora do ar
por 1 a 3 minutos durante a recompilação. Tudo fica registrado em `deploy/atualizacoes.log`.

| Comando | O que faz |
|---|---|
| `sh deploy/update.sh --verificar` | só diz se há versão nova (código de saída 10 = há) |
| `sh deploy/update.sh --sim` | atualiza sem perguntar |

**Sem versão nova do OmniDesk,** ele ainda procura imagens novas do sistema (banco, Redis, Caddy, Node), que trazem
correções de segurança. Se houver, faz o backup, reinicia só o que mudou e, se a API não voltar, desfaz sozinho.

**Atualização automática** (opcional), de madrugada. No Linux, `crontab -e`:

```
30 4 * * * cd /caminho/omnidesk && sh deploy/update.sh --sim
```

No **Windows** (Docker Desktop), rode os comandos pelo **Git Bash**. Para agendar, use o Agendador de Tarefas com
o programa `C:\Program Files\Git\bin\bash.exe` e os argumentos `-c "cd /c/caminho/omnidesk && sh deploy/update.sh --sim"`.

> Se a versão nova já tiver alterado o banco e a anterior não subir mais, restaure o backup feito antes da atualização:
> `sh deploy/restore.sh backups/antes-atualizacao_....dump` (no notebook) ou pelo rótulo do backup (produção).

## 9. PABX virtual (telefone)

Opcional. Liga uma linha de telefone (tronco SIP de uma operadora) ao OmniDesk: o cliente liga para o número da
empresa, ouve a URA, escolhe o setor e cai na fila; o atendente atende **no próprio navegador** (sem aparelho nem
programa instalado), com espera, transferência e gravação. Cada ligação vira um atendimento na caixa de entrada,
com a linha do tempo da chamada, a gravação e as notas do atendente.

```
Operadora (SIP, porta 5060 + áudio RTP) ──▶ Asterisk ◀── ARI (rede interna) ── API (filas, URA, gravações)
                                               ▲
            navegador do atendente ── wss://DOMINIO/sip (só rede da empresa / VPN, pelo Caddy)
```

O Asterisk só cuida do áudio. Quem decide para onde vai cada chamada (URA, fila por setor, prioridade, habilidade,
transbordo) é a API, com o estado no Redis. Assim dá para ter várias instâncias da API e vários Asterisk.

### O que pedir à operadora

Um **tronco SIP** (também chamado de "SIP trunk" ou "PABX IP"). Peça:

| Item | Exemplo |
|---|---|
| Servidor SIP (domínio ou IP) e porta | `sip.operadora.com.br`, 5060 |
| Usuário e senha SIP (se houver registro) | `1133334444` / `********` |
| Número(s) (DID) que vão chegar no tronco | `+55 11 3333-4444` |
| **IPs de onde ela manda sinalização e áudio** | para liberar no firewall |
| Codecs | G.711 (`alaw`/`ulaw`); evite os que exigem conversão |

Algumas operadoras não usam usuário/senha e autenticam pelo IP do servidor: nesse caso informe a elas o IP público
do servidor e desmarque *Registrar na operadora* no painel.

### Configurar e subir

No `.env`:

| Variável | Valor |
|---|---|
| `ARI_PASSWORD` | `openssl rand -hex 24` |
| `ARI_URL` | `http://172.31.255.1:8088` (rede interna entre a API e o Asterisk) |
| `ASTERISK_EXTERNAL_IP` | IP público do servidor, **se ele estiver atrás de NAT** (nuvem com IP privado, servidor na empresa atrás do roteador). Vazio se o IP público está na própria máquina |
| `RTP_START`, `RTP_END` | faixa UDP do áudio. Cada chamada usa até 4 portas (cliente + atendente); `10000-20000` sobra |
| `F2B_IGNORE_IPS` | IPs que nunca são bloqueados: os da operadora e o IP fixo da empresa, separados por espaço |
| `VOIP_SIP_TRUSTED_NETS` | redes internas que também podem falar SIP com o Asterisk. Padrão `127.0.0.0/8,172.16.0.0/12` (serve na instalação normal). Com Kamailio e sem preencher, o Asterisk aceita só o proxy |
| `VOIP_TRUNK_ALLOW` | só com mais de uma empresa na instalação: operadora/gateway em rede local, ou a mesma operadora em duas empresas |
| `VOIP_TRUNK_MAX_CALLS`, `VOIP_MAX_CALLS_PER_TENANT`, `VOIP_MAX_CALLS` | teto de chamadas recebidas ao mesmo tempo por linha (100), por empresa (1000) e no servidor (2000). O limite do canal, no painel, vale por cima do da linha |
| `VOIP_CALLS_PER_NUMBER` | ligações do mesmo número aceitas a cada 10 minutos (30) |
| `ASTERISK_TLS_VERIFY` | `yes` (padrão): confere o certificado da operadora no SIP sobre TLS. `no` só se ela usar certificado próprio |

```sh
omni --profile voz up -d --build
```

Em produção o Asterisk usa a rede do próprio servidor (`network_mode: host`) para o áudio não passar por NAT do
Docker. A interface de controle (ARI) escuta só em `172.31.255.1`, uma rede interna que só a API alcança.

### A linha não registra ou não liga

Em **Telefonia (PABX)**, cada linha mostra a situação dela na operadora:

| Mensagem | O que fazer |
|---|---|
| Registrada na operadora / A operadora responde | Tudo certo. |
| A operadora recusou o registro | Usuário ou senha SIP errados (salvar a correção já tenta de novo), ou conta desativada na operadora (tenta de novo em até 10 minutos). |
| A operadora não responde | Endereço, porta, transporte ou firewall. Com TLS, o certificado dela precisa ser válido. |
| Falta o usuário ou a senha SIP / O endereço não foi encontrado | Erro de preenchimento da linha. |

A mesma caixa mostra quando chegou a última ligação, a última saída que falhou (com o motivo que a operadora deu) e a
última chamada que a central recusou (teto de chamadas, por exemplo). O registro vem das métricas internas do Asterisk
(mesma porta e senha da ARI, nunca expostas na internet): ao atualizar de uma versão anterior, reconstrua o container
com `omni --profile voz up -d --build`.

### Cifrar o áudio (recomendado)

O tronco padrão é UDP com áudio aberto: quem estiver no caminho consegue ouvir e ver as teclas digitadas. Se a
operadora oferecer, use no canal o transporte **TLS** com **áudio cifrado (SRTP)**. Sabendo a faixa de IPs de onde
vem o áudio dela, libere o RTP no firewall só para essa faixa e para as redes dos atendentes.

### Firewall

```sh
# Sinalização: só a operadora (troque pelos IPs que ela informar). Com SIP sobre TLS, a porta é 5061/tcp.
ufw allow from 200.0.0.10 to any port 5060 proto udp
ufw allow from 200.0.0.10 to any port 5061 proto tcp
# Áudio das chamadas
ufw allow 10000:20000/udp
# Controle do Asterisk pela API (rede interna do Docker)
ufw allow in on omni-voip to 172.31.255.1 port 8088 proto tcp
```

- **Nunca** abra a porta 5060 para a internet toda: há robôs tentando usar PABX alheio para ligações pagas o tempo todo.
  O OmniDesk só aceita chamadas que chegam pelos troncos cadastrados e o Asterisk não faz ligações para fora, mas o
  firewall é a primeira barreira.
- Servidor atrás de roteador: encaminhe 5060/udp e a faixa RTP para o servidor e preencha `ASTERISK_EXTERNAL_IP`.

### Segurança da linha

O firewall é a primeira barreira; o OmniDesk tem mais quatro, para o caso de a porta ficar aberta por engano:

- **Só operadora cadastrada fala com o Asterisk.** A API gera uma lista de acesso (ACL do PJSIP) com os IPs do
  servidor da operadora (o domínio é resolvido) mais os de *IPs da operadora* no painel. Qualquer outro IP
  é recusado antes de o Asterisk olhar usuário e senha.
- **Bloqueio automático (fail2ban)**, no perfil `voz`: lê o log de segurança do Asterisk e bloqueia no firewall do
  servidor quem insiste (5 tentativas em 10 minutos = 24 horas; reincidente fica mais tempo, até 30 dias). Coloque
  em `F2B_IGNORE_IPS` os IPs da operadora e da empresa. Ver bloqueados: `omni exec fail2ban fail2ban-client status omnidesk-asterisk`.
  Desbloquear: `omni exec fail2ban fail2ban-client set omnidesk-asterisk unbanip 1.2.3.4`.
- **SIP sobre TLS e áudio criptografado (SRTP)**: no painel, *Transporte: TLS* e *Áudio criptografado (SRTP)*. O
  certificado da operadora é conferido (`ASTERISK_TLS_VERIFY`). O certificado do nosso lado é gerado na primeira
  subida; para usar o seu, coloque `asterisk.crt` e `asterisk.key` no volume `voip_keys`.
- **Limite de linhas**: *Linhas (canais)* no painel (o número de canais contratados). Acima dele, a ligação de
  entrada recebe sinal de ocupado e a de saída não é feita, em vez de virar cobrança extra.

### Ligações de saída (clicar para ligar)

Desligadas até serem ligadas em *Configurações → Telefonia → Ligações de saída (botão Ligar)*. Com elas ligadas, o atendente clica
em **📞 Ligar** no atendimento (ou digita um número no telefone do painel, se *Digitar número livre* permitir): primeiro toca o
telefone do painel dele, que atende sozinho, e depois a central liga para o cliente pela operadora. A ligação é
gravada e fica no atendimento como as de entrada.

Proteção contra fraude (o que mais dá prejuízo num PABX), tudo conferido na API antes de discar:

| Regra | Padrão |
|---|---|
| Tipos de número | fixo e celular do Brasil, 0800/0300. **Internacional desligado** (libere por país em *Países liberados*); 0500/0900 sempre bloqueados; *Prefixos bloqueados* para o resto |
| *Digitar número livre* (sem ser o contato do atendimento) | só supervisores. Pode ser *ninguém* ou *todos* |
| *Por atendente/hora*, *Por dia (empresa)*, *Ao mesmo tempo* | 60, 2000 e 10 (ajuste para o seu volume; mais baixo = menos prejuízo se uma senha vazar) |
| Só no horário de atendimento | não (pode ligar) |
| *Formato que a operadora espera* | DDD + número (`51999998888`); também `0` + DDD, com *Código da operadora (CSP)* ou `+55`. Pergunte à operadora |

Ligações recusadas por regra ficam no registro de auditoria (`voice.outbound_blocked`).

**Linha reserva:** com duas linhas cadastradas, cada uma pode apontar a outra em *Linha reserva*. Se a operadora
falhar antes de o cliente atender (fora do ar, congestionada ou erro 5xx), a ligação sai pela reserva, uma vez só,
com o número e o formato dela. Ocupado, não atendeu e número inexistente não acionam a reserva. O atendimento e a
auditoria (`voice.outbound_backup`) registram quando isso acontece.

### Número de saída de cada ramal

O número que o cliente vê quando a empresa liga. Sem configurar nada, quem decide é a operadora (como antes).

1. Na linha, *Editar → Ligações de saída → Números de saída*: um por linha, **do jeito que a operadora pede** (com ou sem
   o 55), e um nome depois da vírgula (`5133330002, Cobrança`). Escolha o *Número padrão*.
2. Em *Ramais e número de saída*, escolha o número de cada ramal, ou marque vários e use *Aplicar a todos*. O mesmo
   número pode servir a quantos ramais você quiser. A escolha vale para o navegador e para o telefone de mesa ou ATA.

- Se o ramal usa um número de uma linha, as ligações dele saem por essa linha. *Automático* usa o padrão da linha.
- Se a linha principal falhar e a ligação sair pela reserva, vai o número padrão da reserva.
- **Só vale número que é seu nessa operadora.** Ela confere e pode trocar o número ou recusar a ligação.
- O cliente continua vendo outro número? Troque *Como a operadora lê o número*: *ao lado da conta* manda o número no
  cabeçalho `P-Asserted-Identity` e mantém a conta no `From` (o mais comum); *no lugar da conta* manda o número no `From`.
  Se nenhum dos dois resolver, pergunte à operadora qual cabeçalho ela lê.
- O número que apareceu em cada ligação fica no histórico; trocar o número de um ramal fica na auditoria.

### Telefone de mesa ou ATA

O atendente pode receber as ligações num telefone IP (Grandstream, Yealink, Intelbras etc.) ou num telefone comum
ligado a um ATA, em vez do navegador. A fila, a URA, a gravação e o painel continuam iguais.

1. No `.env` do servidor, informe a rede dos aparelhos e o IP do servidor nessa rede, e rode `omni up -d`:
   ```sh
   VOIP_DEVICE_NETS=192.168.0.0/24
   VOIP_DEVICE_HOST=192.168.0.10
   ```
   Rede local pode ser uma faixa ampla; endereço público só `/24` ou menor. Sem essa variável o recurso fica desligado.
2. Libere a porta SIP para essa rede: `ufw allow from 192.168.0.0/24 to any port 5060 proto udp` (o áudio usa a mesma
   faixa UDP que já está aberta).
3. O atendente abre o telefone do painel → aba **Áudio** → **Configurar um aparelho**. Aparecem servidor, usuário e
   senha (a senha só aparece nessa hora). No aparelho: conta SIP, transporte **UDP**, porta 5060, áudio G.711 ou G.722;
   use o usuário também como "ID de autenticação".
4. Quando o painel mostrar **Aparelho conectado**, escolha **Telefone de mesa** e clique em *Entrar no telefone*.

No aparelho chegam as ligações da fila, as transferências e os retornos; o botão **Ligar** do painel toca o aparelho e,
quando o atendente atende, a central chama o cliente. Espera e transferência são pelo painel.

**Discar no teclado do aparelho:** ramais (1001, 1002...) e números de fora, com o número de saída do ramal. O número vai
para a central, nunca direto para a operadora, e passa pelas **mesmas regras** do botão *Ligar* (tipos de número, limites,
horário, gravação com aviso). Para isso:

- *Digitar número livre* precisa permitir: o padrão é **só supervisores**; escolha *Todos* para os atendentes discarem.
- Com o *DDD local* preenchido na linha, vale discar sem DDD e também com `0` na frente, para quem está acostumado a
  "pegar linha". `00` + país para o exterior, se a linha liberar.
- Números curtos (190, 192, 193 e outros de até 7 dígitos) **não saem pelo aparelho**. Tenha outro telefone para emergência.
- Ligação recusada dá sinal de ocupado no aparelho, e o motivo aparece no telefone do painel.

**Onde está cada aparelho:** a central descobre o endereço IP sozinha quando o aparelho registra; ninguém digita. A lista
fica em *Telefonia → Ramais e número de saída*. Se o ramal aparece de outro endereço, o administrador vê um aviso e
escolhe:

- *Está certo*: o endereço novo passa a ser o habitual (o normal quando o roteador troca o IP).
- *Travar neste aparelho* (opcional, desligado de fábrica): o ramal só funciona vindo daquele endereço, mesmo que alguém
  descubra a senha. **Reserve o IP do aparelho no roteador (DHCP) antes de travar**; senão ele para de funcionar quando o
  endereço mudar. *Destravar* desfaz.

A central não usa o MAC: ele não chega até o servidor quando há um roteador no meio e qualquer programa consegue copiá-lo.

- Trocar a senha do atendente pelo administrador, ou desativá-lo, cancela o acesso do aparelho.
- Aparelho com a senha antiga fica tentando sozinho. Por isso as redes locais de `VOIP_DEVICE_NETS` não são bloqueadas
  pelo fail2ban (as senhas são sorteadas pela central, com 24 caracteres). Faixa pública continua sujeita ao bloqueio até
  o aparelho registrar a primeira vez; para destravar:
  `omni exec fail2ban fail2ban-client set omnidesk-asterisk unbanip 203.0.113.50`.
- O SIP desses aparelhos vai sem cifra: use só na rede da empresa ou por VPN.
- Precisa da instalação de produção (o Asterisk na rede do servidor). Com Kamailio na frente, o recurso ainda não existe.

### Relatórios

*Telefone → Relatórios*: chamadas por dia, por hora, por setor e por atendente no período escolhido (até 1 ano),
nível de serviço, abandono, espera e conversa médias, entrada e saída. *Baixar planilha* gera um CSV (abre no Excel).
O nível de serviço usa a *Meta de atendimento* de cada linha (padrão 20 segundos).

### Tamanho das gravações

Toda gravação nova é guardada **compactada em Opus**, o mesmo som das mensagens de voz do WhatsApp: cerca de 0,1 MB por
minuto, 9 vezes menos que o WAV que sai do Asterisk. Para ter uma ideia, 300 atendentes falando 8 horas sem parar passam de
uns 138 GB para uns 15 GB por dia.

- A compactação roda fora do atendimento, em segundo plano. Antes de apagar o original do Asterisk, o sistema abre o arquivo
  pronto e confere duração e volume, segundo a segundo. Se algo não bate, ou se há gravação demais na fila, **guarda o WAV**.
- As gravações **que já existem não são tocadas**: continuam em WAV e tocam como antes.
- Toca em Chrome, Edge, Firefox e Android. No iPhone e no Mac, precisa do Safari 18.4 ou mais novo.
- Transcrição: os serviços na nuvem recebem o arquivo compactado; o servidor local recebe WAV, porque alguns só leem isso.
- Quer guardar em WAV? `RECORDING_FORMAT=wav` no `.env`.

### Gravações em armazenamento externo e prazo de guarda

Mesmo compactadas, gravações ocupam disco. Para mandá-las a um armazenamento compatível com S3 (AWS S3, Backblaze B2, Wasabi,
MinIO...), preencha no `.env`:

| Variável | Exemplo |
|---|---|
| `MEDIA_S3_ENDPOINT` | `https://s3.us-east-005.backblazeb2.com` (vazio = AWS na região abaixo) |
| `MEDIA_S3_REGION` | `us-east-005` |
| `MEDIA_S3_BUCKET` | `omnidesk-gravacoes` (crie o bucket **privado**) |
| `MEDIA_S3_ACCESS_KEY`, `MEDIA_S3_SECRET_KEY` | chave com permissão só nesse bucket (ler, gravar e apagar) |
| `MEDIA_S3_SCOPE` | `recordings` (padrão, só gravações) ou `all` (todos os anexos) |

Os arquivos saem **cifrados** do servidor (a mesma chave dos anexos, seção 6): quem tiver acesso ao bucket não ouve
nada. Gravações antigas continuam no disco e funcionam normalmente. Faça backup do bucket do lado do provedor
(versionamento ou replicação): o backup do OmniDesk (seção 5) não copia o que está no S3.

**Prazo de guarda (LGPD):** em cada linha, *Guardar gravações por (dias)*. Uma vez por hora a central apaga o
áudio vencido (no disco ou no S3); o atendimento fica com a anotação "Gravação apagada" e o registro de auditoria
`voice.recordings_purged`. Vazio ou 0 = guarda para sempre.

### No painel

1. **Configurações → Telefonia (PABX)** → *+ Linha de telefone*: servidor, usuário e senha da operadora, menu da URA
   (tecla → fila, com prioridade), fila padrão, quem passa na frente, tempos e gravação.
2. Envie os áudios (saudação, aviso, menu, espera, fora do horário, sem atendimento): ver *Áudios gravados* abaixo.
3. Em *Habilidade por setor*, dê notas de 1 a 10: com várias pessoas livres, a chamada vai para a de maior nota.
4. Cada atendente clica em **Entrar no telefone** na barra lateral (o navegador pede o microfone). Use fone com
   microfone. Pausas têm motivo; quem não atende ou recusa uma chamada é pausado sozinho e a chamada vai para o próximo.
5. Supervisores acompanham em **Telefone**: filas, quem está livre, chamadas em curso, nível de serviço do dia.

O horário de atendimento (*Configurações → Horário de atendimento*) vale para o telefone: fora dele toca o áudio
*fora do horário* e a chamada encerra.

**Aviso de gravação (obrigatório):** quando a linha grava, o cliente ouve *"Informamos que esta ligação é gravada"*
antes de a chamada tocar em um atendente; na ligação de saída, assim que atende. Não precisa enviar nada: há um áudio
padrão. Para usar a sua voz, envie *Aviso de gravação* em *Áudios gravados*. Se a sua saudação já dizia que a ligação
é gravada, **tire a frase de lá**, senão o cliente ouve duas vezes. Se o aviso não puder ser tocado, a chamada segue
**sem gravação**. Ligações entre ramais (colegas) não tocam o aviso. A *ligação com código de acesso* também não: quem
liga é o robô que dita o código, e o áudio some em 1 hora.

**Gravações e LGPD:** as gravações ficam cifradas como os anexos (seção 6), saem do Asterisk assim que são copiadas e
só aparecem para quem vê o atendimento.

**Atendentes fora da empresa:** o telefone do painel segue a mesma regra do painel (rede da empresa ou VPN). Pela
VPN funciona sem nada a mais. Se o áudio não passar (atendente atrás de NAT restrito), configure um servidor TURN em
`VOIP_ICE_SERVERS`, ex.: `[{"urls":"turn:turn.suaempresa.com.br:3478","username":"u","credential":"s"}]`.

### Áudios gravados (URA dublada e avisos)

Envie o **.wav como saiu da gravação** (locutor, estúdio ou celular; mono ou estéreo; qualquer taxa; até 30 MB e
10 minutos). A central converte para o formato de telefone (8 kHz mono 16 bits) e você pode ouvir o resultado na
própria tela. MP3 precisa ser salvo como WAV antes.

- **Aviso de gravação**: toca sempre que a linha grava (depois da saudação e do aviso); sem arquivo, vale o padrão.
- **Aviso**: toca logo depois da saudação (ex.: "Estamos com instabilidade em tal bairro"). Envie para ligar,
  remova para desligar; não precisa reiniciar nada.
- **Por fila**: cada fila pode ter o seu aviso de entrada e a sua espera (no lugar da espera da linha).
- **Posição na fila**: grave frases completas ("Você é o segundo da fila"), de 1 a 10 e uma para "mais de dez". Sem
  a frase daquela posição, nada é anunciado (o Asterisk não traz números em português).
- **Retorno**: *oferta de retorno* ("tecle 1...") e *confirmação*.

### Filas, transbordo e retorno

Todo setor tem a sua fila principal; em *Filas* crie outras (VIP, plantão, retenção) e aponte as teclas da URA para
elas. Cada fila tem a sua forma de distribuir (habilidade, livre há mais tempo, rodízio, menos chamadas, toca em
todos), membros próprios com **titular e reserva** e escala por dia/horário, tempos e limite de espera, horário
próprio e regras de **transbordo** (tempo esgotado, fila cheia, ninguém no telefone, fora do horário). Uma chamada
nunca volta para uma fila por onde já passou.

Com *Oferecer retorno*, quem está esperando tecla 1, desliga e a central liga de volta quando houver atendente
(até 3 tentativas, a cada 10 min; `VOIP_CALLBACK_RETRY_MS` muda o intervalo). Exige **ligações de saída** ligadas na
linha e respeita os mesmos limites e bloqueios. Os pedidos aparecem em *Telefone*, onde o supervisor pode cancelar.

### Indicadores, pesquisa e relatório por e-mail

*Telefone → Relatórios* traz, além do volume por dia/hora/setor/atendente: cada **fila** com o seu nível de serviço
e a meta dela, faixas de espera (atendidas × abandonadas), mapa de calor dia × hora, **ocupação e utilização** de cada
atendente, TMA e TMO, **pausas por motivo**, resolução no primeiro contato, satisfação, **qualidade do áudio** (atraso,
variação, perda e MOS estimado), ASR/NER e pico de chamadas por linha, motivos de encerramento e DDD. *Imprimir /
salvar PDF* gera o documento pelo próprio navegador. Os indicadores por fila e por atendente começam a contar a partir
da versão que os registra: períodos anteriores aparecem só com os totais.

- **Pesquisa ao fim da ligação:** ligue na fila e envie o áudio *pesquisa* (e, se quiser, *pesquisa_obrigado*) na
  linha. Quando o atendente desliga, o cliente tecla de 1 a 5; a nota entra na satisfação da conversa. Se quem desliga
  primeiro é o cliente, não há pesquisa.
- **Por e-mail:** o administrador escolhe frequência (dia, semana ou mês), hora, destinos (até 10) e um canal de
  e-mail já cadastrado. Vai o resumo no texto e a planilha anexa.
- **Qualidade do áudio:** é medida no trecho entre a central e a operadora. Não enxerga o trecho entre a central e o
  navegador do atendente.

### Receber um código por ligação (WhatsApp, banco etc.)

Na verificação por voz, quem liga é um robô que fala o código logo que a ligação é atendida: se cair na URA ou na IA, o
código se perde. O administrador abre **Receber código por ligação** (no telefone flutuante ou na tela Telefone),
escolhe a linha e o prazo (2 a 15 minutos) e só então pede o código. A **próxima** ligação daquela linha:

- não passa por URA, IA, fila nem horário de atendimento, e não vira atendimento nem histórico;
- toca no ramal do administrador que pediu; sem ramal conectado, ou sem atender em 20 segundos, a central atende e
  grava (até 90 segundos);
- fica para ouvir ali mesmo por **1 hora** e depois é apagada (o áudio fica só na memória: não entra em backup nem no
  armazenamento de gravações).

As ligações seguintes voltam ao atendimento normal. Quem tem esse código consegue entrar na conta que está sendo
verificada: por isso a permissão **Receber ligação com código de acesso** é só do administrador (libere com cuidado) e
cada pedido, ligação e reprodução fica na auditoria. Verificações que exigem teclar um número só funcionam atendendo no
ramal.

### Painel ao vivo e monitoria

**Telefone → Painel ao vivo** mostra, por fila, quem está esperando, há quanto tempo, quantos atendentes estão livres,
ocupados ou em pausa e o nível de serviço de hoje, com botão de tela cheia para deixar numa TV. Os alertas aparecem
quando há gente esperando e ninguém no telefone, quando a espera passa do limite da fila (“Alertar no painel com espera
de”) ou quando o nível de serviço cai abaixo da meta; o aviso sonoro é opcional.

Quem tem a permissão **Monitorar ligações** (supervisor e administrador, por padrão) pode:

- **Ouvir** uma ligação sem ser ouvido, **Sussurrar** (só o atendente escuta) ou **Entrar** na conversa. O telefone do
  painel do supervisor toca e atende sozinho; ele não precisa estar em nenhuma fila.
- **Mover** para outra fila uma ligação que está esperando.

Cada escuta, troca de modo e mudança de fila fica na auditoria. A empresa deve informar os atendentes (e, quando for o
caso, os clientes) de que as ligações podem ser monitoradas: isso é exigência da LGPD, não opção.

### Capacidade e crescimento

**Meça no seu servidor.** `sh tests/carga.sh` monta um ambiente separado (não toca na instalação), enche o banco com 200 mil
atendimentos, simula atendentes e clientes em degraus até o limite, repete com o backup rodando e grava os gráficos em
`tests/carga/saida/relatorio.html`. Ele usa todo o processador: rode num servidor igual ao de produção, fora do horário de uso.

Medido em 4 vCPUs com o simulador na mesma máquina, cada atendente com 4 conversas ao mesmo tempo e uma mensagem do cliente
a cada 30 s em cada uma (ritmo bem acima do comum). O tempo é o de enviar uma resposta em 95% das vezes:

| Atendentes de chat | 1 motor (instância da API) | 3 motores |
|---|---|---|
| 160 | 83 ms | |
| 300 | 276 ms | 128 ms |
| 450 | passou do limite | 173 ms |
| 600 | | passou do limite: os 4 núcleos cheios |

Com 3 motores, 200 atendentes de chat, 250 no telefone (248 ligações ao mesmo tempo) e o backup rodando, tudo na mesma
máquina: 139 ms, nenhum erro, e todas as ligações atendidas e gravadas (Asterisk simulado).

**Motores automáticos.** Cada motor usa cerca de um núcleo, então um só não aproveita um servidor de vários. O sistema cuida
disso sozinho:

- **Começa com três** em servidor de 4 a 8 núcleos, com quatro nos maiores e com um nos menores. Com 4 núcleos, três já é
  o máximo: ficam sempre ligados. Parado, um motor usa cerca de 100 MB de memória e quase nada de processador.
- **Liga mais um** quando a ocupação média dos motores passa de 70% por 2 minutos. Se passar de 85% por 10 segundos (todo
  mundo entrando junto no começo do turno), dobra a quantidade de uma vez, até onde houver núcleo parado e memória.
- **Desliga um** depois de 30 minutos em que o movimento caberia folgado nos outros. Nunca o que comanda as ligações. As
  telas dos atendentes que estavam nele reconectam sozinhas em segundos, aos poucos.
- **Repõe** o motor que parar por defeito, com os outros atendendo.
- **O máximo sai do tamanho do servidor**, deixando núcleo para o banco e para o Asterisk: 4 núcleos = 3 motores,
  8 núcleos = 6, e nunca mais de 8. Com 1 ou 2 núcleos, ou pouca memória, fica em um.
- **Quando já não adianta** (todos cheios, processador do servidor no limite ou falta de memória), avisa no menu de quem
  administra o servidor: *hora de aumentar o servidor*. Motor novo não cria processador; só usa o que está sobrando.

Medido numa máquina de 4 núcleos com tudo nela, no começo do turno: 200 atendentes de chat entrando em 20 segundos, 250 no
telefone com 4 ligações novas por segundo, e o backup rodando. É o p95, na rodada do meio de três:

| | Resposta no chat | Ramal tocar |
|---|---|---|
| Começando com 1 motor | 860 ms (pior rodada: 4 s) | 0,7 s (pior: 2,5 s) |
| 3 motores sempre ligados | 142 ms | 0,25 s |
| E mais: senha em prioridade menor e compactador de áudio pronto na memória | 97 ms | 0,13 s |

Acompanhe em *Configurações → Servidor*: motores ligados, quanto cada um trabalha e as últimas mudanças. Quem vê: as contas
de `PLATFORM_ADMIN_EMAILS` (ou `BACKUP_ADMIN_EMAILS`); sem nenhuma, os administradores da primeira empresa cadastrada.

Para mandar na quantidade, no `.env`: `API_ENGINES_MAX=1` deixa um só; `API_ENGINES_MIN=1` deixa descer até um em
horário calmo; mínimo e máximo iguais deixam a quantidade fixa.

O modo antigo, com um contêiner por motor (`API_INSTANCES`, `API_PORTS`, `API_UPSTREAMS`), continua funcionando e desliga o
automático. Para passar ao automático, esvazie as três variáveis e rode `omni up -d`.

**Áudio de verdade** (Asterisk 20 com ligações SIP dos dois lados, G.711, ponte e gravação, na mesma máquina): 80 ligações
usaram 0,7 núcleo, 160 usaram 1,2 e 320 usaram 2, sem perder pacotes. Atendente no navegador usa WebRTC, que é cifrado e
custa mais; isso não foi medido.

Só a telefonia, medida com o teste de carga do repositório (`tests/voz-carga.mjs`, Asterisk simulado, 1 instância da API, 1 Postgres,
1 Redis e o próprio teste, todos na mesma máquina de 4 vCPUs): **3.000 chamadas a 30 por segundo, 300 atendentes, 262 ligações simultâneas,
todas atendidas e gravadas**, sem chamada oferecida duas vezes nem atendente com duas ligações. Espera na fila até
atender: p50 0,3 s, p95 0,5 s. Tempo para a fila tocar o ramal quando um atendente fica livre: p50 13 ms, p95 39 ms.

Relatórios, medidos com 1 milhão de ligações num ano na mesma máquina: hoje e 7 dias em até 0,1 s, 30 dias em 0,4 s,
90 dias em 1,6 s e o ano inteiro em 4 s.

Para ir além de um servidor:

1. **Mais motores** (acima). Um deles recebe os eventos do Asterisk (eleição no Redis; se cair,
   outro assume em até 15 s); a distribuição usa trava no Redis, então dois motores nunca oferecem a mesma chamada.
2. **Mais servidores Asterisk**: `ARI_URL=http://asterisk1:8088,http://asterisk2:8088`. Cada chamada fica no
   Asterisk por onde entrou.
3. **Kamailio na frente** (o desenho de call center grande), abaixo.

### Kamailio na frente dos Asterisk

Com o Kamailio (`deploy/kamailio`), a operadora e os navegadores falam só com ele:

```
Operadora ──SIP──▶ Kamailio ──▶ Asterisk 1, 2, 3... (rodízio; se um cair, vai para o próximo)
                      ▲  │
navegadores ──wss──▶ Caddy (ramais registram no Kamailio; qualquer Asterisk liga para qualquer atendente)
O áudio vai direto entre operadora/navegador e o Asterisk da chamada.
```

- A operadora vê **um IP só** (entrada, saída e registro), mesmo com vários Asterisk.
- O Kamailio põe o IP real de quem ligou no cabeçalho `X-OmniDesk-Src` (apagando qualquer um que venha de fora) e o
  Asterisk reconhece a operadora por ele; quem não é operadora cadastrada continua recusado. IP que tem 5 chamadas
  recusadas em 10 minutos, manda pedidos demais (`KAMAILIO_PIKE_DENSITY` a cada 2 s, padrão 30) ou se apresenta
  como robô de varredura fica bloqueado no próprio Kamailio.
- Os ramais usam uma **senha temporária** assinada pela API (vale 12 horas; o painel troca sozinho antes de vencer).
  O Kamailio confere sem consultar a API e só aceita WebSocket vindo do Caddy.

No mesmo servidor do Asterisk, no `.env`:

```sh
VOIP_SIP_PROXY=127.0.0.1                 # a API gera a configuração do Asterisk para falar com o Kamailio
VOIP_KAMAILIO_SECRET=...                 # openssl rand -hex 24 (o mesmo vale para o Kamailio)
ASTERISK_SIP_PORT=5080                   # o Kamailio fica com a 5060/5061
KAMAILIO_PUBLIC_IP=203.0.113.10          # IP público do servidor (o que a operadora usa)
KAMAILIO_ASTERISK_NODES=127.0.0.1:5080   # vários: 127.0.0.1:5080,10.0.0.12,10.0.0.13
VOIP_SIP_WS_UPSTREAM=172.31.255.1:8080   # o Caddy entrega o WebSocket dos ramais ao Kamailio
F2B_IGNORE_IPS="... 127.0.0.1"           # tudo chega ao Asterisk pelo Kamailio: nunca bloqueie o IP dele
```

```sh
omni --profile voz --profile kamailio up -d
```

SIP sobre TLS com a operadora: coloque `kamailio.crt` e `kamailio.key` em `deploy/kamailio/tls` (o certificado da
operadora é conferido conforme `ASTERISK_TLS_VERIFY`). Entre o Asterisk e o Kamailio a sinalização é UDP na rede
interna; o áudio criptografado (SRTP) continua de ponta a ponta com a operadora.

Asterisk em outros servidores: `ARI_URL` com todos eles; em cada um, o firewall aceita SIP só do Kamailio e o
`VOIP_SIP_TRUSTED_NETS` da API inclui o IP do Kamailio se ele não estiver numa rede privada. O áudio de cada
Asterisk precisa estar acessível para a operadora e para os navegadores (IP público ou VPN); o `rtpengine`, para
esconder os Asterisk atrás do Kamailio também no áudio, não vem configurado.

Testado com Kamailio 5.5 e Asterisk 22 reais: ramal registrando por WebSocket, chamada de entrada da operadora
chegando ao atendente, clicar para ligar saindo pela operadora (com gravação), registro na operadora pelo
Kamailio e bloqueio de quem finge ser operadora. O SIP sobre TLS entre Kamailio e operadora não foi testado com
uma operadora real.

## 10. Empresas clientes (vender o OmniDesk para outras empresas)

Cada cliente é uma empresa separada no mesmo servidor, com dados isolados. Quem administra a plataforma (e-mail em
`PLATFORM_ADMIN_EMAILS`, ou em `BACKUP_ADMIN_EMAILS` se o primeiro estiver vazio, com perfil administrador na primeira
empresa cadastrada, a sua) vê em *Configurações > Empresas clientes*:

- **Nova empresa:** nome da empresa, nome e e-mail do administrador. A senha provisória aparece **uma única vez**:
  passe por um canal seguro e peça para ele trocar a senha e ativar o 2FA no primeiro acesso.
- **Uso de cada cliente:** usuários, canais, conversas e mensagens (recebidas e enviadas) no período escolhido,
  espaço dos arquivos, consumo de IA no mês e a data da última mensagem. Serve de base para a cobrança.
- **Suspender** (com motivo opcional, que só você vê): a equipe do cliente sai do painel na hora e não consegue entrar,
  o chat do site some, mensagens novas de qualquer canal **não entram** e nada sai para os clientes dela, o telefone
  sai da central (sem receber nem ligar), campanhas param e as chaves de API deixam de valer. Os webhooks respondem
  normalmente para a operadora do canal não insistir; a caixa de e-mail não é lida e fica para depois. Nada é apagado.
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
