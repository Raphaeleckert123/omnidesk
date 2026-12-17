#!/bin/sh
# Restauração dos backups do OmniDesk (rode na raiz do projeto). Os backups são identificados pelo rótulo
# de data e hora que aparece nos nomes dos arquivos e no painel (ex.: 2026-12-15_030000).
#
#   sh deploy/restore.sh --teste ROTULO          testa o backup sem mexer em nada: confere a integridade,
#                                                abre cada arquivo e restaura o banco numa base temporária
#   sh deploy/restore.sh ROTULO                  restaura banco e anexos (SUBSTITUI os dados atuais)
#   sh deploy/restore.sh --chaves ROTULO [ARQ]   recupera o .env (chaves) em ARQ (padrão: .env.restaurado)
#   sh deploy/restore.sh --extrair ROTULO PASTA  extrai os logs em PASTA, para consulta
#
# Backup na nuvem: baixe a pasta PREFIXO/ROTULO/ do bucket (painel → Backups mostra onde está) para ./backups
# (ex.: aws s3 cp --recursive s3://BUCKET/omnidesk/2026-12-15_030000/ backups/ --endpoint-url ...) e use os comandos acima.
# Servidor novo do zero: instale o OmniDesk (deploy/README.md), recupere o .env com --chaves, suba e rode a restauração.
#
# Backups cifrados (.age): informe a chave privada em AGE_KEY=caminho/omnidesk-backup.key
# Pasta dos backups: BACKUP_DIR (padrão ./backups).
# Formato antigo (dois arquivos) continua aceito:
#   sh deploy/restore.sh backups/omni_2026-12-15_0300.dump [backups/media_2026-12-15_0300.tar.gz]
set -eu
umask 077
DIR=${BACKUP_DIR:-./backups}
# Produção (com DOMAIN no .env) ou instalação simples (notebook / demonstração); OMNI_COMPOSE força outra escolha.
if [ -n "${OMNI_COMPOSE:-}" ]; then C="docker compose $OMNI_COMPOSE"
elif grep -Eq '^DOMAIN=[^[:space:]#]+' .env 2>/dev/null; then C="docker compose -f docker-compose.yml -f deploy/docker-compose.prod.yml"
else C="docker compose -f docker-compose.yml"; fi

# Com RESTORE_LOCAL=1, usa pg_restore/psql desta máquina (variáveis PG*) em vez do container do Postgres.
pgx() {
  if [ "${RESTORE_LOCAL:-}" = 1 ]; then "$@"; else $C exec -T postgres "$@" -U omni; fi
}

# Mostra o conteúdo do arquivo, decifrando se for .age
open_file() {
  case "$1" in
    *.age)
      : "${AGE_KEY:?arquivo cifrado: informe a chave privada em AGE_KEY=caminho/do/arquivo.key}"
      command -v age >/dev/null || { echo "Instale o age (ex.: apt install age)"; exit 1; }
      age -d -i "$AGE_KEY" "$1" ;;
    *) cat "$1" ;;
  esac
}

# Converte o dump em SQL. Tira o SET transaction_timeout que um pg_dump 17+ grava e o Postgres 16 não conhece,
# para o backup restaurar mesmo se foi feito com um cliente mais novo que o servidor.
restore_sql() {
  open_file "$1" | pgx pg_restore --no-owner --no-comments -f - | sed '/^SET transaction_timeout/d'
}

# Arquivo de uma parte do backup ($1 = omni, media, keys, logs, app (backups antigos); $2 = rótulo). Vazio se não existir.
part() {
  for ext in .dump.age .dump .tar.gz.age .tar.gz; do
    [ -f "$DIR/$1_$2$ext" ] && { echo "$DIR/$1_$2$ext"; return; }
  done
  echo ""
}

check_sums() {
  if [ -f "$DIR/checksums_$1.sha256" ]; then
    (cd "$DIR" && sha256sum -c --quiet "checksums_$1.sha256") || { echo "FALHA: arquivos do backup $1 alterados ou corrompidos"; exit 1; }
    echo "OK   integridade (sha256) confere"
  else
    echo "AVISO: backup sem checksums (formato antigo); pulando a conferência de integridade"
  fi
}

# Contagens gravadas no manifesto no momento do backup: "tabela=numero" por linha.
manifest_counts() {
  [ -f "$DIR/manifest_$1.json" ] || return 0
  sed -n 's/.*"counts":{\([^}]*\)}.*/\1/p' "$DIR/manifest_$1.json" | tr ',' '\n' | tr -d '"' | tr ':' '='
}

