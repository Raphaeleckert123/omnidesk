#!/bin/sh
# Testa o deploy/update.sh sem Docker: um "GitHub" falso (repositório numa pasta) e um comando docker falso
# que registra as chamadas e simula a API saudável ou com defeito.
set -u
ROOT="$(cd "$(dirname "$0")/.." && pwd)"
T=$(mktemp -d)
trap 'rm -rf -- "$T"' EXIT
fails=0
check() { if [ "$1" = 0 ]; then echo "OK   $2"; else echo "FALHA $2"; fails=$((fails + 1)); fi; }
G="git -c user.name=teste -c user.email=teste@exemplo.com -c init.defaultBranch=main"

mkdir -p "$T/bin" "$T/w/deploy"
cp "$ROOT/deploy/update.sh" "$T/w/deploy/" && cp "$ROOT/.gitignore" "$T/w/" && echo "services: {}" > "$T/w/docker-compose.yml"
(cd "$T/w" && $G init -q && $G add -A && $G commit -qm base)
$G clone -q --bare "$T/w" "$T/origin.git" && $G clone -q "$T/origin.git" "$T/proj"
cat > "$T/bin/docker" <<'EOS'
#!/bin/sh
echo "docker $*" >> "$FAKE_LOG"
case "$*" in
  info*) exit 0 ;;
  *"ps --services"*) printf 'postgres\napi\n' ;;
  *"exec -T postgres pg_dump"*) echo "DUMP" ;;
  *"config --images"*) printf 'caddy:2\nproj-api\nfixa@sha256:aa\n' ;;
  *"image inspect"*) case "$*" in *caddy*) cat "$FAKE_IMG" ;; *) echo sha256:igual ;; esac ;;
  tag*) case "$*" in *caddy*) echo "$2" > "$FAKE_IMG" ;; esac ;;
  *"pull --ignore-buildable"*) [ -n "${FAKE_PULL_FAIL:-}" ] && exit 1; [ -n "${FAKE_NEW_IMG:-}" ] && echo "$FAKE_NEW_IMG" > "$FAKE_IMG"; exit 0 ;;
  *"exec -T api wget"*) [ "$(cat "$FAKE_IMG")" = sha256:ruim ] && exit 1
    [ -n "${FAKE_UNHEALTHY:-}" ] && [ "$(git rev-parse HEAD)" = "$(cat "$FAKE_BAD")" ] && exit 1; echo '{"status":"ok"}' ;;
  *"config -q"*) [ -n "${FAKE_CONFIG_FAIL:-}" ] && exit 1; exit 0 ;;
esac
exit 0
EOS
chmod +x "$T/bin/docker"
newver() { (cd "$T" && rm -rf -- pub && $G clone -q origin.git pub && cd pub && echo "$1" >> mudancas && $G add -A && $G commit -qm "$1" && $G push -q origin HEAD:main && git rev-parse HEAD); }
export PATH="$T/bin:$PATH" FAKE_LOG="$T/docker.log" FAKE_BAD="$T/bad" FAKE_IMG="$T/img" UPDATE_HEALTH_WAIT=6
cd "$T/proj"; echo sha256:v1 > "$FAKE_IMG"
U="sh deploy/update.sh"
subject() { git log -1 --format=%s; }

