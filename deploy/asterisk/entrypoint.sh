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
SIP_TLS_PORT="${SIP_TLS_PORT:-5061}"
# Confere o certificado da operadora no SIP sobre TLS. Só desligue (no) se a operadora usar certificado próprio.
TLS_VERIFY="${ASTERISK_TLS_VERIFY:-yes}"
RTP_START="${RTP_START:-10000}"
RTP_END="${RTP_END:-20000}"
EXTERNAL_IP="${ASTERISK_EXTERNAL_IP:-}"
LOCAL_NETS="${ASTERISK_LOCAL_NETS:-10.0.0.0/8 172.16.0.0/12 192.168.0.0/16 100.64.0.0/10}"
STUN="${ASTERISK_STUN:-}"
ICE_HOST="${ASTERISK_ICE_HOST:-}"

valid() { [[ "$1" =~ ^[A-Za-z0-9.:/_-]*$ ]] || { echo "Valor inválido: $1" >&2; exit 1; }; }
[[ "$TLS_VERIFY" =~ ^(yes|no)$ ]] || { echo "ASTERISK_TLS_VERIFY deve ser yes ou no" >&2; exit 1; }
TLS_NAME="${ASTERISK_TLS_NAME:-omnidesk-pabx}"
for v in "$TLS_NAME" "$ARI_USER" "$HTTP_BIND" "$HTTP_PORT" "$SIP_PORT" "$SIP_TLS_PORT" "$RTP_START" "$RTP_END" "$EXTERNAL_IP" "$STUN" "$ICE_HOST"; do valid "$v"; done
for n in $LOCAL_NETS; do valid "$n"; done

# Atrás de NAT (servidor com IP privado e IP público na frente): anuncia o IP público para a operadora.
NAT_LINES=""
if [ -n "$EXTERNAL_IP" ]; then
  NAT_LINES="external_media_address=${EXTERNAL_IP}\nexternal_signaling_address=${EXTERNAL_IP}"
  for n in $LOCAL_NETS; do NAT_LINES="${NAT_LINES}\nlocal_net=${n}"; done
fi
STUN_LINE=""
[ -n "$STUN" ] && STUN_LINE="stunaddr=${STUN}"
# Na rede interna do Docker o navegador não alcança o IP do container: anuncia o IP do computador no lugar.
ICE_LINES=""
if [ -n "$ICE_HOST" ]; then
  ICE_LINES="[ice_host_candidates]"
  for ip in $(hostname -i); do [[ "$ip" == *:* ]] || ICE_LINES="${ICE_LINES}\n${ip} => ${ICE_HOST}"; done
fi

for f in /opt/omnidesk/conf/*.conf; do
  sed -e "s|@@ARI_USER@@|${ARI_USER}|g" \
      -e "s|@@ARI_PASSWORD@@|${ARI_PASSWORD}|g" \
      -e "s|@@HTTP_BIND@@|${HTTP_BIND}|g" \
      -e "s|@@HTTP_PORT@@|${HTTP_PORT}|g" \
      -e "s|@@SIP_PORT@@|${SIP_PORT}|g" \
      -e "s|@@SIP_TLS_PORT@@|${SIP_TLS_PORT}|g" \
      -e "s|@@TLS_VERIFY@@|${TLS_VERIFY}|g" \
      -e "s|@@RTP_START@@|${RTP_START}|g" \
      -e "s|@@RTP_END@@|${RTP_END}|g" \
      -e "s|@@NAT_LINES@@|${NAT_LINES}|g" \
      -e "s|@@STUN_LINE@@|${STUN_LINE}|g" \
      -e "s|@@ICE_LINES@@|${ICE_LINES}|g" \
      "$f" > "/etc/asterisk/$(basename "$f")"
done
# Certificado do SIP sobre TLS: use o seu montando /etc/asterisk/keys (asterisk.crt e asterisk.key);
# sem ele, gera um autoassinado (as operadoras normalmente só conferem o delas, não o nosso).
mkdir -p /etc/asterisk/keys
if [ ! -s /etc/asterisk/keys/asterisk.crt ] || [ ! -s /etc/asterisk/keys/asterisk.key ]; then
  openssl req -x509 -newkey rsa:2048 -nodes -days 3650 -subj "/CN=${TLS_NAME}" \
    -keyout /etc/asterisk/keys/asterisk.key -out /etc/asterisk/keys/asterisk.crt 2>/dev/null
fi
chown -R asterisk /etc/asterisk/keys
chmod 0600 /etc/asterisk/keys/asterisk.key

# Logs de segurança e avisos (lidos pelo fail2ban): gira quando passa de 20 MB, para não encher o disco num ataque.
(
  while sleep 300; do
    for f in /var/log/asterisk/security /var/log/asterisk/messages; do
      if [ -f "$f" ] && [ "$(stat -c %s "$f")" -gt 20971520 ]; then asterisk -rx "logger rotate" >/dev/null 2>&1 || true; fi
      # Guarda só os 3 arquivos girados mais novos de cada log.
      ls -1t "$f".* 2>/dev/null | tail -n +4 | xargs -r rm -f
    done
  done
) &

# Senha do ARI só para o Asterisk ler.
chmod 0640 /etc/asterisk/ari.conf /etc/asterisk/prometheus.conf
# Tom de chamada brasileiro (425 Hz) no toque de espera da fila.
sed -i 's/^country=.*/country=br/' /etc/asterisk/indications.conf

exec /usr/local/bin/entrypoint.sh "$@"
