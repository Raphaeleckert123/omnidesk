#!/bin/sh
# Atualiza o OmniDesk a partir do GitHub e recompila os containers. Rode na raiz do projeto:
#
#   sh deploy/update.sh              mostra o que mudou, pergunta e atualiza
#   sh deploy/update.sh --verificar  só confere se há versão nova (código de saída 10 = há atualização)
#   sh deploy/update.sh --sim        atualiza sem perguntar (para agendar no cron / Agendador de Tarefas)
#
# Sem versão nova do OmniDesk, ele ainda procura imagens novas do sistema (banco, Redis, Caddy, Node...), que trazem
# correções de segurança. Só reinicia o que mudou, com backup antes; se a API não voltar, desfaz.
#
# O que ele faz, nesta ordem:
#   1. baixa as novidades do GitHub (git fetch) e mostra a lista de mudanças
#   2. faz um backup do banco e dos anexos ANTES de mexer em qualquer coisa
#   3. avança o código (só avanço simples; nunca apaga alterações locais — se houver, ele para)
#   4. confere o .env com a configuração nova (variável obrigatória nova faltando = para antes de compilar)
#   5. baixa as imagens base novas, recompila e reinicia; as migrações do banco rodam sozinhas quando a API sobe
#   6. espera a API responder; se não responder, VOLTA para a versão anterior sozinho
#
# O banco, os anexos e os backups ficam nos volumes do Docker e não são apagados.
# Windows: rode pelo Git Bash (vem com o Git for Windows), com o Docker Desktop aberto.
#
# Variáveis opcionais:
#   UPDATE_BRANCH       ramo a seguir (padrão: o ramo atual)
#   UPDATE_HEALTH_WAIT  segundos esperando a API ficar de pé (padrão 300; migrações grandes podem demorar)
#   OMNI_COMPOSE        arquivos do compose (padrão: produção se o .env tiver DOMAIN, senão só docker-compose.yml)
set -eu

# Este arquivo pode mudar durante o git pull: roda a partir de uma cópia.
if [ -z "${OMNI_UPDATE_COPY:-}" ]; then
  tmp=$(mktemp)
  cp "$0" "$tmp"
  OMNI_UPDATE_COPY=$tmp exec sh "$tmp" "$@"
fi
trap 'rm -f "$OMNI_UPDATE_COPY"' EXIT

MODE=interactive
case "${1:-}" in
  --verificar) MODE=check ;;
  --sim) MODE=yes ;;
  "") ;;
  -h|--help) sed -n '2,25p' "$OMNI_UPDATE_COPY"; exit 0 ;;
  *) echo "Opção desconhecida: $1 (use --verificar, --sim ou --help)"; exit 2 ;;
esac

[ -f docker-compose.yml ] && [ -d .git ] || { echo "Rode na raiz do projeto OmniDesk (onde está o docker-compose.yml)."; exit 1; }
LOG=deploy/atualizacoes.log
say() { printf '%s\n' "$*"; [ "$MODE" = check ] || printf '%s %s\n' "$(date '+%Y-%m-%d %H:%M:%S')" "$*" >> "$LOG"; }

BRANCH=${UPDATE_BRANCH:-$(git rev-parse --abbrev-ref HEAD)}
[ "$BRANCH" != HEAD ] || { echo "O projeto não está num ramo (git checkout main)."; exit 1; }

git fetch --quiet origin "$BRANCH" || { echo "Não consegui falar com o GitHub (internet ou acesso ao repositório)."; exit 1; }
CUR=$(git rev-parse HEAD)
NEW=$(git rev-parse "origin/$BRANCH")
AHEAD=$(git rev-list --count "HEAD..origin/$BRANCH")

if [ "$AHEAD" = 0 ]; then
  echo "Já está na versão mais recente ($(git log -1 --format='%h, %cd' --date=format:'%d/%m/%Y %H:%M'))."
  [ "$MODE" = check ] && exit 0
  if [ -n "$(git status --porcelain --untracked-files=no)" ]; then
    echo "Há arquivos do projeto alterados neste computador; não procurei imagens novas do sistema."; exit 0
  fi
