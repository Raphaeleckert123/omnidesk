#!/bin/sh
# Backup do OmniDesk: banco (pg_dump comprimido) + anexos (tar.gz).
#   backup.sh now   → faz um backup agora
#   backup.sh loop  → fica rodando e faz um backup por dia na hora BACKUP_HOUR (padrão 3h)
set -eu
DIR=/backups
KEEP=${BACKUP_KEEP_DAYS:-14}

run() {
  ts=$(date +%Y-%m-%d_%H%M)
  pg_dump -Fc -f "$DIR/omni_$ts.dump.tmp" && mv "$DIR/omni_$ts.dump.tmp" "$DIR/omni_$ts.dump"
  [ -d /media ] && tar -czf "$DIR/media_$ts.tar.gz" -C /media . 2>/dev/null || true
  find "$DIR" -name 'omni_*.dump' -mtime +"$KEEP" -delete
  find "$DIR" -name 'media_*.tar.gz' -mtime +"$KEEP" -delete
  echo "[backup] ok $ts"
}

mkdir -p "$DIR"
if [ "${1:-now}" = "loop" ]; then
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
