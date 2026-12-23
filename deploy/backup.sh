#!/bin/sh
# Backup do OmniDesk: o que não dá para reconstruir. A aplicação em si não entra (ela volta do GitHub com
# deploy/update.sh). Cada backup gera, com o mesmo carimbo de data e hora (AAAA-MM-DD_HHMMSS):
#   omni_*.dump      banco inteiro: conversas, mensagens, contatos, usuários, fluxos, configurações, auditoria,
#                    e as chaves de API e tokens dos canais (gravados cifrados no próprio banco)
#   keys_*.tar.gz    chaves e segredos do servidor (o .env, com a DATA_ENCRYPTION_KEY). SÓ em backup cifrado
#   media_*.tar.gz   anexos (fotos, áudios, documentos, gravações) — opcional, ligado por padrão
#   logs_*.tar.gz    logs da API e do Caddy e a trilha de auditoria em CSV — opcional, desligado por padrão
#   manifest_*.json  o que tem no backup, versão da aplicação e tamanhos (sem segredos, nunca cifrado)
#   checksums_*.sha256  conferência de integridade (sha256 de cada arquivo)
# As opções vêm do painel (Administração > Backups, tabela backup_settings); as variáveis BACKUP_* abaixo só valem
# enquanto o painel não tiver sido configurado. Com a chave pública age1..., todos os arquivos de dados saem cifrados
# (.age) e só abrem com a chave privada, que fica fora do servidor. Se o painel tiver um destino na nuvem, a API envia
# cada backup cifrado para lá assim que ele termina.
#
# Uso:
#   backup.sh now          faz um backup agora
#   backup.sh loop         serviço: backup diário na hora configurada e os pedidos feitos pelo painel
#   backup.sh once         atende os pedidos do painel que estiverem na fila e sai
#   backup.sh verify ROTULO  confere a integridade de um backup (ex.: verify 2026-12-15_030000)
set -eu
umask 077

DIR=${BACKUP_OUT:-/backups}
INCLUDE_KEYS=${BACKUP_INCLUDE_KEYS:-true}
MEDIA_DIR=${BACKUP_MEDIA_DIR:-/media}
LOG_DIRS=${BACKUP_LOG_DIRS:-/logs/api /logs/caddy}
ENV_FILE=${BACKUP_ENV_FILE:-/secrets/omnidesk.env}
APP_DIR=${BACKUP_APP_DIR:-/project}   # só para registrar a versão da aplicação no manifesto
OWNER=${BACKUP_FILE_OWNER:-}          # dono dos arquivos (ex.: 1000:1000), para a API conseguir ler e enviar à nuvem
POLL=${BACKUP_POLL_SECONDS:-20}
LOG_FILE="$DIR/backup.log"
# Valores do ambiente; load_settings troca pelos do painel quando houver.
KEEP=${BACKUP_KEEP_DAYS:-14}
RCPT=${BACKUP_AGE_RECIPIENT:-}
HOUR=${BACKUP_HOUR:-3}
WITH_MEDIA=${BACKUP_INCLUDE_MEDIA:-true}
WITH_LOGS=${BACKUP_INCLUDE_LOGS:-false}
CLOUD=false

log() {
  line="$(date '+%Y-%m-%d %H:%M:%S') [backup] $*"
  echo "$line"
  echo "$line" >> "$LOG_FILE" 2>/dev/null || true
}

# Ferramentas: age (cifrar) e GNU tar (o tar do busybox não tem --exclude confiável).
need_tools() {
  missing=""
  if [ -n "$RCPT" ] && ! command -v age >/dev/null 2>&1; then missing="$missing age"; fi
  if ! tar --version 2>/dev/null | grep -q GNU; then missing="$missing tar"; fi
  [ -z "$missing" ] && return 0
  command -v apk >/dev/null 2>&1 && apk add --no-cache $missing >/dev/null 2>&1 && return 0
  log "não consegui instalar:$missing"
  return 1
}

# ---- Registro no banco (tabela backup_runs, criada pela API). Se não existir, o backup segue sem registro. ----
db() { psql -qtAX -v ON_ERROR_STOP=1 "$@" 2>/dev/null; }
has_table() { [ "$(db -c "SELECT to_regclass('public.backup_runs') IS NOT NULL")" = "t" ]; }

