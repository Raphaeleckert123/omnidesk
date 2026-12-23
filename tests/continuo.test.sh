#!/bin/bash
# Cópia contínua do banco com o Postgres de verdade, na imagem e no compose de produção (Docker). Simula engano de
# usuário, serviço caindo, diário perdido, disco cheio e perda total do servidor.
# Requer Docker, age e age-keygen. BACKUP_IMAGE troca a imagem (ex.: uma com o age já instalado, para rodar sem internet).
set -u
cd "$(dirname "$0")/.."
# Três partes independentes, cada uma no seu ambiente, ao mesmo tempo. PARTE=desastre roda só uma.
if [ -z "${PARTE:-}" ]; then
  L=$(mktemp -d); rc=0; pids=""
  for x in engano quedas desastre; do PARTE=$x bash "$0" > "$L/$x" 2>&1 & pids="$pids $!"; done
  for x in $pids; do wait "$x" || rc=1; done
  cat "$L/engano" "$L/quedas" "$L/desastre"; rm -rf -- "${L:?}"
  [ "$rc" = 0 ] && echo && echo "Cópia contínua: todos os testes passaram"
  exit "$rc"
fi
T=$(mktemp -d); P="omni-continuo-$$"; export BACKUP_IMAGE=${BACKUP_IMAGE:-postgres:16-alpine}
fails=0
check() { if [ "$1" = 0 ]; then echo "OK   $2"; else echo "FALHA $2"; fails=$((fails + 1)); [ -z "${PARAR:-}" ] || { diario; exit 1; }; fi; }
diario() { dc logs wal --no-log-prefix 2>/dev/null | tail -30; cat "$T/backups/continuo/estado.json"; for d in "$T"/backups/continuo/[0-9]*/; do ls "$d" | tail -4; cat "$d/.sequencia" "$d/.recebendo.log" "$d/.base.log" 2>/dev/null; done; } # para descobrir a causa: PARAR=1
is() { if [ "$1" = "$2" ]; then check 0 "$3"; else check 1 "$3 (esperado $2, veio $1)"; fi; }

age-keygen -o "$T/chave.key" 2>/dev/null; mkdir "$T/backups"
cat > "$T/env" <<ENV
DOMAIN=teste.invalid
ACME_EMAIL=x@teste.invalid
POSTGRES_PASSWORD=$(openssl rand -hex 12)
REDIS_PASSWORD=$(openssl rand -hex 12)
JWT_ACCESS_SECRET=$(openssl rand -hex 32)
WEBCHAT_JWT_SECRET=$(openssl rand -hex 32)
DATA_ENCRYPTION_KEY=$(openssl rand -base64 32)
ARI_PASSWORD=$(openssl rand -hex 12)
BACKUP_DIR=$T/backups
BACKUP_AGE_RECIPIENT=$(grep -o 'age1.*' "$T/chave.key")
BACKUP_CONTINUOUS_SECONDS=3
BACKUP_CONTINUOUS_RETRY=2
BACKUP_CONTINUOUS_MIN_FREE_MB=200
BACKUP_CONTINUOUS_MAX_WAL=64MB
ENV
# API e painel não importam aqui: ficam parados no lugar deles, para o restore.sh ter o que parar e iniciar.
cat > "$T/compose.yml" <<'YML'
services:
  api: { image: "${BACKUP_IMAGE}", build: !reset null, entrypoint: ["sleep", "infinity"], ports: !override [], environment: !override {}, volumes: !override ["media:/app/storage"], networks: !override [default], depends_on: !reset [], healthcheck: { disable: true } }
  web: { image: "${BACKUP_IMAGE}", build: !reset null, entrypoint: ["sleep", "infinity"], ports: !override [], environment: !override {}, depends_on: !reset [] }
