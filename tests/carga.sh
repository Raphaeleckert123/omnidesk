#!/bin/sh
# Teste de carga num ambiente isolado (não toca na instalação de verdade; pede só Docker). Simula clientes e atendentes
# ao mesmo tempo, subindo em degraus até o limite deste servidor, e repete com o backup rodando.
#   sh tests/carga.sh                          teste completo (uns 10 minutos)
#   DEGRAUS="100,300" sh tests/carga.sh        escolhe a quantidade de atendentes de cada degrau
#   ATENDIMENTOS=1000000 sh tests/carga.sh     banco maior (padrão: 200 mil atendimentos, 1,6 milhão de mensagens)
#   MOTORES=3 sh tests/carga.sh                quantidade fixa de motores (padrão: automático, como em produção)
#   MANTER=1 sh tests/carga.sh                 deixa o ambiente no ar no fim (apagar: sh tests/carga.sh limpar)
# Rode num servidor igual ao de produção, fora do horário de uso: ele vai usar todo o processador.
set -eu
cd "$(dirname "$0")/.."
export CARGA_PROJETO="${CARGA_PROJETO:-omnidesk-carga}"
export SAIDA="${SAIDA:-$(pwd)/tests/carga/saida}"
ENVF="$SAIDA/ambiente"
[ -z "${MOTORES:-}" ] || export API_ENGINES_MIN="$MOTORES" API_ENGINES_MAX="$MOTORES"
dc() { docker compose -p "$CARGA_PROJETO" --env-file "$ENVF" -f docker-compose.yml -f tests/carga/compose.yml "$@"; }
para() { [ -z "${AMOSTRA:-}" ] || kill "$AMOSTRA" 2>/dev/null || true; }
limpar() { para; [ -f "$ENVF" ] && dc down -v --remove-orphans >/dev/null 2>&1 || true; rm -rf -- "$SAIDA/backups" "$ENVF" "$SAIDA/uso.txt" "$SAIDA/maquina.txt" "$SAIDA/pedir-backup" "$SAIDA/backup-rodando" "$SAIDA/backup-fim" "$SAIDA/pronto"; }
[ "${1:-}" != limpar ] || { limpar; echo "Ambiente do teste apagado."; exit 0; }
mkdir -p "$SAIDA/backups"
s() { od -An -N24 -tx1 /dev/urandom | tr -d ' \n'; }
b64() { head -c "$1" /dev/urandom | base64 | tr -d '\n'; }
[ -f "$ENVF" ] || (
  umask 077
  for v in POSTGRES_PASSWORD REDIS_PASSWORD SEED_PASSWORD ARI_PASSWORD; do echo "$v=Ca-$(s)"; done
  for v in JWT_ACCESS_SECRET WEBCHAT_JWT_SECRET; do echo "$v=$(b64 48)"; done
  echo "DATA_ENCRYPTION_KEY=$(b64 32)"
) > "$ENVF"
if [ "${MANTER:-}" = 1 ]; then trap para EXIT; else trap limpar EXIT; fi
trap 'exit 130' INT TERM

if [ ! -f "$SAIDA/pronto" ]; then
  echo "Montando o ambiente isolado..."
  dc build -q api
  dc up -d postgres redis api carga backup 2>&1 | tail -n 1
  i=0; until dc exec -T api wget -qO- http://localhost:3001/api/health >/dev/null 2>&1; do i=$((i + 1)); [ $i -lt 45 ] || { dc logs --tail 30 api; exit 1; }; sleep 2; done
  dc exec -T api node dist/seed.js >/dev/null
  echo "Enchendo o banco com histórico..."
  dc exec -T -e ATENDIMENTOS="${ATENDIMENTOS:-200000}" -e MIDIA_MB="${MIDIA_MB:-500}" carga node tests/carga/volume.mjs
  touch "$SAIDA/pronto"
fi