$U --verificar >/dev/null; check $? "sem novidade: --verificar sai com 0"
newver "Melhoria A" >/dev/null
$U --verificar >/dev/null; [ $? = 10 ]; check $? "com novidade: --verificar sai com 10 e não mexe"
[ "$(subject)" = base ]; check $? "  …o código continua o mesmo"
echo n | $U >/dev/null; [ "$(subject)" = base ]; check $? "perguntou e a pessoa disse não: nada muda"
$U --sim >/dev/null; [ $? = 0 ] && [ "$(subject)" = "Melhoria A" ]; check $? "atualiza com --sim"
ls backups/antes-atualizacao_*.dump >/dev/null 2>&1; check $? "  …fez backup do banco antes"
grep -n "" "$FAKE_LOG" | grep -q "pg_dump" && [ "$(grep -n 'pg_dump' "$FAKE_LOG" | cut -d: -f1)" -lt "$(grep -n ' build' "$FAKE_LOG" | cut -d: -f1)" ]
check $? "  …backup antes de recompilar"
grep -q "up -d" "$FAKE_LOG" && grep -q "exec -T api wget" "$FAKE_LOG"; check $? "  …recompilou, subiu e conferiu a API"
grep -q "pull --ignore-buildable" "$FAKE_LOG" && grep -q "build --pull" "$FAKE_LOG"; check $? "  …com as imagens base atualizadas"
newver "Versão com defeito" > "$FAKE_BAD"
: > "$FAKE_LOG"
FAKE_UNHEALTHY=1 $U --sim >/dev/null; [ $? = 1 ] && [ "$(subject)" = "Melhoria A" ]; check $? "API não sobe na versão nova: volta sozinho para a anterior"
[ "$(grep -c ' build' "$FAKE_LOG")" = 2 ]; check $? "  …e recompila a versão anterior"
FAKE_CONFIG_FAIL=1 $U --sim >/dev/null; [ $? = 1 ] && [ "$(subject)" = "Melhoria A" ]; check $? "falta variável no .env: para antes de compilar e não muda nada"
echo "alteração local" >> docker-compose.yml
$U --sim >/dev/null; [ $? = 1 ] && [ "$(subject)" = "Melhoria A" ]; check $? "arquivo alterado no computador: não atualiza nem apaga a alteração"
grep -q "alteração local" docker-compose.yml; check $? "  …a alteração local continua lá"
git checkout -q docker-compose.yml
mkdir deploy/.atualizando; $U --sim >/dev/null; [ $? = 1 ]; check $? "outra atualização em andamento: não roda duas ao mesmo tempo"; rmdir deploy/.atualizando
$U --sim >/dev/null; [ "$(subject)" = "Versão com defeito" ] && [ ! -d deploy/.atualizando ]; check $? "atualiza quando está tudo certo e libera a trava"
[ -z "$(git status --porcelain)" ]; check $? "não deixa arquivos soltos no projeto (log, backup e trava ignorados pelo git)"
grep -q "== Atualizado para" deploy/atualizacoes.log; check $? "registra tudo em deploy/atualizacoes.log"

# Sem versão nova: só as imagens do sistema (correções de segurança do banco, do Caddy...)
img() { cat "$FAKE_IMG"; }
dumps() { ls backups/*.dump 2>/dev/null | wc -l; }
: > "$FAKE_LOG"; n=$(dumps)
$U --sim >/dev/null; [ $? = 0 ] && grep -q "pull --ignore-buildable" "$FAKE_LOG" && grep -q "build --pull" "$FAKE_LOG" && ! grep -q "up -d" "$FAKE_LOG" && [ "$(dumps)" = "$n" ]
check $? "sem versão nova e sem imagem nova: procura, mas não reinicia nada nem faz backup"
: > "$FAKE_LOG"; $U --verificar >/dev/null; [ $? = 0 ] && ! grep -q pull "$FAKE_LOG"; check $? "--verificar não baixa imagem"
: > "$FAKE_LOG"; echo n | $U >/dev/null; ! grep -q pull "$FAKE_LOG"; check $? "perguntou e a pessoa disse não: não baixa imagem"
sleep 1; : > "$FAKE_LOG"; n=$(dumps)
FAKE_NEW_IMG=sha256:v2 $U --sim >/dev/null; [ $? = 0 ] && [ "$(img)" = sha256:v2 ] && [ "$(dumps)" = $((n + 1)) ] && [ "$(grep -n pg_dump "$FAKE_LOG" | cut -d: -f1)" -lt "$(grep -n 'up -d' "$FAKE_LOG" | cut -d: -f1)" ]
check $? "imagem nova do sistema: faz backup e só depois reinicia"
: > "$FAKE_LOG"; FAKE_NEW_IMG=sha256:ruim $U --sim >/dev/null; [ $? = 1 ] && [ "$(img)" = sha256:v2 ] && [ "$(grep -c 'up -d' "$FAKE_LOG")" = 2 ]
check $? "a API não volta com a imagem nova: desfaz e sobe a anterior"
grep -q "docker tag.*@" "$FAKE_LOG"; [ $? = 1 ]; check $? "  …sem tentar renomear imagem presa por digest"
: > "$FAKE_LOG"; FAKE_PULL_FAIL=1 $U --sim >/dev/null; [ $? = 1 ] && ! grep -q "up -d" "$FAKE_LOG"; check $? "sem conseguir baixar: avisa e não mexe em nada"
[ ! -d deploy/.atualizando ]; check $? "libera a trava em todos os casos"
echo "alteração local" >> docker-compose.yml; : > "$FAKE_LOG"
$U --sim >/dev/null; [ $? = 0 ] && ! grep -q pull "$FAKE_LOG"; check $? "arquivo alterado no computador: não recompila"; git checkout -q docker-compose.yml

[ "$fails" = 0 ] && echo "Atualizador: todos os testes passaram." || { echo "$fails falha(s)"; exit 1; }