YML
export OMNI_COMPOSE="-p $P --env-file $T/env -f docker-compose.yml -f deploy/docker-compose.prod.yml -f $T/compose.yml"
dc() { docker compose $OMNI_COMPOSE "$@"; }
fim() {
  [ -z "${ESCRITOR:-}" ] || kill "$ESCRITOR" 2>/dev/null
  dc down -v -t 2 >/dev/null 2>&1
  for v in $ANTES; do docker volume rm "$v" >/dev/null 2>&1; done
  docker run --rm -v "$T":/t --entrypoint sh "$BACKUP_IMAGE" -c 'find /t/backups -mindepth 1 -delete' 2>/dev/null
  rm -rf -- "${T:?}"
}
ANTES=""; trap fim EXIT; trap 'exit 1' INT TERM
sql() { dc exec -T postgres psql -U omni -d omni -qtAX -c "$1" < /dev/null 2>/dev/null; }
restaura() { BACKUP_DIR="$T/backups" AGE_KEY="$T/chave.key" sh deploy/restore.sh "$@" 2>&1; }
estado() { sed -n "s/.*\"$1\":\"\{0,1\}\([^\",}]*\).*/\1/p" "$T/backups/continuo/estado.json" 2>/dev/null; }
seg() { case "$1" in ''|null) echo 0 ;; *) date -d "$1" +%s ;; esac; }
espera() { # $1 = segundos, $2 = condição
  for _ in $(seq "$1"); do eval "$2" && return 0; sleep 1; done; return 1
}
ate() { espera 60 "[ \$(seg \"\$(estado until)\") -ge $1 ]"; } # espera a cópia alcançar o instante $1
id_banco() { sql "SELECT system_identifier FROM pg_control_system()"; }
nbases() { ls "$T/backups/continuo/$1/" 2>/dev/null | grep -c '^base_.*json$'; }
escreve() { # uma mensagem a cada 0,2 s, com a hora, como a operação faria
  while :; do echo "INSERT INTO messages (at) VALUES (clock_timestamp());"; sleep 0.2; done | dc exec -T postgres psql -U omni -d omni -q >/dev/null 2>&1 &
  ESCRITOR=$!
}

dc up -d api web postgres wal >/dev/null 2>&1 || { echo "Não consegui subir o ambiente"; dc up -d api web postgres wal 2>&1 | tail -5; exit 1; }
sql "CREATE TABLE messages (id bigserial PRIMARY KEY, at timestamptz); CREATE TABLE tenants (id int); CREATE TABLE users (id int); CREATE TABLE contacts (id int); CREATE TABLE conversations (id int)"
sql "INSERT INTO contacts SELECT generate_series(1, 20000)"
sql "CREATE TABLE media (\"storageKey\" text)"; sql "INSERT INTO media VALUES ('emp/2026/12/do-dia'), ('emp/2026/12/de-antes')"
escreve
espera 60 '[ "$(seg "$(estado from)")" -gt 0 ]'; check $? "cópia-base feita sozinha e cópia contínua valendo"
[ "$(seg "$(estado until)")" -ge "$(seg "$(estado from)")" ]; check $? "o intervalo mostrado no painel faz sentido desde o primeiro instante"
B1=$(id_banco); D="$T/backups/continuo/$B1"
ate "$(date +%s)"

if [ "$PARTE" = engano ]; then
is "$(ls "$D" | grep -v '^base_.*json$' | grep -vc '\.age$')" 0 "tudo cifrado: nenhum trecho em claro na pasta"
is "$(estado encrypted) $(estado error)" "true " "situação para o painel: cifrada e sem erro"
is "$(docker run --rm -u 1000:1000 -v "$T/backups/continuo":/c --entrypoint sh "$BACKUP_IMAGE" -c 'cat /c/estado.json /c/*/base_*.json /c/*/*.age > /dev/null && echo sim' 2>&1)" sim "a API (usuário 1000) consegue ler tudo o que envia para a nuvem"