# Consumo de cada contêiner, e o backup quando o teste pedir.
rm -f -- "$SAIDA/pedir-backup" "$SAIDA/backup-rodando" "$SAIDA/backup-fim"
( while :; do
    # Máquina inteira: processador (acumulado), memória e disco (setores de 512 bytes lidos e gravados, acumulado)
    awk -v t="$(date +%s)" 'FILENAME == "/proc/stat" && $1 == "cpu" { for (i = 2; i <= 9; i++) all += $i; busy = all - $5 - $6 }
      FILENAME == "/proc/meminfo" { m[$1] = $2 } FILENAME == "/proc/diskstats" && $3 ~ /^([sv]d[a-z]+|nvme[0-9]+n[0-9]+)$/ { r += $6; w += $10 }
      END { printf "%s|%.0f|%.0f|%.0f|%.0f|%.0f\n", t, busy, all, m["MemTotal:"] - m["MemAvailable:"], r, w }' /proc/stat /proc/meminfo /proc/diskstats >> "$SAIDA/maquina.txt" 2>/dev/null || true
    docker stats --no-stream --format '{{.Name}}|{{.CPUPerc}}|{{.MemUsage}}' $(dc ps -q) 2>/dev/null | sed "s/^$CARGA_PROJETO-//;s/-[0-9]*|/|/;s/^/$(date +%s)|/" >> "$SAIDA/uso.txt"
    if [ -f "$SAIDA/pedir-backup" ] && [ ! -f "$SAIDA/backup-rodando" ]; then
      rm -f -- "$SAIDA/pedir-backup" "$SAIDA/backup-fim"; touch "$SAIDA/backup-rodando"
      ( if dc exec -T backup sh /backup.sh now > "$SAIDA/backup.log" 2>&1; then r=ok; else r=falhou; fi; echo $r > "$SAIDA/backup-fim"; rm -f -- "$SAIDA/backup-rodando" ) &
    fi
  done ) & AMOSTRA=$!

roda() { dc exec -T -e SEGUNDOS="${SEGUNDOS:-30}" -e CONVERSAS="${CONVERSAS:-4}" -e INTERVALO="${INTERVALO:-30}" -e PAINEL="${PAINEL:-novo}" "$@" carga node tests/carga/callcenter.mjs; }
# O backup pode terminar depois do degrau: espera, e diz se deu certo.
fim_backup() {
  i=0; while [ -f "$SAIDA/backup-rodando" ] && [ $i -lt 300 ]; do i=$((i + 1)); sleep 2; done
  [ "$(cat "$SAIDA/backup-fim" 2>/dev/null)" = ok ] || { echo "ATENÇÃO: o backup não terminou certo, então este degrau não vale: $(tail -n 1 "$SAIDA/backup.log" 2>/dev/null)"; return 1; }
  echo "Backup: $(tail -n 1 "$SAIDA/backup.log")"
}
[ -z "${SO:-}" ] || { roda -e DEGRAUS="${DEGRAUS:-50}" -e MESMO_IP="${MESMO_IP:-0}" -e BACKUP="${BACKUP:-0}" -e NOME="$SO"; [ "${BACKUP:-0}" != 1 ] || fim_backup; exit 0; }
echo; echo "== 1. Subindo até o limite"; roda -e DEGRAUS="${DEGRAUS:-50,100,200,400,800}" -e MESMO_IP="${MESMO_IP:-1}" -e NOME=degraus
echo; echo "== 2. O mesmo com o backup rodando"; roda -e DEGRAUS="${DEGRAU_BACKUP:-100}" -e MESMO_IP="${MESMO_IP:-1}" -e BACKUP=1 -e NOME=backup
ERRO=0; fim_backup || ERRO=1
echo; echo "Resultados completos: $SAIDA/resultados.jsonl"
dc exec -T -e PASTA_REAL="$SAIDA" -e VERSAO="$(git rev-parse --short HEAD 2>/dev/null || true)" carga node tests/carga/relatorio.mjs /saida
exit $ERRO