else
  echo "Versão nova disponível em $BRANCH: $AHEAD mudança(s)."
  git log --format='  - %s (%cd)' --date=format:'%d/%m %H:%M' "HEAD..origin/$BRANCH" | head -30
  [ "$MODE" = check ] && exit 10
fi

# Só avanço simples: se este computador tem commits próprios ou arquivos alterados, não mexe.
if [ "$AHEAD" != 0 ] && ! git merge-base --is-ancestor HEAD "origin/$BRANCH"; then
  echo "Este projeto tem mudanças próprias que não estão no GitHub. Atualize manualmente (git pull)."; exit 1
fi
if [ -n "$(git status --porcelain --untracked-files=no)" ]; then
  echo "Há arquivos do projeto alterados neste computador:"; git status --short --untracked-files=no
  echo "Guarde ou desfaça essas alterações (git stash) e rode de novo."; exit 1
fi

if [ "$MODE" = interactive ]; then
  [ "$AHEAD" != 0 ] || echo "Posso procurar imagens novas do sistema (correções de segurança do banco, do Caddy etc.)."
  printf 'Atualizar agora? Os atendimentos ficam fora do ar por 1 a 3 minutos. [s/N] '
  read -r ok; case "$ok" in s|S|sim|SIM) ;; *) echo "Cancelado."; exit 0 ;; esac
fi

# Uma atualização por vez
LOCK=deploy/.atualizando
mkdir "$LOCK" 2>/dev/null || { echo "Já existe uma atualização em andamento (se não houver, apague a pasta $LOCK)."; exit 1; }
trap 'rm -f "$OMNI_UPDATE_COPY"; rmdir "$LOCK" 2>/dev/null || true' EXIT

# Produção (Caddy, backup diário) ou instalação simples (notebook / demonstração)
if [ -n "${OMNI_COMPOSE:-}" ]; then FILES=$OMNI_COMPOSE
elif [ -f deploy/docker-compose.prod.yml ] && grep -Eq '^DOMAIN=[^[:space:]#]+' .env 2>/dev/null; then
  FILES="-f docker-compose.yml -f deploy/docker-compose.prod.yml"
else FILES="-f docker-compose.yml"; fi
C="docker compose $FILES"
docker info >/dev/null 2>&1 || { echo "O Docker não está rodando."; exit 1; }

backup_now() {
  if $C ps --services --status running 2>/dev/null | grep -qx backup; then
    $C exec -T backup sh /backup.sh now >>"$LOG" 2>&1 || { say "FALHA no backup. Nada foi alterado."; return 1; }
    say "    backup feito (pasta de backups)"
  elif $C ps --services --status running 2>/dev/null | grep -qx postgres; then
    mkdir -p backups; chmod 700 backups
    f="backups/antes-atualizacao_$(date +%Y-%m-%d_%H%M%S)_$(git rev-parse --short "$CUR").dump"
    (umask 077; $C exec -T postgres pg_dump -U omni -Fc omni > "$f") || { rm -f "$f"; say "FALHA no backup. Nada foi alterado."; return 1; }
    say "    banco salvo em $f"
  else
    say "    banco não está rodando; sem dados para salvar"
  fi
}

wait_api() {
  wait=${UPDATE_HEALTH_WAIT:-300}; t=0
  while [ "$t" -lt "$wait" ]; do
    $C exec -T api wget -qO- http://localhost:3001/api/health 2>/dev/null | grep -q '"ok"' && return 0
    sleep 5; t=$((t + 5))
  done
  return 1
}

# "nome id" de cada imagem usada, para saber o que mudou e poder voltar.
image_ids() {
  for i in $($C config --images 2>/dev/null | sort -u); do
    id=$(docker image inspect -f '{{.Id}}' "$i" 2>/dev/null) && echo "$i $id"
  done
  return 0
}