# Configuração do painel (linha única de backup_settings). Lida antes de cada backup.
load_settings() {
  [ "$(db -c "SELECT to_regclass('public.backup_settings') IS NOT NULL")" = "t" ] || return 0
  row=$(db -F'|' -c "SELECT coalesce(\"ageRecipient\", ''), \"includeMedia\", \"includeLogs\", hour, \"keepDays\", coalesce(destination->>'type', 'none') FROM backup_settings WHERE id = 1") || return 0
  [ -n "$row" ] || return 0
  IFS='|' read -r r m l h k t <<EOF_ROW
$row
EOF_ROW
  r=$(printf '%s' "$r" | tr -cd '0-9a-z')
  [ -n "$r" ] && RCPT=$r
  [ "$m" = t ] && WITH_MEDIA=true || WITH_MEDIA=false
  [ "$l" = t ] && WITH_LOGS=true || WITH_LOGS=false
  case "$h" in ''|*[!0-9]*) ;; *) HOUR=$h ;; esac
  case "$k" in ''|*[!0-9]*) ;; *) KEEP=$k ;; esac
  [ "$t" = s3 ] && CLOUD=true || CLOUD=false
}

db_start() { # $1 = id existente (pedido do painel) ou vazio; $2 = origem
  if [ -n "$1" ]; then echo "$1"; return; fi
  has_table || { echo ""; return; }
  db -c "INSERT INTO backup_runs (status, \"trigger\", \"startedAt\") VALUES ('running', '$2', now()) RETURNING id" || echo ""
}

db_finish() { # $1 id, $2 status, $3 label, $4 erro, $5 componentes (json), $6 cifrado, $7 chaves, $8 versão, $9 nuvem
  [ -n "$1" ] || return 0
  up=""; [ "$2" = ok ] && [ "${9:-false}" = true ] && up=pending
  db -v id="$1" -v st="$2" -v label="$3" -v err="$4" -v comp="$5" -v enc="$6" -v keys="$7" -v ver="$8" -v up="$up" <<'SQL' >/dev/null || log "AVISO: não consegui registrar o resultado no banco"
UPDATE backup_runs SET status = :'st', label = NULLIF(:'label', ''), error = NULLIF(:'err', ''),
  components = NULLIF(:'comp', '')::jsonb, encrypted = :'enc'::boolean, "keysIncluded" = :'keys'::boolean,
  "appVersion" = NULLIF(:'ver', ''), "uploadStatus" = NULLIF(:'up', ''), "finishedAt" = now()
WHERE id = :'id'::uuid;
SQL
}

# Pega o próximo pedido do painel (só um serviço de backup por vez consegue pegar cada pedido).
claim_request() {
  has_table || return 0
  db <<'SQL' || true
UPDATE backup_runs SET status = 'running', "startedAt" = now()
WHERE id = (SELECT id FROM backup_runs WHERE status = 'requested' ORDER BY "createdAt" LIMIT 1 FOR UPDATE SKIP LOCKED)
RETURNING id;
SQL
}

# ---- Arquivos ----
# Grava a saída de um comando em $1 (cifrando se houver chave pública). Escreve em .tmp e renomeia no fim,
# então um backup pela metade nunca fica com nome de backup pronto. Imprime o nome final.
save() {
  out=$1; shift
  if [ -n "$RCPT" ]; then
    { "$@" 2>>"$ERR" || : > "$out.fail"; } | age -r "$RCPT" -o "$out.age.tmp" 2>>"$ERR" || : > "$out.fail"
    final="$out.age"
  else
    { "$@" 2>>"$ERR" || : > "$out.fail"; } > "$out.tmp"
    final="$out"
  fi
  if [ -e "$out.fail" ]; then rm -f "$out.fail" "$final.tmp"; return 1; fi
  mv "$final.tmp" "$final"
  echo "$final"
}

app_version() {
  ver=$(sed -n 's/^ *"version": *"\([^"]*\)".*/\1/p' "$APP_DIR/apps/api/package.json" 2>/dev/null | head -1)
  head=$(cat "$APP_DIR/.git/HEAD" 2>/dev/null || true)
  case "$head" in
    "ref: "*)
      ref=${head#ref: }
      commit=$(cat "$APP_DIR/.git/$ref" 2>/dev/null || sed -n "s| $ref\$||p" "$APP_DIR/.git/packed-refs" 2>/dev/null | head -1) ;;
    *) commit=$head ;;
  esac
  commit=$(printf '%s' "$commit" | cut -c1-12 | tr -cd '0-9a-f')
  printf '%s' "${ver:-?}${commit:+ ($commit)}"
}

