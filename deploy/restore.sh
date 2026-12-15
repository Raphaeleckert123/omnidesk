#!/bin/sh
# Restaura um backup. Uso (na raiz do projeto):
#   sh deploy/restore.sh backups/omni_2026-12-15_0300.dump [backups/media_2026-12-15_0300.tar.gz]
# Backups cifrados (.age): informe a chave privada em AGE_KEY (o arquivo gerado pelo age-keygen):
#   AGE_KEY=~/omnidesk-backup.key sh deploy/restore.sh backups/omni_...dump.age backups/media_...tar.gz.age
# ATENÇÃO: substitui os dados atuais do banco (e dos anexos, se informado).
set -eu
DUMP=${1:?informe o arquivo .dump}
MEDIA=${2:-}
C="docker compose -f docker-compose.yml -f deploy/docker-compose.prod.yml"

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

# Confere a chave antes de parar qualquer coisa
open_file "$DUMP" | head -c 1 >/dev/null || { echo "Não consegui abrir $DUMP (chave errada?)"; exit 1; }

printf 'Isso vai SUBSTITUIR os dados atuais por %s. Digite RESTAURAR para continuar: ' "$DUMP"
read ok; [ "$ok" = "RESTAURAR" ] || { echo "Cancelado."; exit 1; }
$C stop api web
open_file "$DUMP" | $C exec -T postgres pg_restore -U omni -d omni --clean --if-exists --no-owner
if [ -n "$MEDIA" ]; then
  open_file "$MEDIA" | $C run --rm -T --no-deps --entrypoint sh api -c 'find /app/storage -mindepth 1 -delete && tar -xzf - -C /app/storage'
fi
$C start api web
echo "Restaurado."
