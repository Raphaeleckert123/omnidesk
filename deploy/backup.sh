#!/bin/sh
# Backup do OmniDesk: banco (pg_dump comprimido) + anexos (tar.gz).
#   backup.sh now   → faz um backup agora
#   backup.sh loop  → fica rodando e faz um backup por dia na hora BACKUP_HOUR (padrão 3h)
# Com BACKUP_AGE_RECIPIENT (chave pública age1...), os arquivos saem cifrados (.age) e só abrem com a
# chave privada, que fica fora do servidor. Quem roubar o servidor ou a pasta de backups não lê nada.
set -eu
DIR=${BACKUP_OUT:-/backups}
KEEP=${BACKUP_KEEP_DAYS:-14}
RCPT=${BACKUP_AGE_RECIPIENT:-}

if [ -n "$RCPT" ] && ! command -v age >/dev/null 2>&1; then
  apk add --no-cache age >/dev/null 2>&1 || { echo "[backup] não consegui instalar o age; backup cancelado"; exit 1; }
fi

# Grava a saída de um comando em $1, cifrando se houver chave pública. Escreve em .tmp e renomeia no fim.
save() {
  out=$1; shift
  if [ -n "$RCPT" ]; then
    # Se o comando falhar no meio do pipe, o arquivo .err impede que um backup incompleto seja salvo.
    { "$@" || : > "$out.err"; } | age -r "$RCPT" -o "$out.age.tmp"
    if [ -e "$out.err" ]; then rm -f "$out.err" "$out.age.tmp"; return 1; fi
    mv "$out.age.tmp" "$out.age"
  else
    "$@" > "$out.tmp" && mv "$out.tmp" "$out"
  fi
}

run() {
  ts=$(date +%Y-%m-%d_%H%M)
  save "$DIR/omni_$ts.dump" pg_dump -Fc
  [ -d /media ] && save "$DIR/media_$ts.tar.gz" tar -czf - -C /media . 2>/dev/null || true
  find "$DIR" \( -name 'omni_*.dump*' -o -name 'media_*.tar.gz*' \) ! -name '*.tmp' -mtime +"$KEEP" -delete
  find "$DIR" -name '*.tmp' -mmin +720 -delete
  echo "[backup] ok $ts${RCPT:+ (cifrado)}"
}

mkdir -p "$DIR"
if [ "${1:-now}" = "loop" ]; then
  [ -z "$RCPT" ] && echo "[backup] AVISO: sem BACKUP_AGE_RECIPIENT os backups ficam em claro"
  while true; do
    if [ "$(date +%H)" -eq "${BACKUP_HOUR:-3}" ] && [ "$(date +%Y%m%d)" != "${last:-}" ]; then
      run || echo "[backup] FALHOU"
      last=$(date +%Y%m%d)
    fi
    sleep 300
  done
else
  run
fi