echo "== Alguém apaga tudo por engano"
sleep 3; M=$(date +%s); sleep 2
sql "DELETE FROM messages; DELETE FROM contacts"
is "$(sql 'SELECT count(*) FROM contacts')" 0 "(os dados sumiram)"
certo=$(( $(date +%s) )); ate "$certo"; check $? "a cópia alcança o presente em segundos"
r=$(restaura --momento "$(date -d "@$M" '+%Y-%m-%d %H:%M:%S')" --teste); echo "$r" | grep -q 'contacts  *20000'; check $? "teste: os dados de antes do engano estão lá"
is "$(sql 'SELECT count(*) FROM contacts')" 0 "e o teste não mexeu no sistema"
kill "$ESCRITOR" 2>/dev/null
r=$(echo NAO | restaura --momento "$(date -d "@$M" '+%Y-%m-%d %H:%M:%S')"); echo "$r" | grep -q Cancelado; check $? "sem a confirmação, nada acontece"
r=$(echo RESTAURAR | restaura --momento "$(date -d "@$M" '+%Y-%m-%d %H:%M:%S')"); ANTES="$ANTES $(echo "$r" | sed -n 's/.*volume rm //p')"
is "$(sql 'SELECT count(*) FROM contacts')" 20000 "banco de volta ao instante escolhido"
u=$(sql "SELECT count(*) FILTER (WHERE at > to_timestamp($M)) || ' ' || (to_timestamp($M) - max(at) < interval '1.5 seconds') FROM messages")
is "$u" "0 true" "nem um registro a mais, e até o último segundo antes"
is "$(docker run --rm -v "$(echo "$ANTES" | tr -d ' ')":/a --entrypoint sh "$BACKUP_IMAGE" -c 'cat /a/PG_VERSION')" 16 "o banco de antes da troca ficou guardado"
is "$(dc ps --status running --services | sort | tr '\n' ' ')" "api postgres wal web " "o sistema voltou a rodar"
escreve; n=$(nbases "$B1"); espera 60 "[ \$(nbases $B1) -gt $n ]"; check $? "depois de voltar no tempo, uma cópia-base nova é feita"
ate "$(date +%s)"; check $? "e a cópia contínua segue dali"

echo "== Pedidos impossíveis"
r=$(restaura --momento "2020-01-01 10:00"); echo "$r" | grep -q "Não há cópia que alcance"; check $? "instante antes da primeira cópia: explica"
r=$(restaura --momento "$(date -d '+1 hour' '+%Y-%m-%d %H:%M')" --teste); echo "$r" | grep -q "Teste concluído" && echo "$r" | grep -q "AVISO: não há nada guardado entre"; check $? "instante sem gravação depois: vai até a última e avisa"
r=$(AGE_ERRADA=1; age-keygen -o "$T/outra.key" 2>/dev/null; BACKUP_DIR="$T/backups" AGE_KEY="$T/outra.key" sh deploy/restore.sh --momento ultimo --teste 2>&1); echo "$r" | grep -q "chave errada"; check $? "chave errada: explica"
espera 60 '! docker volume ls -q | grep -q "omnidesk-volta-"'; check $? "nada provisório fica para trás" # as outras partes do teste também usam
r=$(restaura --momento); echo "$r" | grep -q "Banco $B1: dá para voltar"; check $? "sem data: mostra desde quando dá para voltar"
fi

if [ "$PARTE" = quedas ]; then
echo "== O serviço da cópia cai e volta"
n=$(nbases "$B1")
dc kill -s KILL wal >/dev/null 2>&1; sleep 4; dc start wal >/dev/null 2>&1
ate "$(date +%s)"; check $? "morto no meio da cópia: retoma sozinho"
is "$(nbases "$B1")" "$n" "sem buraco, sem precisar de outra cópia-base"
dc restart -t 5 postgres >/dev/null 2>&1; kill "$ESCRITOR" 2>/dev/null; escreve
ate "$(date +%s)"; check $? "banco reiniciado: a cópia continua"
is "$(nbases "$B1")" "$n" "e continua a mesma sequência"

echo "== Troca da chave de criptografia no painel"
age-keygen -o "$T/nova.key" 2>/dev/null
sql "CREATE TABLE backup_settings (id int, \"ageRecipient\" text, hour int)"; sql "INSERT INTO backup_settings VALUES (1, '$(grep -o 'age1.*' "$T/nova.key")', 3)"
espera 60 "[ \$(nbases $B1) -gt $n ]"; check $? "chave nova: outra cópia-base, já cifrada com ela"; n=$(nbases "$B1")
ate "$(date +%s)"; r=$(BACKUP_DIR="$T/backups" AGE_KEY="$T/nova.key" sh deploy/restore.sh --momento ultimo --teste 2>&1); echo "$r" | grep -q 'contacts  *20000'; check $? "e só a chave nova já basta para restaurar"

