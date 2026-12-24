#!/usr/bin/env bash
# Roda todos os testes de ponta a ponta com banco limpo (usado no GitHub Actions; funciona localmente também).
# Requer: Postgres e Redis rodando, API compilada (apps/api/dist) e DATABASE_URL apontando para um banco
# descartável. O usuário do banco precisa poder criar bancos (CREATEDB).
set -euo pipefail
ROOT="$(cd "$(dirname "$0")/.." && pwd)"
: "${DATABASE_URL:?defina DATABASE_URL (banco descartável: será apagado)}"
DB="${DATABASE_URL##*/}"; ADMIN_URL="${DATABASE_URL%/*}/postgres"
export DB_SYNC=false ALLOW_SIGNUP=true FLOW_HTTP_ALLOWED_HOSTS=localhost AI_ALLOWED_PRIVATE_HOSTS=localhost \
  META_APP_ID=meta-app-teste META_APP_SECRET=meta-secret-teste META_SIGNUP_CONFIG_ID=cfg-teste META_WEBHOOK_VERIFY_TOKEN=verifica-app-teste \
  WHATSAPP_GRAPH_URL=http://localhost:4010 ANTHROPIC_BASE_URL=http://localhost:4010 CAMPAIGN_TICK_MS=500 \
  WEBHOOK_TICK_MS=300 WEBHOOK_RETRY_MS=300,300,300,300,300 TELEGRAM_API_URL=http://localhost:4010 EMAIL_POLL_MS=1000 \
  SLA_TICK_MS=500 AI_BREAKER_TICK_MS=300 INCIDENT_TICK_MS=300 ABUSE_TARPIT_MS=50 AUTOMATION_TICK_MS=300 WA_CALL_RING_MS=1500 WA_CALL_TICK_MS=300 BACKUP_UPLOAD_TICK_MS=300 BACKUP_UPLOAD_RETRY_MS=300,300,300 BACKUP_UPLOAD_PART_BYTES=4096 BACKUP_CONTINUOUS_TICK_MS=300 BACKUP_CONTINUOUS_LIST_MS=1000
# Seed só para testes: senha aleatória a cada execução (não existe senha de demonstração no código) e código do primeiro acesso
export BACKUP_ADMIN_EMAILS=admin@teste.invalid EMAIL_ALLOWED_PRIVATE_HOSTS=localhost ALLOW_DEMO_SEED=true SEED_PASSWORD="Ci-$(openssl rand -hex 10)-Aa1" SETUP_CODE="ci-setup-$(openssl rand -hex 8)"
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
  [ "${1:-}" = noseed ] || (cd "$ROOT/apps/api" && node dist/seed.js >/dev/null)
}