test_backup() {
  label=$1
  dump=$(part omni "$label")
  [ -n "$dump" ] || { echo "Backup $label não encontrado em $DIR"; exit 1; }
  check_sums "$label"

  for p in media keys logs app; do
    f=$(part "$p" "$label")
    [ -n "$f" ] || continue
    list=$(open_file "$f" | tar -tzf -) || { echo "FALHA: não consegui abrir $f (chave errada?)"; exit 1; }
    echo "OK   $p: $(printf '%s\n' "$list" | grep -c .) itens"
  done

  # Restaura o banco numa base temporária e confere as contagens com as do momento do backup.
  tmp=omni_teste_restauracao
  pgx dropdb --if-exists "$tmp" >/dev/null 2>&1
  pgx createdb "$tmp"
  if ! restore_sql "$dump" | pgx psql -d "$tmp" -q -v ON_ERROR_STOP=1 >/dev/null; then
    pgx dropdb --if-exists "$tmp" >/dev/null 2>&1
    echo "FALHA: o banco não restaurou"; exit 1
  fi
  diff=0
  for t in tenants users contacts conversations messages audit_logs; do
    got=$(pgx psql -d "$tmp" -qtAX -c "SELECT count(*) FROM $t" | tr -d '[:space:]')
    want=$(manifest_counts "$label" | sed -n "s/^$t=//p")
    if [ -z "$want" ]; then echo "OK   $t: $got"
    elif [ "$got" = "$want" ]; then echo "OK   $t: $got (confere)"
    else echo "AVISO $t: $got restaurados, $want no início do backup"; diff=1
    fi
  done
  pgx dropdb "$tmp"
  [ "$diff" = 0 ] || echo "      Diferença pequena é normal se houve atendimento enquanto o backup rodava."
  echo "Teste de restauração do backup $label concluído: o backup abre e o banco restaura."
}

restore_all() {
  label=$1
  dump=$(part omni "$label"); media=$(part media "$label")
  [ -n "$dump" ] || { echo "Backup $label não encontrado em $DIR"; exit 1; }
  check_sums "$label"
  restore_files "$dump" "$media"
}

restore_files() {
  dump=$1; media=${2:-}
  # Confere a chave antes de parar qualquer coisa
  open_file "$dump" | head -c 1 >/dev/null || { echo "Não consegui abrir $dump (chave errada?)"; exit 1; }
  printf 'Isso vai SUBSTITUIR os dados atuais por %s. Digite RESTAURAR para continuar: ' "$dump"
  read -r ok; [ "$ok" = "RESTAURAR" ] || { echo "Cancelado."; exit 1; }
  $C stop api web backup 2>/dev/null || $C stop api web
  open_file "$dump" | $C exec -T postgres pg_restore -U omni -d omni --clean --if-exists --no-owner
  if [ -n "$media" ]; then
    open_file "$media" | $C run --rm -T --no-deps --entrypoint sh api -c 'find /app/storage -mindepth 1 -delete && tar -xzf - -C /app/storage'
  fi
  $C start api web
  $C start backup 2>/dev/null || true
  echo "Restaurado. Lembre: o .env do servidor precisa ter a mesma DATA_ENCRYPTION_KEY do backup (veja --chaves)."
}

extract_keys() {
  label=$1; out=${2:-.env.restaurado}
  f=$(part keys "$label")
  [ -n "$f" ] || { echo "Este backup não tem as chaves (só entram em backup cifrado)."; exit 1; }
  [ -e "$out" ] && { echo "$out já existe; escolha outro nome para não sobrescrever."; exit 1; }
  open_file "$f" | tar -xzOf - omnidesk.env > "$out"
  chmod 600 "$out"
  echo "Chaves gravadas em $out (permissão 600). Para usar: mv $out .env"
}

extract_rest() {
  label=$1; out=${2:?informe a pasta de destino}
  mkdir -p "$out"
  for p in logs app; do
    f=$(part "$p" "$label")
    if [ -z "$f" ]; then [ "$p" = logs ] && echo "Sem logs neste backup"; continue; fi
    mkdir -p "$out/$p"
    open_file "$f" | tar -xzf - -C "$out/$p"
    echo "$p extraído em $out/$p"
  done
}

case "${1:-}" in
  --teste) test_backup "${2:?informe o rótulo}" ;;
  --chaves) extract_keys "${2:?informe o rótulo}" "${3:-}" ;;
  --extrair) extract_rest "${2:?informe o rótulo}" "${3:-}" ;;
  ""|-h|--help) sed -n '2,18p' "$0" ;;
  *.dump|*.dump.age) restore_files "$1" "${2:-}" ;;
  *) restore_all "$1" ;;
esac
