#!/bin/sh
# Backup do OmniDesk: o que não dá para reconstruir. A aplicação em si não entra (ela volta do GitHub com
# deploy/update.sh). Cada backup gera, com o mesmo carimbo de data e hora (AAAA-MM-DD_HHMMSS):
#   omni_*.dump      banco inteiro: conversas, mensagens, contatos, usuários, fluxos, configurações, auditoria,
#                    e as chaves de API e tokens dos canais (gravados cifrados no próprio banco)
#   keys_*.tar.gz    chaves e segredos do servidor (o .env, com a DATA_ENCRYPTION_KEY). SÓ em backup cifrado
#   medialist_*      anexos (fotos, áudios, documentos, gravações) — opcional, ligado por padrão: a lista completa, com
#                    a parte em que cada um está
#   media_*-N.tar    parte de anexos: SÓ os que ainda não estavam em nenhuma parte. O backup de hoje usa as partes dos
#                    dias anteriores, e uma parte só é apagada quando nenhum backup guardado precisa dela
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
# Anexos: tamanho máximo de cada parte, e quantos dias um anexo apagado do sistema ainda pode ficar dentro de uma parte
# em uso (depois disso a parte é refeita sem ele).
PART_MB=${BACKUP_MEDIA_PART_MB:-20480}
REWRITE_DAYS=${BACKUP_MEDIA_REWRITE_DAYS:-30}
# Uma parte serve a vários backups, então um defeito no disco atingiria todos: cada uma é relida por inteiro neste
# intervalo (dias) e, se estragou, o que estava nela é copiado de novo.
CHECK_DAYS=${BACKUP_MEDIA_CHECK_DAYS:-7}
# Controle do que já foi copiado. Se sumir, o próximo backup copia tudo de novo, e nada se perde.
TAB=$(printf '\t')
INDEX="$DIR/.anexos"         # caminho, tamanho e parte de cada anexo
PARTS="$DIR/.anexos-partes"  # parte, tamanho, sha256, chave usada, desde quando tem anexo apagado (0 = não tem), última releitura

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

