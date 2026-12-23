#!/bin/sh
# Restauração dos backups do OmniDesk (rode na raiz do projeto). Os backups são identificados pelo rótulo
# de data e hora que aparece nos nomes dos arquivos e no painel (ex.: 2026-12-15_030000).
#
#   sh deploy/restore.sh --teste ROTULO          testa o backup sem mexer em nada: confere a integridade,
#                                                abre cada arquivo e restaura o banco numa base temporária
#   sh deploy/restore.sh ROTULO                  restaura banco e anexos (SUBSTITUI os dados atuais)
#   sh deploy/restore.sh --anexos ROTULO         restaura só os anexos (SUBSTITUI os atuais), sem mexer no banco
#   sh deploy/restore.sh --momento "2026-12-23 14:29"   volta o banco àquele instante (cópia contínua); ultimo = o mais
#                                                recente possível. Recupera à parte, mostra o que voltou e só então pergunta
#                                                se troca. Sem data, mostra até onde dá para voltar. --teste no fim: só confere
#   sh deploy/restore.sh --chaves ROTULO [ARQ]   recupera o .env (chaves) em ARQ (padrão: .env.restaurado)
#   sh deploy/restore.sh --extrair ROTULO PASTA  extrai os logs em PASTA, para consulta
#   sh deploy/restore.sh --partes ROTULO         mostra as partes de anexos que o backup usa e quais faltam aqui
#
# Backup na nuvem: baixe do bucket para ./backups a pasta PREFIXO/ROTULO/ (painel → Backups mostra onde está) e as partes
# de anexos, que ficam em PREFIXO/anexos/ e servem a vários backups. Ex.:
#   aws s3 cp --recursive s3://BUCKET/omnidesk/2026-12-15_030000/ backups/ --endpoint-url ...
#   aws s3 cp --recursive s3://BUCKET/omnidesk/anexos/ backups/ --endpoint-url ...
# (para baixar só as que este backup usa, veja a lista com --partes)
# A cópia contínua do banco fica em PREFIXO/continuo/ e vai para backups/continuo/, com as mesmas pastas dentro.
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

# ---- Cópia contínua (deploy/wal.sh): banco de volta a um instante ----
PGIMAGE=${BACKUP_IMAGE:-postgres:16-alpine}
field() { sed -n "s/.*\"$2\":\"\{0,1\}\([^\",}]*\).*/\1/p" "$1"; }
local_time() { date -d "@$1" '+%Y-%m-%d %H:%M:%S'; }
seg_no() { echo $((0x$(printf %s "$1" | cut -c9-16) * 256 + 0x$(printf %s "$1" | cut -c17-24))); }

# Bancos com cópia contínua nesta pasta, e desde quando.
moment_list() {
  found=""
  for d in "$DIR"/continuo/[0-9]*/; do
    b=$(ls "$d" 2>/dev/null | grep '^base_.*\.json$' | head -1); [ -n "$b" ] || continue
    found=1; echo "Banco $(basename "$d"): dá para voltar a qualquer instante desde $(local_time "$(field "$d$b" at)")"
  done
  [ -n "$found" ] || { echo "Não há cópia contínua em $DIR/continuo"; return 1; }
  u=$(field "$DIR/continuo/estado.json" until 2>/dev/null); case "$u" in ''|null) ;; *) echo "Banco em uso ($(field "$DIR/continuo/estado.json" system)): até $(date -d "$u" '+%Y-%m-%d %H:%M:%S')" ;; esac
}

moment_end() { # apaga o que é provisório, qualquer que seja o fim
  docker rm -f "$tmpname" >/dev/null 2>&1; docker volume rm "$tmpname" >/dev/null 2>&1; rm -rf -- "${work:?}"
}

