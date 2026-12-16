#!/usr/bin/env bash
# Roda todos os testes de ponta a ponta com banco limpo (usado no GitHub Actions; funciona localmente também).
# Requer: Postgres e Redis rodando, API compilada (apps/api/dist) e DATABASE_URL apontando para um banco
# descartável. O usuário do banco precisa poder criar bancos (CREATEDB).
set -euo pipefail
ROOT="$(cd "$(dirname "$0")/.." && pwd)"
: "${DATABASE_URL:?defina DATABASE_URL (banco descartável: será apagado)}"
DB="${DATABASE_URL##*/}"; ADMIN_URL="${DATABASE_URL%/*}/postgres"
export DB_SYNC=false ALLOW_SIGNUP=true FLOW_HTTP_ALLOWED_HOSTS=localhost AI_ALLOWED_PRIVATE_HOSTS=localhost \
  WHATSAPP_GRAPH_URL=http://localhost:4010 ANTHROPIC_BASE_URL=http://localhost:4010 \
  META_APP_ID=meta-app-teste META_APP_SECRET=meta-secret-teste META_SIGNUP_CONFIG_ID=cfg-teste \
  META_WEBHOOK_VERIFY_TOKEN=verifica-app-teste
export MEDIA_DIR="${MEDIA_DIR:-$(mktemp -d)}"
# Logs da API em arquivo e pasta de backups (o teste de backup confere os dois)
export LOG_DIR="${LOG_DIR:-$(mktemp -d)}" BACKUP_DIR="${BACKUP_DIR:-$(mktemp -d)}"
LOG="${API_LOG:-$(mktemp)}"
API_PID=""

stop_api() { [ -n "$API_PID" ] && kill "$API_PID" 2>/dev/null && wait "$API_PID" 2>/dev/null || true; API_PID=""; }
trap stop_api EXIT

fresh() {
  stop_api
  psql "$ADMIN_URL" -qc "DROP DATABASE IF EXISTS \"$DB\"" -c "CREATE DATABASE \"$DB\""
  redis-cli -u "${REDIS_URL:-redis://localhost:6379}" flushall >/dev/null
  (cd "$ROOT/apps/api" && exec node dist/main.js >>"$LOG" 2>&1) & API_PID=$!
  for _ in $(seq 60); do kill -0 "$API_PID" 2>/dev/null || break; curl -sf localhost:3001/api/health >/dev/null && break; sleep 1; done
  kill -0 "$API_PID" 2>/dev/null || { echo "API encerrou ao subir:"; tail -40 "$LOG"; exit 1; }
  curl -sf localhost:3001/api/health >/dev/null || { echo "API não subiu:"; tail -40 "$LOG"; exit 1; }
  (cd "$ROOT/apps/api" && node dist/seed.js >/dev/null)
}

cd "$ROOT/tests"
fresh
node fluxo-atendimento.test.mjs
node seguranca.test.mjs
# Administrador da plataforma por e-mail (protege a conta dele de outros admins da mesma empresa)
export PLATFORM_ADMIN_EMAILS=admin@teste.invalid
fresh
node fase2.test.mjs
node fase3.test.mjs
node cripto.test.mjs
node backup.test.mjs
node --disable-warning=MODULE_TYPELESS_PACKAGE_JSON notificacoes.test.mjs
node whatsapp-conexao.test.mjs
node endurecimento.test.mjs
node plataforma.test.mjs
# Painel restrito à rede da empresa / VPN
export PANEL_ALLOWED_NETWORKS="10.99.0.0/16 fd99::/16"
# Acesso remoto pela VPN (ex.: Tailscale) só para contas liberadas e com 2FA
export PANEL_REMOTE_NETWORKS="100.64.0.0/10 fd7a:115c:a1e0::/48"
fresh
node rede.test.mjs
node acesso-remoto.test.mjs
echo "Todos os testes de ponta a ponta passaram."