db_finish() { # $1 id, $2 status, $3 label, $4 erro, $5 componentes (json), $6 cifrado, $7 chaves, $8 versão, $9 nuvem, $10 partes (json)
  [ -n "$1" ] || return 0
  up=""; [ "$2" = ok ] && [ "${9:-false}" = true ] && up=pending
  db -v id="$1" -v st="$2" -v label="$3" -v err="$4" -v comp="$5" -v enc="$6" -v keys="$7" -v ver="$8" -v up="$up" -v parts="${10:-}" <<'SQL' >/dev/null || log "AVISO: não consegui registrar o resultado no banco"
UPDATE backup_runs SET status = :'st', label = NULLIF(:'label', ''), error = NULLIF(:'err', ''),
  components = NULLIF(:'comp', '')::jsonb, "mediaParts" = NULLIF(:'parts', '')::jsonb, encrypted = :'enc'::boolean, "keysIncluded" = :'keys'::boolean,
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

# ---- Anexos: só o que é novo ----
# Um anexo nunca muda depois de gravado (nome único, conteúdo cifrado pela aplicação): basta copiar cada um uma vez.

# Lista a pasta: caminho e tamanho, em ordem de pasta e nome. Pasta que não dá para ler é erro, e não "arquivo apagado".
list_media() (
  cd "$MEDIA_DIR" || exit 1
  find . -type d > "$work/pastas" && LC_ALL=C sort -o "$work/pastas" "$work/pastas" || exit 1
  while IFS= read -r d; do
    try=1
    until find "$d" -maxdepth 1 -type f ! -name '*.tmp' -exec stat -c '%s %n' {} + > "$work/pasta"; do
      [ -d "$d" ] || { : > "$work/pasta"; break; }         # a pasta sumiu
      [ "$try" -lt 3 ] || exit 1                            # um anexo pode ser apagado no meio da leitura: lê de novo
      try=$((try + 1)); sleep 1
    done
    awk '{ i = index($0, " "); print substr($0, i + 3) "\t" substr($0, 1, i - 1) }' "$work/pasta" > "$work/pasta.2" && LC_ALL=C sort "$work/pasta.2" || exit 1
  done < "$work/pastas"
)

# Partes que ainda servem: o arquivo está lá, inteiro, cifrado com a chave atual e sem anexo apagado há tempo demais.
# As com defeito vão para $work/ruins, para o aviso aparecer no painel.
good_parts() {
  : > "$work/ruins"
  [ -f "$PARTS" ] || return 0
  now=$(date +%s); limit=$((now - REWRITE_DAYS * 86400))
  # Relê as que estão há mais tempo sem conferir, no máximo uma fração por backup: a leitura fica dividida entre os dias.
  LC_ALL=C sort -t "$TAB" -k6,6n "$PARTS" > "$work/por-data" || return 1
  awk -F'\t' -v before="$((now - CHECK_DAYS * 86400 + 43200))" -v days="$CHECK_DAYS" '
    { f[NR] = $1; at[NR] = $6 } END { max = int((NR + days - 1) / (days > 0 ? days : 1)); if (days <= 0) max = NR; for (i = 1; i <= max && i <= NR; i++) if (at[i] <= before) print f[i] }' "$work/por-data" > "$work/reler" || return 1
  while IFS="$TAB" read -r f bytes sum key since at; do
    [ -f "$DIR/$f" ] && [ "$(stat -c %s "$DIR/$f")" = "$bytes" ] || { echo "$f" >> "$work/ruins"; continue; }
    [ "$key" = "${RCPT:--}" ] || continue
    [ "$since" = 0 ] || [ "$since" -gt "$limit" ] || continue
    if grep -qxF "$f" "$work/reler"; then
      [ "$(sha256sum "$DIR/$f" | cut -d' ' -f1)" = "$sum" ] || { echo "$f" >> "$work/ruins"; continue; }
      at=$now
    fi
    printf '%s\t%s\t%s\t%s\t%s\t%s\n' "$f" "$bytes" "$sum" "$key" "$since" "$at"
  done < "$PARTS"
}

# Compara a pasta com o índice (os dois em ordem, sem carregar tudo na memória). Escreve o índice novo, com "+" no lugar
# da parte de quem precisa ser copiado, e em $work/apagados as partes que têm anexo que não existe mais.
compare_media() {
  [ -f "$INDEX" ] && cp "$INDEX" "$work/antes" || : > "$work/antes"
  LC_ALL=C awk -F'\t' -v antes="$work/antes" -v boas="$work/boas" -v apagados="$work/apagados" '
    function folder(p) { match(p, /[^\/]*$/); return RSTART > 1 ? substr(p, 1, RSTART - 2) : "" }
    function before(p, q,  a, b) { a = folder(p) ""; b = folder(q) ""; return a != b ? a < b : (p "") < (q "") }
    function next_old(  l, a) { have = (getline l < antes) > 0; if (have) { split(l, a, "\t"); path = a[1] ""; size = a[2] ""; part = a[3] "" } }
    BEGIN { OFS = "\t"; while ((getline l < boas) > 0) { split(l, g, "\t"); good[g[1]] = 1 } next_old() }
    {
      while (have && path != $1 "" && before(path, $1)) { dead[part] = 1; next_old() }
      if (have && path == $1 "") {
        same = size == $2 "" && (part in good); keep = part
        if (size != $2 "") dead[part] = 1
        next_old()
        if (same) { print $1, $2, keep; next }
      }
      print $1, $2, "+"
    }
    END { while (have) { dead[part] = 1; next_old() } for (p in dead) print p > apagados }' "$work/agora"
}

tar_part() { # $1 = lista de anexos. Sem gzip: o conteúdo já é cifrado e não diminui. Anota em $work/copiados o que entrou.
  : > "$work/copiados"
  tar_live -cvf - --index-file="$work/copiados" --quoting-style=literal -C "$MEDIA_DIR" --no-recursion --verbatim-files-from -T "$1"
}

# Separa os anexos da entrada: os que já foram apagados do sistema vão para $work/sumiram, e os que existem saem.
still_here() {
  while IFS= read -r p; do
    if [ -e "$MEDIA_DIR/$p" ]; then printf '%s\n' "$p"; else printf '%s\n' "$p" >> "$work/sumiram"; fi
  done
}

# Copia os anexos novos em partes e prepara: $work/indice, $work/partes (todas as que este backup usa) e a lista.
# As partes criadas vão para $files, para serem apagadas se o backup falhar.
backup_media() {
  list_media > "$work/agora" 2>>"$ERR" || return 1
  good_parts > "$work/boas" 2>>"$ERR" || return 1
  if [ -s "$work/ruins" ]; then
    note="${note:+$note; }ATENÇÃO: $(paste -sd' ' "$work/ruins") sumiu ou está com defeito (confira o disco); os anexos que estavam nela foram copiados de novo"
  fi
  : > "$work/apagados"
  compare_media > "$work/marcado" 2>>"$ERR" || return 1
  ext=.tar; [ -n "$RCPT" ] && ext=.tar.age
  awk -F'\t' -v max="$((PART_MB * 1048576))" -v pre="media_$ts-" -v ext="$ext" -v dir="$work" '
    BEGIN { OFS = "\t" }
    $3 == "+" { if (!n || (sum && sum + $2 > max)) { if (n) close(dir "/novos." n); n++; sum = 0 } sum += $2; $3 = pre n ext; print $1 > (dir "/novos." n) }
    { print } END { print n + 0 > (dir "/quantas") }' "$work/marcado" > "$work/indice" 2>>"$ERR" || return 1

  : > "$work/criadas"; : > "$work/sumiram"
  n=1; total=$(cat "$work/quantas")
  while [ "$n" -le "$total" ]; do
    try=1
    until f=$(save "$DIR/media_$ts-$n.tar" tar_part "$work/novos.$n"); do
      # Anexo apagado do sistema entre a lista e a cópia: tira da lista e refaz. Qualquer outro erro é falha.
      still_here < "$work/novos.$n" > "$work/restam" || return 1
      cmp -s "$work/restam" "$work/novos.$n" && return 1
      [ "$try" -lt 5 ] || return 1
      mv "$work/restam" "$work/novos.$n"; try=$((try + 1))
    done
    # Confere o que entrou mesmo (o tar segue em frente quando um anexo some bem na hora de abrir).
    awk -v copiados="$work/copiados" 'function nx() { if ((getline k < copiados) <= 0) k = "" } BEGIN { nx() } $0 "" == k "" { nx(); next } { print }' "$work/novos.$n" > "$work/fora" || return 1
    still_here < "$work/fora" > "$work/restam" || return 1
    [ ! -s "$work/restam" ] || { rm -f "$f"; echo "anexos que não entraram na cópia: $(head -3 "$work/restam" | tr '\n' ' ')" >> "$ERR"; return 1; }
    files="$files $(basename "$f")"
    printf '%s\t%s\t%s\t%s\t0\t%s\n' "$(basename "$f")" "$(stat -c %s "$f")" "$(sha256sum "$f" | cut -d' ' -f1)" "${RCPT:--}" "$(date +%s)" >> "$work/criadas"
    n=$((n + 1))
  done
  if [ -s "$work/sumiram" ]; then
    awk -F'\t' -v fora="$work/sumiram" 'BEGIN { while ((getline l < fora) > 0) gone[l] = 1 } !($1 in gone)' "$work/indice" > "$work/indice.2" && mv "$work/indice.2" "$work/indice" || return 1
  fi

  # Partes em uso por este backup, com a data do primeiro anexo apagado dentro de cada uma.
  cat "$work/boas" "$work/criadas" | awk -F'\t' -v indice="$work/indice" -v apagados="$work/apagados" -v now="$(date +%s)" '
    BEGIN { OFS = "\t"; while ((getline l < indice) > 0) { split(l, a, "\t"); used[a[3]] = 1 } while ((getline l < apagados) > 0) dead[l] = 1 }
    $1 in used { if ($5 == 0 && ($1 in dead)) $5 = now; print }' > "$work/partes" || return 1
  # Todo anexo tem de estar numa parte conhecida: na dúvida, o backup falha em vez de mentir.
  awk -F'\t' -v partes="$work/partes" 'BEGIN { while ((getline l < partes) > 0) { split(l, a, "\t"); ok[a[1]] = 1 } } !($3 in ok) { exit 1 }' "$work/indice" || { echo "índice dos anexos incoerente" >> "$ERR"; return 1; }
  cut -f1,3 "$work/indice" > "$work/lista"
  save "$DIR/medialist_$ts.tsv.gz" gzip -c "$work/lista" > "$work/lista.nome"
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

# Um backup por vez: o agendado, o do painel e o da atualização dividem o mesmo controle dos anexos.
run() {
  command -v flock >/dev/null 2>&1 || { run_backup "$@"; return; }
  exec 9>"$DIR/.trava"
  flock 9
  rc=0; run_backup "$@" || rc=$?
  exec 9>&-
  return "$rc"
}

# Faz um backup. $1 = id do registro (vazio para criar), $2 = origem (scheduled/manual)
run_backup() {
  load_settings
  need_tools || { db_finish "${1:-}" failed "" "Faltam ferramentas no serviço de backup (veja backup.log)" "" false false ""; return 1; }
  id=$(db_start "${1:-}" "$2")
  # Rótulo nunca repetido: uma parte de anexos em uso não pode ser gravada por cima.
  ts=$(date +%Y-%m-%d_%H%M%S)
  while ls "$DIR"/*_"$ts"* >/dev/null 2>&1; do sleep 1; ts=$(date +%Y-%m-%d_%H%M%S); done
  ERR=$(mktemp)
  work=$(mktemp -d)
  enc=false; [ -n "$RCPT" ] && enc=true
  keys=false
  ver=$(app_version)
  files=""
  comps=""
  parts=""
  fail=""
  note=""

  add() { # $1 nome, $2 arquivo
    bytes=$(stat -c %s "$2")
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
    if backup_media; then
      add media "$(cat "$work/lista.nome")"
      parts=$(awk -F'\t' -v now="media_$ts-" '{ printf "%s{\"file\":\"%s\",\"bytes\":%s,\"new\":%s}", (NR > 1 ? "," : ""), $1, $2, (index($1, now) == 1 ? "true" : "false") }' "$work/partes")
    else
      fail="anexos"
    fi
  fi

  if [ -z "$fail" ]; then
    if [ "$INCLUDE_KEYS" != "true" ]; then
      note="${note:+$note; }chaves fora do backup (BACKUP_INCLUDE_KEYS=false)"
    elif [ -z "$RCPT" ]; then
      note="${note:+$note; }chaves fora do backup: só entram em backup cifrado (configure a chave pública no painel)"
    elif [ ! -f "$ENV_FILE" ]; then
      note="${note:+$note; }chaves fora do backup: arquivo $ENV_FILE não encontrado"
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

  if [ -n "$fail" ]; then
    rm -rf "$work"
    detail=$(tail -c 400 "$ERR" | tr '\n' ' ')
    rm -f "$ERR"
    for x in $files; do rm -f "$DIR/$x"; done
    log "FALHOU ($fail) $ts: $detail"
    db_finish "$id" failed "" "Falhou ao salvar: $fail. $detail" "" "$enc" false "$ver"
    return 1
  fi
  rm -f "$ERR"

  own=""; for x in $files; do case "$x" in media_*) ;; *) own="$own $x" ;; esac; done
  (cd "$DIR" && sha256sum $own > "checksums_$ts.sha256")
  if [ -n "$parts" ]; then awk -F'\t' '{ print $3 "  " $1 }' "$work/partes" >> "$DIR/checksums_$ts.sha256"; fi
  cat > "$DIR/manifest_$ts.json.tmp" <<JSON
{"label":"$ts","createdAt":"$(date -u +%Y-%m-%dT%H:%M:%SZ)","trigger":"$2","appVersion":"$ver","encrypted":$enc,"keysIncluded":$keys,"counts":{$counts},"components":[$comps],"mediaParts":[$parts]}
JSON
  mv "$DIR/manifest_$ts.json.tmp" "$DIR/manifest_$ts.json"
  if [ -n "$OWNER" ]; then
    (cd "$DIR" && chown "$OWNER" $files "checksums_$ts.sha256" "manifest_$ts.json") || log "AVISO: não consegui passar os arquivos para $OWNER"
  fi

  # Só agora, com o manifesto no lugar, o próximo backup passa a contar com estas partes.
  if [ -f "$work/indice" ]; then
    cp "$work/partes" "$PARTS.tmp" && mv "$PARTS.tmp" "$PARTS" && cp "$work/indice" "$INDEX.tmp" && mv "$INDEX.tmp" "$INDEX" \
      || { rm -f "$INDEX" "$INDEX.tmp" "$PARTS.tmp"; log "AVISO: não consegui guardar o controle dos anexos; o próximo backup copia todos"; }
  fi
  rm -rf "$work"

  cloud=false
  if [ "$CLOUD" = true ]; then
    if [ "$enc" = true ]; then cloud=true; else note="${note:+$note; }não enviado à nuvem: só backup cifrado vai para a nuvem"; fi
  fi
  db_finish "$id" ok "$ts" "$note" "[$comps]" "$enc" "$keys" "$ver" "$cloud" "${parts:+[$parts]}"
  log "ok $ts${RCPT:+ (cifrado)}${note:+ — $note}"
  cleanup
}

# Apaga as cópias locais mais antigas que KEEP dias (as da nuvem têm prazo próprio) e sobras de backups interrompidos.
# As partes de anexos não vencem por data: saem quando nenhum backup guardado, nem o próximo, precisa delas.
cleanup() {
  find "$DIR" -maxdepth 1 -type f \( -name 'omni_*' -o -name 'media_*.tar.gz' -o -name 'media_*.tar.gz.age' -o -name 'medialist_*' -o -name 'keys_*' -o -name 'logs_*' \
    -o -name 'app_*' -o -name 'manifest_*' -o -name 'checksums_*' \) ! -name '*.tmp' -mtime +"$KEEP" -delete
  find "$DIR" -maxdepth 1 -type f \( -name '*.tmp' -o -name '*.fail' \) -mmin +720 -delete
  # Anexos desligados no painel: o próximo backup não conta com as partes.
  [ "$WITH_MEDIA" = true ] || rm -f "$INDEX" "$PARTS"
  for p in "$DIR"/media_*-*.tar "$DIR"/media_*-*.tar.age; do
    [ -f "$p" ] || continue
    n=$(basename "$p")
    [ -f "$PARTS" ] && cut -f1 "$PARTS" | grep -qxF "$n" && continue
    find "$DIR" -maxdepth 1 -name 'manifest_*.json' -exec cat {} + | grep -qF "\"$n\"" && continue
    rm -f "$p"
  done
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
