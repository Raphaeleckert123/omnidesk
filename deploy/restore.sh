#!/bin/sh
# Restauração dos backups do OmniDesk (rode na raiz do projeto). Os backups são identificados pelo rótulo
# de data e hora que aparece nos nomes dos arquivos e no painel (ex.: 2026-12-15_030000).
#
#   sh deploy/restore.sh --teste ROTULO          testa o backup sem mexer em nada: confere a integridade,
#                                                abre cada arquivo e restaura o banco numa base temporária
#   sh deploy/restore.sh ROTULO                  restaura banco e anexos (SUBSTITUI os dados atuais)
#   sh deploy/restore.sh --anexos ROTULO         restaura só os anexos (SUBSTITUI os atuais), sem mexer no banco
#   sh deploy/restore.sh --chaves ROTULO [ARQ]   recupera o .env (chaves) em ARQ (padrão: .env.restaurado)
#   sh deploy/restore.sh --extrair ROTULO PASTA  extrai os logs em PASTA, para consulta
#   sh deploy/restore.sh --partes ROTULO         mostra as partes de anexos que o backup usa e quais faltam aqui
#
# Backup na nuvem: baixe do bucket para ./backups a pasta PREFIXO/ROTULO/ (painel → Backups mostra onde está) e as partes
# de anexos, que ficam em PREFIXO/anexos/ e servem a vários backups. Ex.:
#   aws s3 cp --recursive s3://BUCKET/omnidesk/2026-12-15_030000/ backups/ --endpoint-url ...
#   aws s3 cp --recursive s3://BUCKET/omnidesk/anexos/ backups/ --endpoint-url ...
# (para baixar só as que este backup usa, veja a lista com --partes)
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
  for ext in .dump.age .dump .tar.gz.age .tar.gz .tsv.gz.age .tsv.gz; do
    [ -f "$DIR/$1_$2$ext" ] && { echo "$DIR/$1_$2$ext"; return; }
  done
  echo ""
}

# Partes de anexos que o backup usa: "arquivo" por linha. Vazio no formato antigo (tudo num media_ROTULO.tar.gz só).
media_parts() {
  [ -f "$DIR/manifest_$1.json" ] || return 0
  tr ',{' '\n\n' < "$DIR/manifest_$1.json" | sed -n 's/^"file":"\(media_[^"]*-[0-9]*\.tar\(\.age\)\{0,1\}\)".*/\1/p'
}

missing_parts() {
  media_parts "$1" | while IFS= read -r p; do [ -f "$DIR/$p" ] || echo "$p"; done
}

need_parts() {
  lost=$(missing_parts "$1")
  [ -z "$lost" ] && return 0
  echo "FALHA: faltam em $DIR partes dos anexos deste backup:"
  echo "$lost" | sed 's/^/  /'
  echo "Se o backup veio da nuvem, elas estão na pasta anexos/ do bucket, ao lado da pasta $1/."
  exit 1
}

# Lista dos anexos do backup: caminho e parte em que está.
media_list() {
  open_file "$(part medialist "$1")" | gzip -dc
}

# Roda um comando na pasta dos anexos ($1 = comando; a entrada padrão passa direto).
in_storage() {
  if [ "${RESTORE_LOCAL:-}" = 1 ]; then (cd "${RESTORE_MEDIA_DIR:?informe RESTORE_MEDIA_DIR}" && sh -c "$1")
  else $C run --rm -T --no-deps --entrypoint sh api -c "cd /app/storage && $1"; fi
}

check_sums() {
  need_parts "$1"
  if [ -f "$DIR/checksums_$1.sha256" ]; then
    (cd "$DIR" && sha256sum -c "checksums_$1.sha256" >/dev/null) || { echo "FALHA: arquivos do backup $1 alterados ou corrompidos"; exit 1; }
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

  # Anexos: abre cada parte e confere se todos os da lista estão onde ela diz.
  if [ -n "$(part medialist "$label")" ]; then
    t=$(mktemp -d)
    media_list "$label" > "$t/lista" || { rm -rf "$t"; echo "FALHA: não consegui abrir a lista de anexos (chave errada?)"; exit 1; }
    awk -F'\t' '{ print $2 "\t" $1 }' "$t/lista" | LC_ALL=C sort > "$t/esperados"
    media_parts "$label" > "$t/partes"
    while IFS= read -r p; do
      open_file "$DIR/$p" < /dev/null | tar -tf - > "$t/nomes" || { rm -rf "$t"; echo "FALHA: não consegui abrir $p (chave errada?)"; exit 1; }
      awk -v p="$p" '{ print p "\t" $0 }' "$t/nomes"
    done < "$t/partes" > "$t/tudo"
    LC_ALL=C sort "$t/tudo" > "$t/achados"
    lost=$(LC_ALL=C comm -23 "$t/esperados" "$t/achados" | wc -l | tr -d ' ')
    all=$(wc -l < "$t/esperados" | tr -d ' '); parts=$(wc -l < "$t/partes" | tr -d ' ')
    rm -rf "$t"
    [ "$lost" = 0 ] || { echo "FALHA: $lost de $all anexos não estão nas partes do backup"; exit 1; }
    echo "OK   media: $all anexos em $parts parte(s)"
  fi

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
  parts_of=""; [ -n "$(part medialist "$label")" ] && parts_of=$label
  if [ "${2:-}" = anexos ]; then
    dump=""; [ -n "$media$parts_of" ] || { echo "O backup $label não tem anexos"; exit 1; }
  fi
  restore_files "$dump" "$media" "$parts_of"
}