moment() { # $1 = "AAAA-MM-DD HH:MM[:SS]" ou ultimo; $2 = --teste para só conferir
  [ -n "${1:-}" ] || { moment_list; return; }
  if [ "$1" = ultimo ]; then target=9999999999; else target=$(date -d "$1" +%s 2>/dev/null) || { echo 'Data inválida. Use "AAAA-MM-DD HH:MM" (horário deste servidor) ou ultimo'; exit 1; }; fi

  # Qual banco: num servidor novo pode haver o do servidor perdido e o que acabou de nascer aqui, vazio.
  root=""; n=0
  for d in "$DIR"/continuo/${BACKUP_SISTEMA:-[0-9]*}/; do
    for j in $(ls "$d" 2>/dev/null | grep '^base_.*\.json$'); do [ "$(field "$d$j" at)" -le "$target" ] && { root=$d; n=$((n + 1)); break; }; done
  done
  if [ "$n" -gt 1 ]; then echo "Há mais de um banco nesta pasta:"; moment_list; echo "Escolha com BACKUP_SISTEMA=IDENTIFICADOR na frente do comando."; exit 1; fi
  if [ -z "$root" ]; then echo "Não há cópia que alcance esse instante."; moment_list; exit 1; fi

  base=""; for j in $(ls "$root" | grep '^base_.*\.json$'); do [ "$(field "$root$j" at)" -le "$target" ] && base=$j; done
  file=$(field "$root$base" file); from=$(field "$root$base" startWal)
  [ -f "$root$file" ] || { echo "FALHA: falta o arquivo $root$file"; exit 1; }
  [ "$(sha256sum "$root$file" | cut -d' ' -f1)" = "$(field "$root$base" sha256)" ] || { echo "FALHA: a cópia-base $file está corrompida"; exit 1; }
  work=$(mktemp -d "$DIR/.volta-XXXXXX"); tmpname="omnidesk-volta-$$"
  trap moment_end EXIT; trap 'exit 1' INT TERM
  mkdir "$work/wal"; chmod 755 "$work/wal"

  echo "Cópia-base de $(local_time "$(field "$root$base" at)"). Abrindo o diário do banco..."
  prev=""; count=0
  for f in $(ls "$root" | grep -E '^([0-9A-F]{24}|[0-9A-F]{8}\.history)(\.gz)?(\.age)?$'); do
    s=${f%%.*}
    case "$f" in
      *.history*) ;;
      *) [ "$(printf %s "$s" | cut -c1-8)" = "$(printf %s "$from" | cut -c1-8)" ] && [ "$(seg_no "$s")" -ge "$(seg_no "$from")" ] || continue
         if [ "$(seg_no "$s")" != "$((${prev:-$(($(seg_no "$from") - 1))} + 1))" ]; then echo "AVISO: faltam trechos do diário antes de $s; só dá para voltar até ali."; break; fi
         prev=$(seg_no "$s"); count=$((count + 1)) ;;
    esac
    out="$work/wal/$(printf %s "$f" | sed 's/\.age$//; s/\.gz$//').gz"
    case "$f" in *.gz|*.gz.age) open_file "$root$f" > "$out" ;; *) open_file "$root$f" | gzip -c > "$out" ;; esac || { echo "FALHA: não consegui abrir $f (chave errada?)"; exit 1; }
    chmod 644 "$out"
  done
  echo "$count trechos. Recuperando numa cópia à parte (o sistema continua como está)..."

  docker volume create "$tmpname" >/dev/null
  open_file "$root$file" | gzip -dc | docker run --rm -i -v "$tmpname":/d --entrypoint sh "$PGIMAGE" -c "tar -xf - -C /d && touch /d/recovery.signal && cat >> /d/postgresql.auto.conf <<'CONF' && chown -R postgres:postgres /d && chmod 700 /d