dump_audit() { # trilha de auditoria legível (também está no dump do banco)
  psql -qtAX -v ON_ERROR_STOP=1 -c "\copy (SELECT \"createdAt\", \"tenantId\", \"userId\", action, entity, \"entityId\", ip, meta FROM audit_logs ORDER BY \"createdAt\") TO STDOUT WITH CSV HEADER"
}

# Compacta uma pasta em uso. Com a operação rodando, gravações e logs são escritos e apagados durante a cópia: o tar
# avisa isso saindo com 1 ("mudou enquanto era lido", "sumiu") e o que mudou entra no próximo backup. Só 2 é erro.
tar_live() {
  tar "$@" || [ $? -eq 1 ]
}

tar_logs() { # $1 = pasta de trabalho com o CSV da auditoria; logs entram por links (tar -h segue os links)
  for d in $LOG_DIRS; do [ -d "$d" ] && ln -s "$d" "$1/$(basename "$d")"; done
  cp "$LOG_FILE" "$1/backup.log" 2>/dev/null || true
  tar_live -czhf - -C "$1" .
}

tar_keys() { # $1 = pasta de trabalho
  cp "$ENV_FILE" "$1/omnidesk.env"
  cat > "$1/LEIA-ME.txt" <<'TXT'
Chaves e segredos do servidor OmniDesk (o arquivo .env).
- DATA_ENCRYPTION_KEY abre as mensagens e os anexos deste backup. Sem ela, o banco restaurado fica ilegível.
- Para montar um servidor novo, copie omnidesk.env para a raiz do projeto como .env (permissão 600).
- Guarde a chave privada do age (que abriu este arquivo) num cofre de senhas e numa cópia offline.
TXT
  tar -czf - -C "$1" omnidesk.env LEIA-ME.txt
}