# Anexos em partes: extrai todas e depois tira o que não é deste backup. Uma parte pode ter anexo que já tinha sido
# apagado do sistema quando o backup foi feito (LGPD, prazo de guarda): ele não pode voltar.
restore_parts() {
  in_storage 'find . -mindepth 1 -delete'
  media_parts "$1" > "$tmpdir/partes"
  while IFS= read -r p; do
    echo "   $p"
    open_file "$DIR/$p" < /dev/null | in_storage 'tar -xf -' || { echo "FALHA ao extrair $p"; return 1; }
  done < "$tmpdir/partes"
  in_storage 'set -e; l=/tmp/omni-lista.$$; t=/tmp/omni-tem.$$; export LC_ALL=C
    cat > $l; sort -o $l $l; find . -type f > $t; sed -i "s/^\.\///" $t; sort -o $t $t
    comm -13 $l $t > $t.sobra; while IFS= read -r f; do rm -f -- "$f"; done < $t.sobra
    comm -23 $l $t > $t.falta; lost=$(wc -l < $t.falta); all=$(wc -l < $l); rm -f $l $t $t.sobra $t.falta
    [ "$lost" -eq 0 ] || { echo "FALHA: $lost de $all anexos não foram restaurados"; exit 1; }
    echo "   $all anexos restaurados"' < "$tmpdir/lista"
}

restore_files() {
  dump=$1; media=${2:-}; parts_of=${3:-}
  # Confere a chave antes de parar qualquer coisa
  [ -z "$dump" ] || open_file "$dump" | head -c 1 >/dev/null || { echo "Não consegui abrir $dump (chave errada?)"; exit 1; }
  tmpdir=$(mktemp -d); trap 'rm -rf "$tmpdir"' EXIT
  if [ -n "$parts_of" ]; then media_list "$parts_of" | cut -f1 > "$tmpdir/lista" && [ -s "$tmpdir/lista" ] || [ -z "$(media_parts "$parts_of")" ] || { echo "Não consegui abrir a lista de anexos"; exit 1; }; fi
  if [ -n "$dump" ]; then printf 'Isso vai SUBSTITUIR os dados atuais por %s. ' "$dump"
  else printf 'Isso vai SUBSTITUIR os anexos atuais pelos do backup %s. ' "${parts_of:-$media}"; fi
  printf 'Digite RESTAURAR para continuar: '
  read -r ok; [ "$ok" = "RESTAURAR" ] || { echo "Cancelado."; exit 1; }
  local_only=${RESTORE_LOCAL:-}
  trap 'rm -rf "$tmpdir"; echo "A restauração parou no meio (veja o erro acima). O sistema segue PARADO, para ninguém trabalhar com dados incompletos: corrija e rode o mesmo comando de novo." >&2' EXIT
  if [ "$local_only" != 1 ]; then $C stop api web backup 2>/dev/null || $C stop api web; fi
  [ -z "$dump" ] || open_file "$dump" | pgx pg_restore -d "${RESTORE_DB:-omni}" --clean --if-exists --no-owner
  if [ -n "$media" ]; then
    open_file "$media" | in_storage 'find . -mindepth 1 -delete && tar -xzf -'
  elif [ -n "$parts_of" ]; then
    restore_parts "$parts_of"
  fi
  if [ "$local_only" != 1 ]; then
    $C start api web
    $C start backup 2>/dev/null || true
  fi
  trap 'rm -rf "$tmpdir"' EXIT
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
  --anexos) restore_all "${2:?informe o rótulo}" anexos ;;
  --chaves) extract_keys "${2:?informe o rótulo}" "${3:-}" ;;
  --extrair) extract_rest "${2:?informe o rótulo}" "${3:-}" ;;
  --partes)
    media_parts "${2:?informe o rótulo}" | while IFS= read -r p; do if [ -f "$DIR/$p" ]; then echo "$p"; else echo "$p  (falta)"; fi; done ;;
  ""|-h|--help) sed -n '2,25p' "$0" ;;
  *.dump|*.dump.age) restore_files "$1" "${2:-}" ;;
  *) restore_all "$1" ;;
esac
