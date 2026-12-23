#!/bin/sh
# Cópia contínua do banco. O Postgres registra cada mudança num diário (WAL); este serviço recebe o diário sem parar e
# guarda, junto com uma cópia-base do banco de tempos em tempos. Com os dois dá para:
#   - perder no máximo cerca de um minuto se o servidor morrer (com a nuvem configurada, a API envia cada trecho);
#   - voltar o banco para um instante escolhido, por exemplo 14:29, um minuto antes de alguém apagar algo por engano:
#       sh deploy/restore.sh --momento "2026-12-23 14:29"
#
# Fica em backups/continuo/IDENTIFICADOR-DO-BANCO/ :
#   base_ROTULO.tar.gz[.age] e base_ROTULO.json   cópia-base e os dados dela (o .json só aparece quando ela já serve)
#   0000000100000000000000A1.gz[.age]             trechos do diário, em sequência
# Cifrado com a mesma chave pública dos backups (painel > Backups). Não substitui o backup diário, que continua.
#
# Nunca atrapalha o banco: se este serviço parar ou o disco encher, o Postgres descarta o diário antigo
# (max_slot_wal_keep_size) e, na volta, uma cópia-base nova é feita.
set -u
umask 077

ROOT=${BACKUP_OUT:-/backups}/continuo
ON=${BACKUP_CONTINUOUS:-true}
DAYS=${BACKUP_CONTINUOUS_DAYS:-7}               # até quantos dias atrás dá para voltar
BASE_DAYS=${BACKUP_CONTINUOUS_BASE_DAYS:-7}     # de quantos em quantos dias faz a cópia-base
EVERY=${BACKUP_CONTINUOUS_SECONDS:-60}          # de quantos em quantos segundos fecha um trecho do diário
RATE=${BACKUP_CONTINUOUS_RATE:-100M}            # velocidade máxima da cópia-base, para não pesar na operação
MIN_FREE=${BACKUP_CONTINUOUS_MIN_FREE_MB:-5120} # com menos espaço livre que isto, a cópia contínua para
RETRY=${BACKUP_CONTINUOUS_RETRY:-600}           # espera depois de uma cópia-base que falhou
OWNER=${BACKUP_FILE_OWNER:-}
RCPT=${BACKUP_AGE_RECIPIENT:-}
HOUR=${BACKUP_HOUR:-3}
SLOT=omnidesk_continuo
MAX_WAL=$(printf %s "${BACKUP_CONTINUOUS_MAX_WAL:-4GB}" | tr -cd '0-9kMGTB')
ID=""; OUT=""; IN=""; RECV=""; BASE=""; ERROR=""; RCPT_OK=1
SAFE=0; LAST_SNAP=""; PENDING=""; PENDING_AT=0; PENDING_SNAP=""
NEXT_BASE=0; NEXT_CLOSE=0; NEXT_STATE=0; NEXT_CHECK=0; NEXT_TOOLS=0; PAUSED=0
export LC_MESSAGES=C

log() { echo "$(date '+%Y-%m-%d %H:%M:%S') [continuo] $*"; }
db() { psql -qtAX -v ON_ERROR_STOP=1 -c "$1" 2>/dev/null; }
now() { date +%s; }
iso() { if [ "${1:-0}" -gt 0 ]; then printf '"%s"' "$(date -u -d "@$1" +%Y-%m-%dT%H:%M:%SZ)"; else printf null; fi; }
own() { [ -z "$OWNER" ] || chown "$OWNER" "$@"; }
json() { sed -n "s/.*\"$2\":\"\{0,1\}\([^\",}]*\).*/\1/p" "$1"; } # valor de um campo simples dos nossos .json
free_mb() { df -Pm "$ROOT" | awk 'NR == 2 { print $4 }'; }
bases() { ls "$OUT" | grep '^base_.*\.json$'; }

stop_receiver() { [ -z "$RECV" ] || { kill "$RECV" 2>/dev/null; wait "$RECV" 2>/dev/null; RECV=""; }; }
stop_base() { [ -z "$BASE" ] || { kill "$BASE" 2>/dev/null; wait "$BASE" 2>/dev/null; BASE=""; }; }
finish() { stop_receiver; stop_base; exit 0; }
trap finish TERM INT

