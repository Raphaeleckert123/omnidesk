#!/bin/sh
# Sobe o Kamailio com a configuração do projeto e roda a bancada SIP (kamailio.test.py).
# Precisa de root (usa /run/kamailio) e dos pacotes kamailio, kamailio-extra-modules, kamailio-autheph-modules,
# kamailio-websocket-modules e kamailio-tls-modules.
# Com KAMAILIO_IMAGE=imagem (ou KAMAILIO_IMAGE=producao, a do deploy/docker-compose.prod.yml) usa o contêiner no lugar do pacote.
set -eu
ROOT="$(cd "$(dirname "$0")/.." && pwd)"
IMAGE="${KAMAILIO_IMAGE:-}"
[ "$IMAGE" != producao ] || IMAGE="$(sed -n 's/^ *image: *\([^ ]*kamailio[^ ]*\) *$/\1/p' "$ROOT/deploy/docker-compose.prod.yml")"
[ -n "$IMAGE" ] || command -v kamailio >/dev/null || { echo "Kamailio não instalado" >&2; exit 2; }
LOG="$(mktemp)"
export KAMAILIO_CFG="$ROOT/deploy/kamailio/kamailio.cfg" KAMAILIO_SECRET="teste_bancada_0123456789abcdef0123456789" \
  KAMAILIO_ASTERISK_NODES=127.0.0.2:15080 KAMAILIO_PUBLIC_IP=127.0.0.1 KAMAILIO_SIP_BIND=127.0.0.1 KAMAILIO_SIP_PORT=15060 \
  KAMAILIO_TLS_PORT=15061 KAMAILIO_WS_BIND=127.0.0.1 KAMAILIO_WS_PORT=18080 KAMAILIO_PIKE_DENSITY=500
if [ -n "$IMAGE" ]; then
  echo "Kamailio da imagem $IMAGE"
  docker pull -q "$IMAGE" >/dev/null
  NAME="kamailio-teste-$$"
  docker run --rm --name "$NAME" --network host -v "$ROOT/deploy/kamailio:/cfg:ro" -e KAMAILIO_CFG=/cfg/kamailio.cfg \
    $(env | sed -n 's/^\(KAMAILIO_[A-Z_]*\)=.*/-e \1/p' | grep -Ev 'KAMAILIO_(CFG|IMAGE)$') --entrypoint /bin/sh "$IMAGE" /cfg/entrypoint.sh >"$LOG" 2>&1 & K=$!
  trap 'docker rm -f "$NAME" >/dev/null 2>&1 || true; wait $K 2>/dev/null || true; rm -f -- "$LOG"' EXIT
  sleep 5
else
  sh "$ROOT/deploy/kamailio/entrypoint.sh" >"$LOG" 2>&1 & K=$!
  trap 'kill $K 2>/dev/null; wait $K 2>/dev/null || true; rm -f -- "$LOG"' EXIT
  sleep 2
fi
kill -0 $K 2>/dev/null || { echo "Kamailio não subiu:" >&2; tail -20 "$LOG" >&2; exit 1; }
python3 -I "$ROOT/tests/kamailio.test.py"