cd "$ROOT/tests"
# Instalação nova (sem seed): primeiro acesso cria o administrador; sem login de demonstração
fresh noseed
node primeiro-acesso.test.mjs
fresh
node fluxo-atendimento.test.mjs
node seguranca.test.mjs
fresh
node fase2.test.mjs
node fase3.test.mjs
node cripto.test.mjs
node backup.test.mjs
node --disable-warning=MODULE_TYPELESS_PACKAGE_JSON notificacoes.test.mjs
fresh
node whatsapp-conexao.test.mjs
# Clientes, etiquetas e campanhas (disparos com a rotina rodando a cada 0,5 s)
fresh
node clientes-campanhas.test.mjs
# Pesquisa de satisfação e assistente de IA por canal
fresh
node csat-ia-canal.test.mjs
# Módulo de IA: transcrição de áudios, avaliação do atendente e melhoria de escrita
fresh
node ia-modulo.test.mjs
# LGPD: relatório do titular, anonimização e prazos de guarda
fresh
node lgpd.test.mjs
# API pública (chaves com permissões) e webhooks de saída
fresh
node api-webhooks.test.mjs
# Canais Telegram, Messenger, Instagram e e-mail (servidores IMAP e SMTP falsos)
fresh
node canais.test.mjs
# Prioridade, SLA, alertas, reabrir, histórico e filtros
fresh
node atendimento.test.mjs
# Histórico do cliente dentro de um atendimento: ler, pesquisar, permissão e auditoria
node historico.test.mjs
# Escala: limites por usuário, entrada de uma equipe inteira pelo mesmo IP e avisos em tempo real enxutos
fresh
node --disable-warning=MODULE_TYPELESS_PACKAGE_JSON escala.test.mjs
# Automação por eventos
fresh
node automacao.test.mjs
# Flood de atendimentos: limite por cliente e contenção por canal
fresh
node flood.test.mjs
# Modo incidente: aviso de falha em massa com previsão, sem entrar na fila
fresh
node incidente.test.mjs
# Auditoria externa, lote 1: refresh atômico, texto "enc1:" de cliente, troca de senha derruba o tempo real
fresh
node auditoria1.test.mjs
# Isolamento entre empresas: B tenta ler, alterar e apagar tudo de A (HTTP e tempo real)
fresh
node isolamento.test.mjs
# Mensagens de erro: nada interno escorre para quem provoca erros
fresh
node erros-seguros.test.mjs
# Proteção dos canais: bombas em arquivos, limites por cliente e lista de links
fresh
node protecao-canais.test.mjs
# Perguntas sem resposta da IA
fresh
node perguntas-sem-resposta.test.mjs
# Limite ao puxar da fila e aviso de alta demanda
fresh
node fila-limite.test.mjs
# Disjuntor da IA (incidente em massa e teto de tokens)
fresh
node disjuntor-ia.test.mjs
# Sinais de abuso (varredura, login antigo, chave inexistente)
fresh
node abuso.test.mjs
# Cadeia de acessos: cada rota da API confere login, perfil e rotas públicas (lista fechada)
fresh
node acessos.test.mjs
# Vazamento de segredos: planta chaves-isca e procura em banco, Redis, logs, anexos, backups e respostas da API
fresh
node vazamento.test.mjs
# Segurança de upload (tipo real, bombas de pixel e de zip, GPS/EXIF)
fresh
node upload-seguro.test.mjs
# Cadastro de fornecedores
fresh
node fornecedores.test.mjs
# Relatórios e permissões granulares
fresh
node relatorios.test.mjs
# Ligações do WhatsApp (Calling API)
fresh
node whatsapp-chamadas.test.mjs
# CRM: campos personalizados, duplicados, mesclagem, linha do tempo, exportação
fresh
node crm.test.mjs
# App Android e PWA (estático)
node app-android.test.mjs
# Endurecimento: tentativas com sessão aberta, reset do 2FA e proteção das contas que administram o servidor
export PLATFORM_ADMIN_EMAILS=admin@teste.invalid,reservado@teste.invalid
fresh
node endurecimento.test.mjs
unset PLATFORM_ADMIN_EMAILS
# Painel restrito à rede da empresa / VPN
export PANEL_ALLOWED_NETWORKS="10.99.0.0/16 fd99::/16"
fresh
node rede.test.mjs
# Acesso remoto pela VPN (ex.: Tailscale) só para contas liberadas e com 2FA
export PANEL_REMOTE_NETWORKS="100.64.0.0/10 fd7a:115c:a1e0::/48"
fresh
node acesso-remoto.test.mjs
unset PANEL_ALLOWED_NETWORKS PANEL_REMOTE_NETWORKS
# PABX virtual: a API fala com um Asterisk falso (mock-ari.mjs), que imita a interface ARI e os ramais.
export ARI_URL=http://localhost:4020 ARI_PASSWORD="ci-ari-$(openssl rand -hex 16)"
export VOIP_CONFIG_DIR="$(mktemp -d)" VOIP_SOUNDS_DIR="$(mktemp -d)"
node mock-ari.mjs >>"$LOG" 2>&1 & ARI_PID=$!
# Gravações vão para um armazenamento S3 falso (confere a assinatura); prazo de guarda conferido a cada 1,5 s.
export MEDIA_S3_ENDPOINT=http://localhost:4030 MEDIA_S3_BUCKET=gravacoes MEDIA_S3_ACCESS_KEY=ci-access \
  MEDIA_S3_SECRET_KEY="ci-s3-$(openssl rand -hex 16)" VOIP_RETENTION_CHECK_MS=1500 VOIP_CALLBACK_RETRY_MS=1500 VOIP_QUALITY_MS=1000 VOIP_REPORT_TICK_MS=1000 VOIP_ORPHAN_MS=3000 VOIP_COLLECT_MS=300
node mock-s3.mjs >>"$LOG" 2>&1 & S3_PID=$!
trap 'stop_api; kill "$ARI_PID" "$S3_PID" 2>/dev/null || true' EXIT
# Empresas clientes da plataforma: criar, consumo, suspender em todos os canais (e no telefone) e reativar
fresh
node plataforma.test.mjs
fresh
node gravacao.test.mjs
node senhas.test.mjs
node voz.test.mjs
node voz-filas.test.mjs
node voz-metricas.test.mjs
node voz-painel.test.mjs
node voz-codigo.test.mjs
node voz-limites.test.mjs
node voz-saida.test.mjs
node voz-linha.test.mjs
# Número de saída por ramal e telefone de mesa (que só existe com a rede dos aparelhos liberada)
export VOIP_DEVICE_NETS=192.168.0.0/24 VOIP_DEVICE_HOST=192.168.0.2:5060
fresh
node voz-numero.test.mjs
unset VOIP_DEVICE_NETS VOIP_DEVICE_HOST
fresh
# Carga (nível call center). Valores menores aqui para o CI ser rápido; ver o cabeçalho do arquivo.
# Ritmo de uma operação muito grande (3 chamadas por segundo = 10.800 por hora): aqui a fila tem de ser rápida.
CARGA_ATENDENTES=60 CARGA_CHAMADAS=45 CARGA_POR_SEGUNDO=3 CARGA_CONVERSA_MS=2000 CARGA_REACAO_MS=300 node voz-carga.mjs
# Avalanche: 20 por segundo. Aqui importa não perder, não repetir e distribuir certo.
CARGA_REACAO_MS="${CARGA_REACAO_MS:-6000}" CARGA_ATENDENTES="${CARGA_ATENDENTES:-60}" CARGA_CHAMADAS="${CARGA_CHAMADAS:-400}" CARGA_POR_SEGUNDO="${CARGA_POR_SEGUNDO:-20}" \
  CARGA_CONVERSA_MS="${CARGA_CONVERSA_MS:-2000}" node voz-carga.mjs
# Kamailio na frente dos Asterisk: configuração gerada para o Asterisk e senha temporária dos ramais.
export VOIP_SIP_PROXY=127.0.0.1 VOIP_KAMAILIO_SECRET="ci-kam-$(openssl rand -hex 16)"
fresh
node voz-kamailio.test.mjs
unset VOIP_SIP_PROXY VOIP_KAMAILIO_SECRET
# Escala automática: regra de decisão e gerente com processos de verdade (usa o banco e o usuário do último "fresh").
fresh
stop_api
node motores.test.mjs
echo "Todos os testes de ponta a ponta passaram."