# Chave pública do painel (a mesma dos backups). Sem banco, vale a última conhecida.
load_key() {
  [ "$(db "SELECT to_regclass('public.backup_settings') IS NOT NULL")" = t ] || return 0
  row=$(db "SELECT coalesce(\"ageRecipient\", '') || '|' || hour FROM backup_settings WHERE id = 1") || return 0
  [ -n "$row" ] || return 0
  k=$(printf '%s' "${row%|*}" | tr -cd '0-9a-z'); [ -z "$k" ] || RCPT=$k
  HOUR=${row#*|}
}

need_tools() {
  if [ -z "$RCPT" ] || command -v age >/dev/null 2>&1; then RCPT_OK=1; case "$ERROR" in *"o age"*) ERROR="" ;; esac; return 0; fi
  RCPT_OK=0
  [ "$(now)" -ge "$NEXT_TOOLS" ] || return 1
  NEXT_TOOLS=$(($(now) + 60))
  if apk add --no-cache age >/dev/null 2>&1; then RCPT_OK=1; else ERROR="não consegui instalar o age, que cifra a cópia"; return 1; fi
}

# Guarda um arquivo (cifrado, se houver chave) com o nome definitivo só quando está inteiro e no disco.
done_as() { own "$1.tmp" && sync "$1.tmp" && mv "$1.tmp" "$1"; }
seal() { # $1 = origem, $2 = destino sem .age
  if [ -n "$RCPT" ]; then age -r "$RCPT" -o "$2.age.tmp" "$1" && done_as "$2.age"
  else cp "$1" "$2.tmp" && done_as "$2"; fi
}

# Nome de um trecho: 8 dígitos hexa da linha do tempo, 8 do bloco e 8 da posição (00 a FF).
line_of() { printf %s "$1" | cut -c1-8; }
seg_no() { echo $((0x$(printf %s "$1" | cut -c9-16) * 256 + 0x$(printf %s "$1" | cut -c17-24))); }

# Sequência atual sem buracos: "primeiro último". Um buraco começa outra, e a cópia-base de antes não alcança além dele.
chain() { cat "$OUT/.sequencia" 2>/dev/null || true; }
set_chain() { echo "$1 $2" > "$OUT/.sequencia.tmp" && mv "$OUT/.sequencia.tmp" "$OUT/.sequencia"; }
# O trecho $1 está dentro da sequência $2 a $3?
within() { [ -n "${3:-}" ] && [ "$(line_of "$1")" = "$(line_of "$2")" ] && [ "$(seg_no "$1")" -ge "$(seg_no "$2")" ] && [ "$(seg_no "$1")" -le "$(seg_no "$3")" ]; }