restore_command = 'test -f /wal/%f.gz && gunzip -c /wal/%f.gz > \"%p\"'
recovery_target_timeline = 'current'
recovery_target_action = 'promote'
$([ "$1" = ultimo ] || echo "recovery_target_time = '$(date -u -d "@$target" '+%Y-%m-%d %H:%M:%S')+00'")
CONF" || { echo "FALHA: não consegui abrir a cópia-base (chave errada ou sem espaço?)"; exit 1; }
  recover() { docker run -d --name "$tmpname" --network none -e LC_MESSAGES=C -v "$tmpname":/var/lib/postgresql/data -v "$(cd "$work/wal" && pwd)":/wal:ro "$PGIMAGE" >/dev/null; }
  recover; short=""
  q() { docker exec "$tmpname" psql -U omni -d omni -qtAX -c "$1" 2>/dev/null; }
  until [ "$(q 'SELECT pg_is_in_recovery()')" = f ]; do
    if [ "$(docker inspect -f '{{.State.Running}}' "$tmpname" 2>/dev/null)" != true ]; then
      docker logs "$tmpname" > "$work/log" 2>&1
      # Não há gravação guardada depois do instante pedido (sistema parado, ou a cópia não chegou até lá): vai até a última.
      if [ -z "$short" ] && grep -q 'before configured recovery target' "$work/log"; then
        short=1; docker rm "$tmpname" >/dev/null
        docker run --rm -v "$tmpname":/d --entrypoint sed "$PGIMAGE" -i '/^recovery_target_time /d' /d/postgresql.auto.conf; recover; continue
      fi
      echo "FALHA na recuperação:"; tail -5 "$work/log"; exit 1
    fi
    sleep 2
  done
  last=$(q "SELECT floor(extract(epoch FROM pg_last_xact_replay_timestamp()))"); [ -z "$last" ] || last=$(local_time "$last")
  echo "Banco recuperado. Última gravação incluída: ${last:-a da própria cópia-base}."
  [ -z "$short" ] || echo "AVISO: não há nada guardado entre essa gravação e o instante pedido. Confira se o horário acima é o que você espera."
  echo "O que tem nele:"
  for t in tenants users contacts conversations messages; do printf '   %-14s %s\n' "$t" "$(q "SELECT count(*) FROM $t" || echo "não abriu")"; done
  # Anexos que chegaram depois do último backup, se vieram da nuvem junto com a cópia contínua. Só os que este banco conhece.
  : > "$work/anexos"
  if [ -d "$DIR/continuo/anexos" ]; then
    q 'SELECT "storageKey" FROM media' | LC_ALL=C sort > "$work/no-banco" || true
    (cd "$DIR/continuo/anexos" && find . -type f) | sed 's|^\./||' | LC_ALL=C sort > "$work/na-pasta"
    LC_ALL=C comm -12 "$work/no-banco" "$work/na-pasta" > "$work/anexos"
    echo "   anexos do dia   $(wc -l < "$work/anexos" | tr -d ' ') (chegaram depois do último backup)"
  fi
  if [ "${2:-}" = --teste ]; then echo "Teste concluído: a cópia contínua restaura. Nada foi alterado."; return; fi

  keep="omnidesk_antes_$(date +%Y%m%d%H%M%S)"
  echo "Trocar o banco do sistema por este? Tudo o que foi gravado depois desse instante sai do sistema."
  echo "O banco de agora fica guardado no volume $keep. O sistema para durante a troca."
  printf 'Digite RESTAURAR para continuar: '
  read -r ok; [ "$ok" = "RESTAURAR" ] || { echo "Cancelado. Nada foi alterado."; exit 1; }
  for k in restore_command recovery_target_timeline recovery_target_action recovery_target_time; do q "ALTER SYSTEM RESET $k" >/dev/null; done
  docker stop -t 300 "$tmpname" >/dev/null
  docker volume create "$keep" >/dev/null
  $C stop api web backup wal 2>/dev/null || $C stop api web
  $C stop -t 120 postgres
  if ! $C run --rm -T --no-deps -v "$tmpname":/volta -v "$keep":/antes --entrypoint sh postgres -c 'set -e; cd /var/lib/postgresql/data
      cp -a . /antes/; sync; test -s /antes/PG_VERSION; find . -mindepth 1 -delete; cp -a /volta/. .; sync; test -s PG_VERSION' < /dev/null; then
    echo "FALHA na troca (falta de espaço?). O sistema está parado e o banco de antes está no volume $keep."; exit 1
  fi
  $C start postgres; i=0
  until $C exec -T postgres pg_isready -q -U omni < /dev/null; do i=$((i + 1)); [ "$i" -lt 90 ] || { echo "O banco não subiu; veja: $C logs postgres"; exit 1; }; sleep 2; done
  if [ -s "$work/anexos" ]; then
    tar -C "$DIR/continuo/anexos" -cf - -T "$work/anexos" | in_storage 'tar -xf -' \
      || echo "AVISO: o banco voltou, mas não consegui trazer os anexos de $DIR/continuo/anexos"
  fi
  $C start api web
  $C start backup wal 2>/dev/null || true
  echo "Pronto: o sistema voltou a $([ "$1" = ultimo ] && echo "${last:-$1}" || echo "$1")."
  echo "Quando tiver certeza, apague o banco de antes: docker volume rm $keep"
  echo "Os anexos dos backups não mudam por aqui. Servidor novo: restaure-os antes, com o último backup (sh deploy/restore.sh ROTULO)."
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
  --momento) moment "${2:-}" "${3:-}" ;;
  --anexos) restore_all "${2:?informe o rótulo}" anexos ;;
  --chaves) extract_keys "${2:?informe o rótulo}" "${3:-}" ;;
  --extrair) extract_rest "${2:?informe o rótulo}" "${3:-}" ;;
  --partes)
    media_parts "${2:?informe o rótulo}" | while IFS= read -r p; do if [ -f "$DIR/$p" ]; then echo "$p"; else echo "$p  (falta)"; fi; done ;;
  ""|-h|--help) sed -n '2,/^set -eu/p' "$0" | sed '$d' ;;
  *.dump|*.dump.age) restore_files "$1" "${2:-}" ;;
  *) restore_all "$1" ;;
esac