# Faz um backup. $1 = id do registro (vazio para criar), $2 = origem (scheduled/manual)
run() {
  load_settings
  need_tools || { db_finish "${1:-}" failed "" "Faltam ferramentas no serviço de backup (veja backup.log)" "" false false ""; return 1; }
  id=$(db_start "${1:-}" "$2")
  ts=$(date +%Y-%m-%d_%H%M%S)
  ERR=$(mktemp)
  work=$(mktemp -d)
  enc=false; [ -n "$RCPT" ] && enc=true
  keys=false
  ver=$(app_version)
  files=""
  comps=""
  fail=""
  note=""

  add() { # $1 nome, $2 arquivo
    bytes=$(wc -c < "$2" | tr -d ' ')
    sum=$(sha256sum "$2" | cut -d' ' -f1)
    files="$files $(basename "$2")"
    comps="$comps${comps:+,}{\"name\":\"$1\",\"file\":\"$(basename "$2")\",\"bytes\":$bytes,\"sha256\":\"$sum\"}"
  }

  # Contagens antes do dump: o teste de restauração compara com o banco restaurado.
  counts=$(psql -qtAX -F: -c "SELECT '\"tenants\"', count(*) FROM tenants UNION ALL SELECT '\"users\"', count(*) FROM users
    UNION ALL SELECT '\"contacts\"', count(*) FROM contacts UNION ALL SELECT '\"conversations\"', count(*) FROM conversations
    UNION ALL SELECT '\"messages\"', count(*) FROM messages UNION ALL SELECT '\"audit_logs\"', count(*) FROM audit_logs" 2>>"$ERR" | paste -sd, -) || counts=""

  if f=$(save "$DIR/omni_$ts.dump" pg_dump -Fc); then add database "$f"; else fail="banco de dados"; fi

  if [ -z "$fail" ] && [ "$WITH_MEDIA" = true ] && [ -d "$MEDIA_DIR" ]; then
    if f=$(save "$DIR/media_$ts.tar.gz" tar_live -czf - -C "$MEDIA_DIR" .); then add media "$f"; else fail="anexos"; fi
  fi

  if [ -z "$fail" ]; then
    if [ "$INCLUDE_KEYS" != "true" ]; then
      note="chaves fora do backup (BACKUP_INCLUDE_KEYS=false)"
    elif [ -z "$RCPT" ]; then
      note="chaves fora do backup: só entram em backup cifrado (configure a chave pública no painel)"
    elif [ ! -f "$ENV_FILE" ]; then
      note="chaves fora do backup: arquivo $ENV_FILE não encontrado"
    elif mkdir "$work/keys" && f=$(save "$DIR/keys_$ts.tar.gz" tar_keys "$work/keys"); then
      add keys "$f"; keys=true
    else
      fail="chaves"
    fi
  fi

  if [ -z "$fail" ] && [ "$WITH_LOGS" = true ]; then
    mkdir "$work/logs"
    if dump_audit > "$work/logs/auditoria.csv" 2>>"$ERR" && f=$(save "$DIR/logs_$ts.tar.gz" tar_logs "$work/logs"); then
      add logs "$f"
    else
      fail="logs"
    fi
  fi

  rm -rf "$work"

  if [ -n "$fail" ]; then
    detail=$(tail -c 400 "$ERR" | tr '\n' ' ')
    rm -f "$ERR"
    for x in $files; do rm -f "$DIR/$x"; done
    log "FALHOU ($fail) $ts: $detail"
    db_finish "$id" failed "" "Falhou ao salvar: $fail. $detail" "" "$enc" false "$ver"
    return 1
  fi
  rm -f "$ERR"

  (cd "$DIR" && sha256sum $files > "checksums_$ts.sha256")
  cat > "$DIR/manifest_$ts.json.tmp" <<JSON
{"label":"$ts","createdAt":"$(date -u +%Y-%m-%dT%H:%M:%SZ)","trigger":"$2","appVersion":"$ver","encrypted":$enc,"keysIncluded":$keys,"counts":{$counts},"components":[$comps]}
JSON
  mv "$DIR/manifest_$ts.json.tmp" "$DIR/manifest_$ts.json"
  if [ -n "$OWNER" ]; then
    (cd "$DIR" && chown "$OWNER" $files "checksums_$ts.sha256" "manifest_$ts.json") || log "AVISO: não consegui passar os arquivos para $OWNER"
  fi

  cloud=false
  if [ "$CLOUD" = true ]; then
    if [ "$enc" = true ]; then cloud=true; else note="${note:+$note; }não enviado à nuvem: só backup cifrado vai para a nuvem"; fi
  fi
  db_finish "$id" ok "$ts" "$note" "[$comps]" "$enc" "$keys" "$ver" "$cloud"
  log "ok $ts${RCPT:+ (cifrado)}${note:+ — $note}"
  cleanup
}

# Apaga as cópias locais mais antigas que KEEP dias (as da nuvem têm prazo próprio) e sobras de backups interrompidos.
cleanup() {
  find "$DIR" -maxdepth 1 -type f \( -name 'omni_*' -o -name 'media_*' -o -name 'keys_*' -o -name 'logs_*' \
    -o -name 'app_*' -o -name 'manifest_*' -o -name 'checksums_*' \) ! -name '*.tmp' -mtime +"$KEEP" -delete
  find "$DIR" -maxdepth 1 -type f \( -name '*.tmp' -o -name '*.fail' \) -mmin +720 -delete
}

verify() {
  label=${1:?informe o rótulo do backup, ex.: 2026-12-15_030000}
  [ -f "$DIR/checksums_$label.sha256" ] || { echo "Backup $label não encontrado em $DIR"; return 1; }
  (cd "$DIR" && sha256sum -c "checksums_$label.sha256")
}

mkdir -p "$DIR"
chmod 711 "$DIR" 2>/dev/null || true  # a API (outro usuário) só precisa ver se os arquivos existem
case "${1:-now}" in
  verify) verify "${2:-}" ;;
  now)
    run "" manual ;;
  once)
    while id=$(claim_request) && [ -n "$id" ]; do run "$id" manual || true; done ;;
  loop)
    load_settings
    [ -z "$RCPT" ] && log "AVISO: sem chave pública (painel > Backups) os backups ficam em claro e sem as chaves"
    # Backup que estava rodando quando o serviço caiu não vai terminar: marca como falho.
    has_table && db -c "UPDATE backup_runs SET status = 'failed', error = 'Interrompido: o serviço de backup reiniciou', \"finishedAt\" = now() WHERE status = 'running'" >/dev/null || true
    last=""
    while true; do
      while id=$(claim_request) && [ -n "$id" ]; do run "$id" manual || true; done
      load_settings
      if [ "$(date +%H)" -eq "$HOUR" ] && [ "$(date +%Y%m%d)" != "$last" ]; then
        run "" scheduled || true
        last=$(date +%Y%m%d)
      fi
      sleep "$POLL"
    done ;;
  *) echo "Uso: backup.sh now|loop|once|verify ROTULO"; exit 2 ;;
esac