take_segments() {
  [ "$RCPT_OK" = 1 ] || return 1
  for f in "$IN"/*; do
    [ -f "$f" ] || continue
    n=$(basename "$f")
    case "$n" in
      *.partial|*.tmp) ;;
      *.history|*.history.gz) seal "$f" "$OUT/$n" && rm -f -- "${f:?}" ;;
      *.gz)
        s=${n%.gz}
        seal "$f" "$OUT/$n" || { ERROR="não consegui gravar o trecho $s"; return 1; }
        set -- $(chain)
        if within "$s" "$@"; then : # reenviado pelo banco depois de uma reconexão
        elif [ -n "${2:-}" ] && [ "$(line_of "$2")" = "$(line_of "$s")" ] && [ "$(($(seg_no "$2") + 1))" = "$(seg_no "$s")" ]; then set_chain "$1" "$s"
        else
          [ -z "${2:-}" ] || log "faltam trechos entre $2 e $s: uma cópia-base nova será feita"
          set_chain "$s" "$s"
        fi || return 1
        rm -f -- "${f:?}" ;;
    esac
  done
}

# Confere se nenhum trecho da sequência foi apagado por fora. Se foi, começa outra (e faz outra cópia-base).
check_chain() {
  set -- $(chain); [ -n "${2:-}" ] || return 0
  want=$(($(seg_no "$2") - $(seg_no "$1") + 1))
  have=$(ls "$OUT" | awk -v a="$1" -v b="$2" '/^[0-9A-F]+\.gz(\.age)?$/ && length($0) >= 27 { s = substr($0, 1, 24); if (s != p && s >= a && s <= b) n++; p = s } END { print n + 0 }')
  [ "$have" -ge "$want" ] || { log "há $have de $want trechos em $OUT: arquivos foram apagados; uma cópia-base nova será feita"; rm -f -- "${OUT:?}/.sequencia"; }
}

# Mais nova cópia-base que serve para o presente: na sequência atual e cifrada com a chave atual.
good_base() {
  set -- $(chain); [ -n "${2:-}" ] || return 0
  for j in $(bases | sort -r); do
    s=$(json "$OUT/$j" startWal)
    if within "$s" "$@" && [ "$(json "$OUT/$j" key)" = "${RCPT:--}" ] && [ -f "$OUT/$(json "$OUT/$j" file)" ]; then echo "$j"; return 0; fi
  done
}

make_base() { # em segundo plano: o diário continua sendo guardado enquanto isso
  ts=$(date +%Y-%m-%d_%H%M%S); f="base_$ts.tar.gz"; [ -z "$RCPT" ] || f="$f.age"
  t0=$(now); fail="$OUT/.base.erro"
  a=$(db "SELECT pg_walfile_name(pg_current_wal_lsn())")   # a cópia começa neste trecho ou depois
  { pg_basebackup -D - -Ft -X none -c fast -r "$RATE" -l "omnidesk $ts" -v -w 2>"$OUT/.base.log" || : > "$fail"; } | gzip -3 \
    | { if [ -n "$RCPT" ]; then age -r "$RCPT" -o "$OUT/$f.tmp"; else cat > "$OUT/$f.tmp"; fi || : > "$fail"; }
  t1=$(($(now) + 1))                                       # dá para voltar a partir daqui: o segundo seguinte ao fim
  b=$(db "SELECT pg_walfile_name(pg_switch_wal())")        # e termina neste trecho ou antes
  if [ -e "$fail" ] || [ -z "$a" ] || [ -z "$b" ] || ! done_as "$OUT/$f"; then
    log "a cópia-base falhou: $(tail -c 300 "$OUT/.base.log" | tr '\n' ' ')"; rm -f -- "${OUT:?}/${f:?}.tmp"; return 1
  fi
  enc=false; [ -z "$RCPT" ] || enc=true
  printf '{"label":"%s","file":"%s","bytes":%s,"sha256":"%s","startWal":"%s","endWal":"%s","startedAt":%s,"finishedAt":%s,"at":%s,"encrypted":%s,"key":"%s"}\n' \
    "$ts" "$f" "$(stat -c %s "$OUT/$f")" "$(sha256sum "$OUT/$f" | cut -d' ' -f1)" "$a" "$b" "$(iso "$t0")" "$(iso "$(now)")" "$t1" "$enc" "${RCPT:--}" > "$OUT/.base.json.tmp"
  mv "$OUT/.base.json.tmp" "$OUT/.base.json"
}

tend_base() {
  if [ -n "$BASE" ] && ! kill -0 "$BASE" 2>/dev/null; then
    wait "$BASE" 2>/dev/null; BASE=""
    [ -f "$OUT/.base.json" ] || { ERROR="a cópia-base do banco falhou (veja os logs do serviço wal)"; NEXT_BASE=$(($(now) + RETRY)); }
  fi
  # Pronta, mas só serve quando o diário gerado durante a cópia também estiver guardado.
  if [ -f "$OUT/.base.json" ]; then
    set -- $(chain); s=$(json "$OUT/.base.json" startWal); e=$(json "$OUT/.base.json" endWal); l=$(json "$OUT/.base.json" label)
    if within "$s" "$@" && within "$e" "$@"; then
      own "$OUT/.base.json"; mv "$OUT/.base.json" "$OUT/base_$l.json"; log "cópia-base $l pronta"; ERROR=""; clean
    elif [ -n "${2:-}" ] && [ "$(seg_no "$2")" -ge "$(seg_no "$e")" ]; then # já chegou até o fim dela e o começo ficou de fora
      log "a cópia-base $l ficou sem parte do diário; outra será feita"
      f=$(json "$OUT/.base.json" file); rm -f -- "${OUT:?}/${f:?}" "${OUT:?}/.base.json"
    fi
    return 0
  fi
  [ -z "$BASE" ] && [ "$(now)" -ge "$NEXT_BASE" ] || return 0
  g=$(good_base)
  if [ -n "$g" ]; then
    old=$(($(now) - $(json "$OUT/$g" at)))
    [ "$old" -ge $((BASE_DAYS * 86400)) ] || return 0
    # Vencida: espera o horário do backup, no máximo mais um dia.
    [ "$(date +%H)" -eq "$HOUR" ] || [ "$old" -ge $((BASE_DAYS * 86400 + 86400)) ] || return 0
  fi
  size=$(db "SELECT ceil(sum(pg_database_size(oid)) / 1048576 / 2) FROM pg_database"); [ -n "$size" ] || return 0
  [ "$(free_mb)" -ge $((MIN_FREE + size)) ] || { ERROR="sem espaço em disco para a cópia-base do banco"; NEXT_BASE=$(($(now) + RETRY)); return 0; }
  log "fazendo uma cópia-base do banco"
  rm -f -- "${OUT:?}/.base.erro"
  make_base & BASE=$!
}

# Guarda a cópia-base mais nova que já existia no começo do prazo, e tudo dali para frente.
clean() {
  limit=$(($(now) - DAYS * 86400)); keep=""
  for j in $(bases); do [ "$(json "$OUT/$j" at)" -gt "$limit" ] || keep=$j; done
  [ -n "$keep" ] || keep=$(bases | head -1)
  [ -n "$keep" ] || return 0
  from=$(json "$OUT/$keep" startWal)
  ls "$OUT" | awk -v keep="${keep%.json}" -v from="$from" '
    /^base_/ { if (substr($0, 1, 22) < keep) print }
    /^[0-9A-F]+\.gz(\.age)?$/ && length($0) >= 27 { if (substr($0, 1, 24) < from) print }' | while read -r f; do rm -f -- "${OUT:?}/${f:?}"; done
}

# Bancos anteriores (depois de uma restauração num servidor novo): saem quando passa o prazo.
clean_old() {
  for d in "$ROOT"/[0-9]*/; do
    [ -d "$d" ] && [ "${d%/}" != "$OUT" ] || continue
    [ -z "$(find "$d" -type f -mtime -"$((DAYS + 1))" | head -1)" ] || continue
    log "apagando a cópia contínua do banco anterior $(basename "$d") (prazo vencido)"
    find "${d:?}" -type f -delete; find "${d:?}" -depth -type d -exec rmdir {} \;
  done
}