echo "== Parada longa: o banco não pode encher o disco por causa da cópia"
# Como se a versão anterior voltasse: o serviço some e o banco é recriado sem saber dele.
dc rm -sf wal >/dev/null 2>&1; dc up -d --force-recreate --no-deps postgres >/dev/null 2>&1; espera 60 '[ -n "$(id_banco)" ]'
sql "CREATE TABLE peso (x text)"; for _ in 1 2 3; do sql "INSERT INTO peso SELECT repeat(md5(random()::text), 20) FROM generate_series(1, 100000)"; sql "CHECKPOINT"; done
is "$(sql "SELECT wal_status FROM pg_replication_slots")" lost "o diário parado passou do limite e foi descartado"
[ "$(sql "SELECT sum(size) / 1048576 FROM pg_ls_waldir()" | cut -d. -f1)" -lt 1200 ]; check $? "o diário guardado no banco ficou limitado"
dc up -d wal >/dev/null 2>&1; espera 90 "[ \$(nbases $B1) -gt $n ]"; check $? "na volta percebe o buraco e faz outra cópia-base"
ate "$(date +%s)"; check $? "e segue valendo"

echo "== Alguém apaga um trecho na pasta"
sequencia() { docker run --rm -v "$D":/d --entrypoint cat "$BACKUP_IMAGE" /d/.sequencia; }
trechos() { set -- $(sequencia); echo $((0x${2#????????????????} - 0x${1#????????????????} + 1)); }
espera 60 '[ "$(trechos)" -ge 3 ]' # um do meio: o último o banco ainda tem e reenvia
f=$(ls "$D" | grep -A1 "^$(sequencia | cut -d' ' -f1)" | tail -1); [ -n "$f" ]; check $? "(apagando $f, da sequência em uso)"
n=$(nbases "$B1"); docker run --rm -v "$D":/d --entrypoint rm "$BACKUP_IMAGE" -f -- "/d/$f"
dc restart -t 5 wal >/dev/null 2>&1; espera 90 "[ \$(nbases $B1) -gt $n ]"; check $? "percebe que falta um trecho e faz outra cópia-base"
# Com o banco parado, uma cópia-base que começou antes da sequência nova não serve, e nenhum trecho a mais vai chegar.
kill "$ESCRITOR" 2>/dev/null; ESCRITOR=""; sleep 10; set -- $(sequencia)
docker run --rm -v "$D":/d --entrypoint sh "$BACKUP_IMAGE" -c "echo '{\"label\":\"2026-01-01_000000\",\"file\":\"base_2026-01-01_000000.tar.gz\",\"startWal\":\"000000010000000000000001\",\"endWal\":\"$2\"}' > /d/.base.json"
espera 15 '! docker run --rm -v "$D":/d --entrypoint ls "$BACKUP_IMAGE" /d/.base.json >/dev/null 2>&1' && [ "$(sequencia)" = "$1 $2" ]; check $? "cópia-base que não alcança a sequência é descartada na hora, mesmo com o banco parado"

fi

if [ "$PARTE" = desastre ]; then
echo "== O servidor morre de vez"
ate "$(date +%s)"; sleep 4
fimreal=$(date +%s.%N); dc kill -s KILL postgres wal >/dev/null 2>&1; kill "$ESCRITOR" 2>/dev/null; ESCRITOR=""
dc down -v -t 1 >/dev/null 2>&1 # some tudo, menos o que estaria na nuvem: os trechos e as cópias-base cifradas
docker run --rm -v "$T/backups/continuo":/c --entrypoint sh "$BACKUP_IMAGE" -c 'find /c -type f ! -name "*.age" ! -name "base_*.json" -delete'
is "$(find "$T/backups/continuo" -type f | grep -vcE '\.age$|base_.*\.json$')" 0 "(só restou o que vai para a nuvem)"
dc up -d api web postgres wal >/dev/null 2>&1; espera 60 '[ -n "$(id_banco)" ]'; B2=$(id_banco)
[ "$B1" != "$B2" ] && [ -z "$(sql "SELECT to_regclass('messages')")" ]; check $? "servidor novo, com banco novo e vazio"
espera 60 "[ \$(nbases $B2) -gt 0 ]"
r=$(restaura --momento ultimo); echo "$r" | grep -q "mais de um banco"; check $? "com dois bancos na pasta, pergunta qual em vez de adivinhar"
# A API manda para a nuvem os anexos do dia, e eles voltam junto. O que o banco não conhece fica de fora.
mkdir -p "$T/backups/continuo/anexos/emp/2026/12"; for x in do-dia apagado-depois; do echo "conteúdo de $x" > "$T/backups/continuo/anexos/emp/2026/12/$x"; done
dc exec -T api sh -c 'mkdir -p /app/storage/emp/2026/12 && echo original > /app/storage/emp/2026/12/de-antes' < /dev/null
r=$(echo RESTAURAR | BACKUP_SISTEMA=$B1 restaura --momento ultimo); ANTES="$ANTES $(echo "$r" | sed -n 's/.*volume rm //p')"
is "$(sql 'SELECT count(*) FROM contacts')" 20000 "dados de volta no servidor novo"
is "$(dc exec -T api sh -c 'cd /app/storage/emp/2026/12 && ls | tr "\n" " " && cat do-dia de-antes' < /dev/null | tr '\n' '|')" "de-antes do-dia conteúdo de do-dia|original|" "anexos do dia de volta, sem mexer nos que já estavam lá"
perda=$(sql "SELECT round((to_timestamp($fimreal) - max(at) > interval '0')::int * extract(epoch FROM to_timestamp($fimreal) - max(at)), 1) FROM messages")
awk -v p="$perda" 'BEGIN { exit !(p != "" && p < 9) }'; check $? "perda de $perda s (trechos fechados a cada 3 s neste teste)"
espera 60 "[ \"\$(estado system)\" = $B1 ] && [ \$(seg \"\$(estado until)\") -ge $(date +%s) ]"; check $? "a cópia contínua segue no banco restaurado"

echo "== Prazo, disco cheio e desligar"
sed -i "s/^BACKUP_CONTINUOUS_SECONDS=.*/&\nBACKUP_CONTINUOUS_DAYS=0\nBACKUP_CONTINUOUS_BASE_DAYS=0\nBACKUP_HOUR=$(date -u +%-H)/" "$T/env"
escreve; antes=$(ls "$D" | grep -cE '^[0-9A-F]{24}'); dc up -d wal >/dev/null 2>&1; sleep 25
ls "$D" | grep -cE '^[0-9A-F]{24}' | { read -r n; [ "$n" -lt "$antes" ]; }; check $? "o que passou do prazo é apagado"
sed -i 's/^BACKUP_CONTINUOUS_BASE_DAYS=.*/BACKUP_CONTINUOUS_BASE_DAYS=7/' "$T/env"; dc up -d wal >/dev/null 2>&1; ate "$(($(date +%s) + 5))"
r=$(BACKUP_SISTEMA=$B1 restaura --momento ultimo --teste); echo "$r" | grep -q 'contacts  *20000'; check $? "e o que ficou ainda restaura"
sed -i 's/^BACKUP_CONTINUOUS_MIN_FREE_MB=.*/BACKUP_CONTINUOUS_MIN_FREE_MB=999999999/' "$T/env"; dc up -d wal >/dev/null 2>&1
espera 40 'estado error | grep -q "pouco espaço" && [ -z "$(sql "SELECT 1 FROM pg_replication_slots")" ]'; check $? "disco quase cheio: a cópia para e solta o banco, e avisa"
sed -i 's/^BACKUP_CONTINUOUS_MIN_FREE_MB=.*/BACKUP_CONTINUOUS_MIN_FREE_MB=200/; $ a BACKUP_CONTINUOUS=false' "$T/env"; dc up -d wal >/dev/null 2>&1
espera 40 '[ "$(estado on)" = false ] && [ -z "$(sql "SELECT 1 FROM pg_replication_slots")" ]'; check $? "desligada: não guarda mais nada no banco"

fi

[ "$fails" = 0 ] && exit 0
echo; echo "$fails verificação(ões) falharam"; diario; exit 1
