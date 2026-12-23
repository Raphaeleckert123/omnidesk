#!/bin/sh
# A configuração de produção abre com o mínimo que o guia pede (sem os serviços opcionais) e com vários motores.
# Precisa só do Docker; nada é ligado.
set -u
cd "$(dirname "$0")/.."
T=$(mktemp -d); trap 'rm -rf -- "$T"' EXIT
fails=0
check() { if eval "$2"; then echo "OK   $1"; else echo "FALHA $1"; fails=$((fails + 1)); fi; }
dc() { docker compose --env-file "$1" -f docker-compose.yml -f deploy/docker-compose.prod.yml config; }

# O .env de quem está começando: o exemplo com o domínio e as senhas preenchidos.
S=$(openssl rand -hex 24)
sed "s|^DOMAIN=.*|DOMAIN=atendimento.exemplo.invalid|; s|^ACME_EMAIL=.*|ACME_EMAIL=avisos@exemplo.invalid|" .env.example > "$T/um.env"
for k in POSTGRES_PASSWORD REDIS_PASSWORD JWT_ACCESS_SECRET WEBCHAT_JWT_SECRET DATA_ENCRYPTION_KEY; do sed -i "s|^$k=.*|$k=$S|" "$T/um.env"; done
{ cat "$T/um.env"; echo "API_INSTANCES=3"; echo "API_PORTS=3011-3013"; echo "API_UPSTREAMS=127.0.0.1:3011 127.0.0.1:3012 127.0.0.1:3013"; } > "$T/tres.env"

dc "$T/um.env" > "$T/um.yml" 2> "$T/um.err"; um=$?
check "produção sem Kamailio nem outros opcionais" '[ $um -eq 0 ]'; [ $um -eq 0 ] || cat "$T/um.err"
check "um motor na porta 3001 da própria máquina" 'grep -q "replicas: 1" "$T/um.yml" && grep -q "published: \"3001\"" "$T/um.yml" && grep -q "API_UPSTREAMS: 127.0.0.1:3001$" "$T/um.yml"'
dc "$T/tres.env" > "$T/tres.yml" 2> "$T/tres.err"
check "quantidade de motores automática por padrão" 'grep -q "API_ENGINES_MAX: \"\"" "$T/um.yml" && grep -q "API_INSTANCES: \"\"" "$T/um.yml"'
check "três motores, cada navegador sempre no mesmo" 'grep -q "replicas: 3" "$T/tres.yml" && grep -q "published: 3011-3013" "$T/tres.yml" && grep -q "API_BALANCE: lb_policy cookie omni_motor" "$T/tres.yml" && grep -q "API_INSTANCES: \"3\"" "$T/tres.yml"'
check "cópia contínua do banco ligada por padrão, sem porta nem senha" 'sed -n "/^  wal:/,/^  [a-z]/p" "$T/um.yml" | grep -q "PGHOST: /var/run/postgresql" && ! sed -n "/^  wal:/,/^  [a-z]/p" "$T/um.yml" | grep -qE "published|PASSWORD" && grep -q "max_slot_wal_keep_size=4GB" "$T/um.yml"'
check "portas dos motores fechadas para fora" '! sed -n "/^  api:/,/^  [a-z]/p" "$T/tres.yml" | grep "host_ip" | grep -qv 127.0.0.1'

caddy() { docker run --rm -e DOMAIN=http://localhost -e ACME_EMAIL=avisos@exemplo.invalid -e "API_UPSTREAMS=$1" -e "API_BALANCE=$2" -v "$PWD/deploy/Caddyfile:/etc/caddy/Caddyfile:ro" caddy:2-alpine caddy adapt --config /etc/caddy/Caddyfile; }
caddy 127.0.0.1:3001 "" > "$T/c1.json" 2> "$T/c1.err"; c1=$?
check "Caddy aceita a configuração com um motor" '[ $c1 -eq 0 ]'; [ $c1 -eq 0 ] || cat "$T/c1.err"
caddy "127.0.0.1:3011 127.0.0.1:3012 127.0.0.1:3013" "lb_policy cookie omni_motor" > "$T/c3.json" 2> "$T/c3.err"; c3=$?
check "Caddy divide entre os três motores" '[ $c3 -eq 0 ] && grep -q "127.0.0.1:3012" "$T/c3.json" && grep -q omni_motor "$T/c3.json"'; [ $c3 -eq 0 ] || cat "$T/c3.err"

if [ $fails -eq 0 ]; then echo; echo "Configuração de produção: tudo certo."; else echo; echo "$fails falha(s)"; exit 1; fi
