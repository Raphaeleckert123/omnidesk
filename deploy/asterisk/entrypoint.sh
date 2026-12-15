#!/bin/bash
# Gera a configuração do Asterisk a partir das variáveis de ambiente e entrega para o entrypoint da imagem.
set -euo pipefail

: "${ARI_PASSWORD:?defina ARI_PASSWORD (a mesma da API)}"
if [ "${#ARI_PASSWORD}" -lt 24 ] || ! [[ "$ARI_PASSWORD" =~ ^[A-Za-z0-9._~+/=-]+$ ]]; then
  echo "ARI_PASSWORD precisa ter 24+ caracteres, só letras, números e ._~+/=-" >&2
  exit 1
fi
ARI_USER="${ARI_USER:-omnidesk}"
HTTP_BIND="${ASTERISK_HTTP_BIND:-127.0.0.1}"
HTTP_PORT="${ASTERISK_HTTP_PORT:-8088}"
SIP_PORT="${SIP_PORT:-5060}"
RTP_START="${RTP_START:-10000}"
RTP_END="${RTP_END:-20000}"
EXTERNAL_IP="${ASTERISK_EXTERNAL_IP:-}"
LOCAL_NETS="${ASTERISK_LOCAL_NETS:-10.0.0.0/8 172.16.0.0/12 192.168.0.0/16 100.64.0.0/10}"
STUN="${ASTERISK_STUN:-}"

valid() { [[ "$1" =~ ^[A-Za-z0-9.:/_-]*$ ]] || { echo "Valor inválido: $1" >&2; exit 1; }; }
for v in "$ARI_USER" "$HTTP_BIND" "$HTTP_PORT" "$SIP_PORT" "$RTP_START" "$RTP_END" "$EXTERNAL_IP" "$STUN"; do valid "$v"; done
for n in $LOCAL_NETS; do valid "$n"; done

# Atrás de NAT (servidor com IP privado e IP público na frente): anuncia o IP público para a operadora.
NAT_LINES=""
if [ -n "$EXTERNAL_IP" ]; then
  NAT_LINES="external_media_address=${EXTERNAL_IP}\nexternal_signaling_address=${EXTERNAL_IP}"
  for n in $LOCAL_NETS; do NAT_LINES="${NAT_LINES}\nlocal_net=${n}"; done
fi
STUN_LINE=""
[ -n "$STUN" ] && STUN_LINE="stunaddr=${STUN}"

for f in /opt/omnidesk/conf/*.conf; do
  sed -e "s|@@ARI_USER@@|${ARI_USER}|g" \
      -e "s|@@ARI_PASSWORD@@|${ARI_PASSWORD}|g" \
      -e "s|@@HTTP_BIND@@|${HTTP_BIND}|g" \
      -e "s|@@HTTP_PORT@@|${HTTP_PORT}|g" \
      -e "s|@@SIP_PORT@@|${SIP_PORT}|g" \
      -e "s|@@RTP_START@@|${RTP_START}|g" \
      -e "s|@@RTP_END@@|${RTP_END}|g" \
      -e "s|@@NAT_LINES@@|${NAT_LINES}|g" \
      -e "s|@@STUN_LINE@@|${STUN_LINE}|g" \
      "$f" > "/etc/asterisk/$(basename "$f")"
done
# Senha do ARI só para o Asterisk ler.
chmod 0640 /etc/asterisk/ari.conf
# Tom de chamada brasileiro (425 Hz) no toque de espera da fila.
sed -i 's/^country=.*/country=br/' /etc/asterisk/indications.conf

exec /usr/local/bin/entrypoint.sh "$@"
