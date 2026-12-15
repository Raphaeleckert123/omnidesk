# Colocando o OmniDesk em produção

Guia para um servidor Linux (VPS) com Docker. Tudo roda em containers e só as portas 80 e 443 ficam abertas.

```
Internet ──HTTPS──▶ Caddy ──▶ painel (Next.js)
                        └──▶ API ──▶ Postgres, Redis
                                     backup diário ──▶ ./backups
```

## 1. Antes de começar

- Um servidor com Docker e Docker Compose **2.24 ou mais novo** (`docker compose version`).
- Um domínio (ex.: `atendimento.suaempresa.com.br`) com registro DNS **tipo A** apontando para o IP do servidor.
- Firewall liberando só **22 (SSH), 80 e 443**. Ex. no Ubuntu:
  ```sh
  ufw allow 22 && ufw allow 80 && ufw allow 443 && ufw enable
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

## 4. Backup

- O serviço `backup` faz, todo dia às `BACKUP_HOUR` horas, um dump do banco e um `.tar.gz` dos anexos em `./backups`, guardando `BACKUP_KEEP_DAYS` dias.
- Backup manual agora: `omni exec backup sh /backup.sh now`
- **Copie a pasta `backups/` para fora do servidor** (outro servidor, Google Drive com `rclone`, S3...). Backup que fica só no mesmo disco não protege contra perda do servidor.
- **Teste a restauração** pelo menos uma vez:
  ```sh
  sh deploy/restore.sh backups/omni_AAAA-MM-DD_HHMM.dump backups/media_AAAA-MM-DD_HHMM.tar.gz
  ```

## 5. Monitoramento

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

## 6. Atualizar

```sh
git pull
omni up -d --build
```

As migrações do banco rodam sozinhas quando a API sobe. Faça um backup manual antes de atualizar.

## Por que assim (segurança)

- **Só o Caddy fica exposto.** API, painel, banco e Redis não têm porta aberta para a internet.
- **IP real do cliente:** o Caddy descarta o `X-Forwarded-For` enviado pelo navegador e coloca o IP verdadeiro da conexão, então ninguém foge dos limites de tentativa de login fingindo outro IP. Por isso **não exponha a API nem o painel diretamente** (sem o Caddy na frente).
- **HTTPS obrigatório:** o painel envia HSTS e Content-Security-Policy; o cookie de sessão é `Secure`.