limit_wal() {
  [ "$(db "SELECT setting::bigint = pg_size_bytes('$MAX_WAL') / 1048576 FROM pg_settings WHERE name = 'max_slot_wal_keep_size'")" != t ] || return 0
  db "ALTER SYSTEM SET max_slot_wal_keep_size = '$MAX_WAL'" && db "SELECT pg_reload_conf()" >/dev/null && sleep 1
  [ "$(db "SELECT setting::bigint > 0 FROM pg_settings WHERE name = 'max_slot_wal_keep_size'")" = t ]
}
drop_slot() { db "SELECT pg_drop_replication_slot(slot_name) FROM pg_replication_slots WHERE slot_name = '$SLOT' AND NOT active" >/dev/null; }

ensure_receiver() {
  if [ -n "$RECV" ]; then kill -0 "$RECV" 2>/dev/null && return 0; wait "$RECV" 2>/dev/null; RECV=""; fi
  id=$(db "SELECT system_identifier FROM pg_control_system()"); [ -n "$id" ] || { ERROR="sem conexão com o banco"; return 1; }
  [ -z "$ID" ] || [ "$ID" = "$id" ] || { log "o banco foi trocado: recomeçando"; finish; }
  if [ -z "$ID" ]; then
    ID=$id; OUT="$ROOT/$ID"; IN="$OUT/.chegando"; mkdir -p "$IN"; own "$OUT"
    # Sobras de uma interrupção: o que ficou pela metade e cópia-base que não chegou a servir.
    find "$OUT" -maxdepth 1 -type f \( -name '*.tmp' -o -name '.base.*' \) -delete
    for t in "$OUT"/base_*.tar.gz*; do l=$(basename "$t" | cut -c1-22); [ ! -f "$t" ] || [ -f "$OUT/$l.json" ] || rm -f -- "${t:?}"; done
  fi
  case "$(db "SELECT coalesce(wal_status, 'novo') FROM pg_replication_slots WHERE slot_name = '$SLOT'")" in
    '') # Recomeço. Guarda antes o que já tinha chegado: o recebedor retoma a partir do que vê na pasta, e o banco pode já
        # não ter mais aquele ponto.
        take_segments || return 1
        find "$IN" -type f -name '*.partial' -delete
        # O limite fica gravado no banco, e não no compose: vale mesmo que este serviço suma (versão antiga de volta, por
        # exemplo). Sem ele, o banco guardaria o diário à espera desta cópia até encher o disco.
        limit_wal || { ERROR="não consegui limitar o diário guardado no banco (BACKUP_CONTINUOUS_MAX_WAL=$MAX_WAL)"; return 1; }
        db "SELECT pg_create_physical_replication_slot('$SLOT', true)" >/dev/null || { ERROR="não consegui reservar o diário do banco"; return 1; } ;;
    lost) log "este serviço ficou parado tempo demais e o banco já descartou o diário que faltava"; drop_slot; return 1 ;;
  esac
  pg_receivewal -D "$IN" -S "$SLOT" -Z gzip -n -w 2>"$OUT/.recebendo.log" & RECV=$!
  sleep 1
  kill -0 "$RECV" 2>/dev/null || { ERROR="não consegui receber o diário do banco: $(tail -1 "$OUT/.recebendo.log")"; return 1; }
}