if [ "$AHEAD" = 0 ]; then
  if ! $C ps --services --status running 2>/dev/null | grep -qx api; then
    echo "O OmniDesk não está rodando; não procurei imagens novas do sistema."; exit 0
  fi
  before=$(image_ids)
  # Imagem presa por digest (@sha256) não muda aqui: só com uma versão nova do OmniDesk.
  undo_images() { echo "$before" | while read -r name id; do case "$name" in ''|*@*) ;; *) docker tag "$id" "$name" ;; esac; done; }
  $C pull --ignore-buildable >>"$LOG" 2>&1 || { undo_images; say "!! Não consegui baixar as imagens do sistema (detalhes em $LOG). Nada foi alterado."; exit 1; }
  $C build --pull >>"$LOG" 2>&1 || { undo_images; say "!! A recompilação com as imagens novas falhou (detalhes em $LOG). Nada foi alterado."; exit 1; }
  after=$(image_ids)
  if [ "$before" = "$after" ]; then echo "As imagens do sistema também já são as mais recentes."; exit 0; fi
  say "== Imagens novas do sistema (correções de segurança). Backup antes de reiniciar o que mudou..."
  backup_now || { undo_images; exit 1; }
  if $C up -d >>"$LOG" 2>&1 && wait_api; then
    docker image prune -f >/dev/null 2>&1 || true
    say "== Imagens do sistema atualizadas"
    exit 0
  fi
  say "!! A API não voltou com as imagens novas — voltando para as anteriores"
  undo_images
  if $C up -d >>"$LOG" 2>&1 && wait_api; then say "   imagens anteriores no ar de novo."; else say "   não consegui subir as imagens anteriores; veja $LOG"; fi
  exit 1
fi

say "== Atualizando de $(git rev-parse --short "$CUR") para $(git rev-parse --short "$NEW") ($AHEAD mudanças)"

# 1. Backup antes de tudo
say "1/4 Backup antes da atualização..."
backup_now || exit 1

# 2. Código novo
say "2/4 Baixando o código..."
git merge --ff-only --quiet "origin/$BRANCH"

rollback() {
  say "!! $1 — voltando para a versão anterior ($(git rev-parse --short "$CUR"))"
  git reset --quiet --hard "$CUR"
  if $C build >>"$LOG" 2>&1 && $C up -d --remove-orphans >>"$LOG" 2>&1; then
    say "   versão anterior no ar de novo."
  else
    say "   não consegui subir a versão anterior; veja $LOG"
  fi
  say "   Se a API ainda não subir, restaure o backup feito agora (deploy/restore.sh)."
  exit 1
}

# 3. Configuração nova confere com o .env?
if ! $C config -q >>"$LOG" 2>&1; then
  git reset --quiet --hard "$CUR"
  say "!! A versão nova pede configuração que falta no .env (detalhes em $LOG). Nada foi alterado."
  say "   Compare o .env com o .env.example da versão nova: git show origin/$BRANCH:.env.example"
  exit 1
fi

# 4. Recompilar e subir
say "3/4 Recompilando os containers (pode levar alguns minutos)..."
# Imagens base novas trazem as correções de segurança do sistema; sem pedir, o Docker reaproveita as antigas para sempre.
$C pull --ignore-buildable >>"$LOG" 2>&1 || say "    não consegui baixar imagens novas do sistema; seguindo com as que já estão aqui"
$C build --pull >>"$LOG" 2>&1 || $C build >>"$LOG" 2>&1 || rollback "a compilação falhou (detalhes em $LOG)"
$C up -d --remove-orphans >>"$LOG" 2>&1 || rollback "os containers não subiram"

say "4/4 Esperando a API responder (migrações do banco rodam agora)..."
wait_api || rollback "a API não respondeu em ${UPDATE_HEALTH_WAIT:-300}s"

# Os serviços de backup leem o script só quando iniciam: sem isto continuariam na versão antiga. Se houver um backup rodando,
# espera terminar (até 1 hora).
if $C ps --services --status running 2>/dev/null | grep -qx backup; then
  $C exec -T backup timeout 3600 flock /backups/.trava true >>"$LOG" 2>&1 || true
  $C restart backup >>"$LOG" 2>&1 || say "    não consegui reiniciar o serviço de backup; rode: $C restart backup"
fi
if $C ps --services --status running 2>/dev/null | grep -qx wal; then
  $C restart wal >>"$LOG" 2>&1 || say "    não consegui reiniciar a cópia contínua do banco; rode: $C restart wal"
fi

docker image prune -f >/dev/null 2>&1 || true   # remove as imagens antigas que sobraram
say "== Atualizado para $(git log -1 --format='%h (%s)')"
