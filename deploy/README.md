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
| `DATA_ENCRYPTION_KEY` | `openssl rand -base64 32` — **guarde uma cópia fora do servidor**: sem ela, as chaves salvas no banco ficam ilegíveis |
| `DOMAIN` | `atendimento.suaempresa.com.br` |
| `ACME_EMAIL` | seu e-mail (avisos do certificado) |
| `ALLOW_SIGNUP` | deixe `false` (você cria os usuários pelo painel) |
| `PANEL_ALLOWED_NETWORKS` | quem pode abrir o painel; padrão `private_ranges` (rede local e VPN). Veja a seção 4 |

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
| + Tailscale | `private_ranges 100.64.0.0/10 fd7a:115c:a1e0::/48` |
| + uma filial com IP fixo | `private_ranges 203.0.113.10` |

**VPN para os funcionários** (escolha uma):
- **WireGuard** no próprio servidor (ex.: `wg-easy`): os funcionários recebem IPs `10.x`, já cobertos por `private_ranges`.
- **Tailscale**: instala nos computadores e no servidor, sem abrir portas; acrescente as faixas do Tailscale acima.

**Atenção, confira depois de subir:**
1. **Pelo 4G do celular (fora da rede)**, abra `https://SEU_DOMINIO/login`: tem que aparecer *"Acesso permitido apenas pela rede da empresa ou pela VPN"*.
   Se abrir o login, o seu roteador está trocando o IP de quem vem da internet por um IP interno (NAT com *masquerade* na entrada). Nesse caso, ajuste o roteador para encaminhar as portas sem trocar o IP de origem.
2. **Na rede local**, o domínio deve apontar para o **IP interno** do servidor (DNS local do roteador, Pi-hole, ou o arquivo `hosts`). Assim o tráfego não sai para a internet e volta.

## 5. Backup

- O serviço `backup` faz, todo dia às `BACKUP_HOUR` horas, um dump do banco e um `.tar.gz` dos anexos em `./backups`, guardando `BACKUP_KEEP_DAYS` dias.
- Backup manual agora: `omni exec backup sh /backup.sh now`
- **Copie a pasta `backups/` para fora do servidor** (outro servidor, Google Drive com `rclone`, S3...). Backup que fica só no mesmo disco não protege contra perda do servidor.
- **Teste a restauração** pelo menos uma vez:
  ```sh
  sh deploy/restore.sh backups/omni_AAAA-MM-DD_HHMM.dump backups/media_AAAA-MM-DD_HHMM.tar.gz
  ```

## 6. Monitoramento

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

## 7. Atualizar

```sh
git pull
omni up -d --build
```

As migrações do banco rodam sozinhas quando a API sobe. Faça um backup manual antes de atualizar.

## Por que assim (segurança)

- **Só o Caddy fica exposto**, em IPv4 e IPv6, com HTTP/1.1, HTTP/2 e HTTP/3. API e painel escutam só em `127.0.0.1`; banco e Redis ficam na rede interna do Docker.
- **Painel só na rede da empresa / VPN**, conferido no Caddy e na API (seção 4).
- **IPv6:** limites de tentativa contam a faixa /64 inteira do cliente (trocar de endereço dentro da própria faixa não ajuda o atacante), e a proteção contra acesso à rede interna (SSRF) reconhece endereços IPv4 escondidos em formatos IPv6 (mapeado, 6to4, NAT64).
- **IP real do cliente:** o Caddy descarta o `X-Forwarded-For` enviado pelo navegador e coloca o IP verdadeiro da conexão, então ninguém foge dos limites de tentativa de login fingindo outro IP. Por isso **não exponha a API nem o painel diretamente** (sem o Caddy na frente).
- **HTTPS obrigatório:** o painel envia HSTS e Content-Security-Policy; o cookie de sessão é `Secure`.
