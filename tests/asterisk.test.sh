#!/usr/bin/env bash
# Ligações de ponta a ponta com um Asterisk DE VERDADE (o do sistema; Ubuntu: apt install asterisk) e a
# configuração do projeto. O simulador da ARI não percebe uma opção que o Asterisk recusaria; este teste percebe.
# Requer: Postgres e Redis rodando, API compilada (apps/api/dist), DATABASE_URL de um banco descartável (será
# apagado; o Redis também é esvaziado) e as mesmas chaves de segredo dos outros testes no ambiente.
set -euo pipefail
ROOT="$(cd "$(dirname "$0")/.." && pwd)"
: "${DATABASE_URL:?defina DATABASE_URL (banco descartável: será apagado)}"
command -v asterisk >/dev/null || { echo "Asterisk não instalado" >&2; exit 2; }
DB="${DATABASE_URL##*/}"; ADMIN_URL="${DATABASE_URL%/*}/postgres"
W="$(mktemp -d)"
MYIP="$(hostname -I | awk '{print $1}')" # o telefone de mesa de teste registra por este IP (o 127.x não vale)
[ -n "$MYIP" ] || { echo "Sem endereço de rede para o teste" >&2; exit 2; }
ARI_PASSWORD="teste-ari-$(openssl rand -hex 16)"
API_PID=""
ast() { asterisk -C "$W/asterisk.conf" -rx "$1"; }
cleanup() {
  [ -n "$API_PID" ] && kill "$API_PID" 2>/dev/null && wait "$API_PID" 2>/dev/null || true
  ast "core stop now" >/dev/null 2>&1 || true
  rm -rf -- "$W"
}
trap cleanup EXIT

# Asterisk descartável, com os arquivos de deploy/asterisk/conf (os mesmos da produção) em portas de teste.
mkdir -p "$W/etc/omnidesk" "$W/etc/keys" "$W/run" "$W/log" "$W/spool/recording" "$W/db" "$W/lib" "$W/sounds"
printf '[general]\ncountry=br\n\n[br]\ndescription=Brasil\nringcadence=1000,4000\ndial=425\nbusy=425/250,0/250\nring=425/1000,0/4000\ncongestion=425/250,0/250,425/750,0/250\n' > "$W/etc/indications.conf"
for f in "$ROOT"/deploy/asterisk/conf/*.conf; do
  sed -e 's|@@ARI_USER@@|omnidesk|g' -e "s|@@ARI_PASSWORD@@|$ARI_PASSWORD|g" -e 's|@@HTTP_BIND@@|127.0.0.1|g' \
      -e 's|@@HTTP_PORT@@|18088|g' -e 's|@@SIP_PORT@@|15060|g' -e 's|@@SIP_TLS_PORT@@|15061|g' -e 's|@@TLS_VERIFY@@|yes|g' \
      -e 's|@@RTP_START@@|17000|g' -e 's|@@RTP_END@@|17200|g' -e 's|@@NAT_LINES@@||g' -e 's|@@STUN_LINE@@||g' -e 's|@@ICE_LINES@@||g' \
      -e "s|/etc/asterisk/keys|$W/etc/keys|g" "$f" > "$W/etc/$(basename "$f")"
done
openssl req -x509 -newkey rsa:2048 -nodes -days 2 -subj /CN=teste -keyout "$W/etc/keys/asterisk.key" -out "$W/etc/keys/asterisk.crt" 2>/dev/null
# Como em produção, os áudios da linha (sound:omnidesk/...) ficam dentro da pasta de sons do Asterisk.
mkdir -p "$W/data/sounds"
for d in /usr/share/asterisk/*; do [ "${d##*/}" = sounds ] || ln -s "$d" "$W/data/"; done
ln -s "$W/sounds" "$W/data/sounds/omnidesk"
MODULES="$(dirname "$(find /usr/lib -name res_pjsip.so -path '*asterisk/modules*' 2>/dev/null | head -1)")"
cat > "$W/asterisk.conf" <<EOF
[directories]
astetcdir => $W/etc
astmoddir => $MODULES
astvarlibdir => /var/lib/asterisk
astdbdir => $W/db
astkeydir => $W/lib
astdatadir => $W/data
astagidir => $W/lib
astspooldir => $W/spool
astrundir => $W/run
astlogdir => $W/log
EOF
asterisk -C "$W/asterisk.conf"
for _ in $(seq 40); do ast "core waitfullybooted" >/dev/null 2>&1 && break; sleep 1; done

psql "$ADMIN_URL" -qc "DROP DATABASE IF EXISTS \"$DB\"" -c "CREATE DATABASE \"$DB\""
redis-cli -u "${REDIS_URL:-redis://localhost:6379}" flushall >/dev/null
export DB_SYNC=false ALLOW_DEMO_SEED=true SEED_PASSWORD="Ci-$(openssl rand -hex 10)-Aa1" MEDIA_DIR="$W/media" LOG_DIR="$W/logs" BACKUP_DIR="$W/backups"
export ARI_URL=http://127.0.0.1:18088 ARI_PASSWORD VOIP_CONFIG_DIR="$W/etc/omnidesk" VOIP_SOUNDS_DIR="$W/sounds"
export VOIP_DEVICE_NETS="$MYIP/32" VOIP_DEVICE_HOST="$MYIP:15060" VOIP_TRUNK_ALLOW="127.0.0.2 127.0.0.4 127.0.0.5" VOIP_SIP_TRUSTED_NETS=127.0.0.3
mkdir -p "$MEDIA_DIR" "$LOG_DIR" "$BACKUP_DIR"
(cd "$ROOT/apps/api" && exec node dist/main.js >"$W/api.log" 2>&1) & API_PID=$!
for _ in $(seq 60); do curl -sf localhost:3001/api/health >/dev/null && break; sleep 1; done
curl -sf localhost:3001/api/health >/dev/null || { echo "API não subiu:"; tail -30 "$W/api.log"; exit 1; }
(cd "$ROOT/apps/api" && node dist/seed.js >/dev/null)

if ! (cd "$ROOT/tests" && AST_CONF="$W/asterisk.conf" WORK="$W" node asterisk.test.mjs); then
  echo "--- API"; grep -a "WARN\|ERROR" "$W/api.log" | tail -20
  echo "--- Asterisk"; grep -a "WARNING\|ERROR" "$W/log/messages" | tail -20
  exit 1
fi
