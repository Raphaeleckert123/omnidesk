#!/bin/sh
# Gera /run/kamailio/local.cfg (valores do kamailio.cfg) e a lista de servidores Asterisk a partir do ambiente.
set -eu

fail() { echo "kamailio: $*" >&2; exit 1; }
need() { eval "v=\${$1:-}"; [ -n "$v" ] || fail "defina $1 ($2)"; }

need KAMAILIO_SECRET "o mesmo valor de VOIP_KAMAILIO_SECRET da API"
need KAMAILIO_ASTERISK_NODES "IPs dos servidores Asterisk, ex.: 10.0.0.11,10.0.0.12:5080"
need KAMAILIO_PUBLIC_IP "IP público que a operadora usa para chegar neste servidor"

SECRET="$KAMAILIO_SECRET"
[ "${#SECRET}" -ge 32 ] || fail "KAMAILIO_SECRET precisa ter 32+ caracteres"
printf %s "$SECRET" | grep -Eq '^[A-Za-z0-9_-]+$' || fail "KAMAILIO_SECRET: use só letras, números, _ e -"

SIP_BIND="${KAMAILIO_SIP_BIND:-0.0.0.0}"
SIP_PORT="${KAMAILIO_SIP_PORT:-5060}"
TLS_PORT="${KAMAILIO_TLS_PORT:-5061}"
WS_BIND="${KAMAILIO_WS_BIND:-0.0.0.0}"
WS_PORT="${KAMAILIO_WS_PORT:-8080}"
# Quem pode abrir o WebSocket dos ramais (o Caddy). Padrão: redes privadas.
WS_TRUSTED="${KAMAILIO_WS_TRUSTED:-127.0.0.0/8,10.0.0.0/8,172.16.0.0/12,192.168.0.0/16}"
PIKE="${KAMAILIO_PIKE_DENSITY:-30}"
PUBLIC_IP="$KAMAILIO_PUBLIC_IP"

ip_ok() { printf %s "$1" | grep -Eq '^[0-9A-Fa-f.:]+$' || fail "endereço inválido: $1"; }
num_ok() { printf %s "$1" | grep -Eq '^[0-9]{1,5}$' || fail "número inválido: $1"; }
for v in "$SIP_BIND" "$WS_BIND" "$PUBLIC_IP"; do ip_ok "$v"; done
for v in "$SIP_PORT" "$TLS_PORT" "$WS_PORT" "$PIKE"; do num_ok "$v"; done
printf %s "$WS_TRUSTED" | grep -Eq '^[0-9A-Fa-f.:/,]+$' || fail "KAMAILIO_WS_TRUSTED inválido"

mkdir -p /run/kamailio
{
  echo "#!substdef \"!KAM_SECRET!${SECRET}!g\""
  echo "#!substdef \"!KAM_PUBLIC_IP!${PUBLIC_IP}!g\""
  echo "#!substdef \"!KAM_SIP_BIND!${SIP_BIND}!g\""
  echo "#!substdef \"!KAM_SIP_PORT!${SIP_PORT}!g\""
  echo "#!substdef \"!KAM_TLS_PORT!${TLS_PORT}!g\""
  echo "#!substdef \"!KAM_WS_BIND!${WS_BIND}!g\""
  echo "#!substdef \"!KAM_WS_PORT!${WS_PORT}!g\""
  echo "#!substdef \"!KAM_WS_TRUSTED!${WS_TRUSTED}!g\""
  echo "#!substdef \"!KAM_PIKE_DENSITY!${PIKE}!g\""
} > /run/kamailio/local.cfg

# SIP sobre TLS com a operadora: monte o certificado em /etc/kamailio/tls (kamailio.crt e kamailio.key).
if [ -s /etc/kamailio/tls/kamailio.crt ] && [ -s /etc/kamailio/tls/kamailio.key ]; then
  echo '#!define WITH_TLS' >> /run/kamailio/local.cfg
  VERIFY="${KAMAILIO_TLS_VERIFY:-yes}"
  [ "$VERIFY" = yes ] || [ "$VERIFY" = no ] || fail "KAMAILIO_TLS_VERIFY deve ser yes ou no"
  CA=/etc/ssl/certs/ca-certificates.crt
  cat > /run/kamailio/tls.cfg <<TLS
[server:default]
method = TLSv1.2+
certificate = /etc/kamailio/tls/kamailio.crt
private_key = /etc/kamailio/tls/kamailio.key
verify_certificate = no
require_certificate = no

[client:default]
method = TLSv1.2+
verify_certificate = ${VERIFY}
require_certificate = ${VERIFY}
ca_list = ${CA}
TLS
fi

# Servidores Asterisk: "10.0.0.11" ou "10.0.0.11:5080", separados por vírgula ou espaço.
: > /run/kamailio/dispatcher.list
for n in $(printf %s "$KAMAILIO_ASTERISK_NODES" | tr ',' ' '); do
  printf %s "$n" | grep -Eq '^[A-Za-z0-9.-]+(:[0-9]{1,5})?$' || fail "servidor Asterisk inválido: $n"
  case "$n" in *:*) ;; *) n="$n:5060" ;; esac
  echo "1 sip:$n 0 0" >> /run/kamailio/dispatcher.list
done

chmod 0600 /run/kamailio/local.cfg
exec kamailio -DD -E -f "${KAMAILIO_CFG:-/etc/kamailio/omnidesk.cfg}" "$@"