# Fecha o trecho atual do diário quando houve alguma gravação, e anota até que instante está tudo guardado.
close_segment() {
  if [ -n "$PENDING" ]; then
    set -- $(chain)
    if [ -n "${2:-}" ] && [ "$(line_of "$2")" = "$(line_of "$PENDING")" ] && [ "$(seg_no "$2")" -ge "$(seg_no "$PENDING")" ]; then SAFE=$PENDING_AT; LAST_SNAP=$PENDING_SNAP; PENDING=""; fi
  fi
  [ "$(now)" -ge "$NEXT_CLOSE" ] && [ -z "$PENDING" ] || return 0
  NEXT_CLOSE=$(($(now) + EVERY)); t=$(now)
  snap=$(db "SELECT pg_current_snapshot()"); [ -n "$snap" ] || { ERROR="sem conexão com o banco"; return 1; }
  if [ "$snap" = "$LAST_SNAP" ]; then SAFE=$t; return 0; fi
  PENDING=$(db "SELECT pg_walfile_name(pg_switch_wal())"); PENDING_AT=$t; PENDING_SNAP=$snap
}

# Situação, para o painel e para quem for restaurar.
state() {
  first=""; g=""; until=0
  if [ -n "$OUT" ]; then
    g=$(good_base); set -- $(chain)
    # Primeira cópia-base da sequência atual: é até onde dá para voltar sem interrupção.
    for j in $(bases); do if within "$(json "$OUT/$j" startWal)" "$@"; then first=$j; break; fi; done
  fi
  from=0; [ -z "$first" ] || { from=$(json "$OUT/$first" at); until=$SAFE; [ "$until" -ge "$from" ] || until=$from; }
  last=0; [ -z "$g" ] || last=$(json "$OUT/$g" at)
  enc=false; [ -z "$RCPT" ] || enc=true
  making=false; [ -z "$BASE" ] || making=true
  printf '{"on":%s,"system":"%s","checkedAt":%s,"from":%s,"until":%s,"base":%s,"makingBase":%s,"encrypted":%s,"days":%s,"error":"%s"}\n' "$ON" "$ID" "$(iso "$(now)")" \
    "$(iso "$from")" "$(iso "$until")" "$(iso "$last")" "$making" "$enc" "$DAYS" "$(printf %s "$ERROR" | tr -d '"\\\n')" > "$ROOT/estado.json.tmp"
  own "$ROOT/estado.json.tmp"; mv "$ROOT/estado.json.tmp" "$ROOT/estado.json"
}

mkdir -p "$ROOT"; own "$ROOT"
if [ "$ON" != true ]; then
  ON=false; drop_slot; state; log "desligada (BACKUP_CONTINUOUS)"
  while :; do sleep 3600 & wait $!; done
fi

load_key
limit_wal || true # o limite pode ter mudado no .env
log "ligada: guarda os últimos $DAYS dias${RCPT:+, cifrada}"
[ -n "$RCPT" ] || log "AVISO: sem chave pública (painel > Backups) a cópia fica em claro e não vai para a nuvem"
while :; do
  if [ "$(free_mb)" -lt "$MIN_FREE" ]; then
    [ "$PAUSED" = 1 ] || log "PARADA: menos de $MIN_FREE MB livres no disco dos backups"
    PAUSED=1; ERROR="parada: pouco espaço livre no disco dos backups"; stop_receiver; stop_base; drop_slot
  else
    [ "$PAUSED" = 0 ] || { PAUSED=0; ERROR=""; log "há espaço de novo: retomando"; }
    need_tools
    if ensure_receiver; then
      case "$ERROR" in "sem conexão"*|"não consegui re"*|"não consegui gravar"*) ERROR="" ;; esac
      take_segments && close_segment; tend_base
    fi
  fi
  if [ "$(now)" -ge "$NEXT_STATE" ]; then NEXT_STATE=$(($(now) + (EVERY < 15 ? EVERY : 15))); state; load_key; fi
  if [ -n "$OUT" ] && [ "$(now)" -ge "$NEXT_CHECK" ]; then NEXT_CHECK=$(($(now) + 3600)); check_chain; clean; clean_old; fi
  sleep 2 & wait $!
done
