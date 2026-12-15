#!/bin/sh
# Restaura um backup. Uso (na raiz do projeto):
#   sh deploy/restore.sh backups/omni_2026-12-15_0300.dump [backups/media_2026-12-15_0300.tar.gz]
# ATENÇÃO: substitui os dados atuais do banco (e dos anexos, se informado).
set -eu
DUMP=${1:?informe o arquivo .dump}
MEDIA=${2:-}
C="docker compose -f docker-compose.yml -f deploy/docker-compose.prod.yml"
printf 'Isso vai SUBSTITUIR os dados atuais por %s. Digite RESTAURAR para continuar: ' "$DUMP"
read ok; [ "$ok" = "RESTAURAR" ] || { echo "Cancelado."; exit 1; }
$C stop api web
$C exec -T postgres pg_restore -U omni -d omni --clean --if-exists --no-owner < "$DUMP"
if [ -n "$MEDIA" ]; then
  $C run --rm -T --no-deps -v "$(pwd)/$(dirname "$MEDIA"):/in:ro" --entrypoint sh api -c "rm -rf /app/storage/* && tar -xzf /in/$(basename "$MEDIA") -C /app/storage"
fi
$C start api web
echo "Restaurado."
