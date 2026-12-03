#!/usr/bin/env bash
#
# Sobe tudo o que a demonstração do MVP precisa, com um comando.
#
# O motivo de existir: a demonstração depende de Postgres, migrations,
# dois serviços Node, o semeador e o Vite, cada um num terminal.
# Lembrar da ordem na frente da banca é onde a apresentação morre — e o
# modo de falhar é silencioso, porque a tela abre e só quebra no
# primeiro clique.
#
# Este script sobe na ordem, ESPERA cada peça responder antes da
# próxima, e derruba o que subiu quando receber Ctrl+C.
#
#   bash scripts/demo.sh            sobe e semeia
#   bash scripts/demo.sh --sem-semear   sobe sem mexer nos dados
#
set -euo pipefail

RAIZ="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
cd "$RAIZ"
LOGS="$RAIZ/.demo-logs"
mkdir -p "$LOGS"

AUTH=http://localhost:3001
BAR=http://localhost:3002
CAT=http://localhost:3003
AGD=http://localhost:3004
WEB=http://localhost:5173

azul()  { printf '\033[34m%s\033[0m\n' "$*"; }
verde() { printf '\033[32m%s\033[0m\n' "$*"; }
erro()  { printf '\033[31m%s\033[0m\n' "$*" >&2; }

pids=()
# Ctrl+C dispara INT e EXIT: sem a guarda, a mensagem de encerramento sai
# duas vezes e parece que algo correu mal.
encerrando=0
encerrar() {
  [[ $encerrando == 1 ]] && return
  encerrando=1
  echo
  azul '==> encerrando'
  for pid in "${pids[@]:-}"; do kill "$pid" 2>/dev/null || true; done
  wait 2>/dev/null || true
  verde 'serviços parados. O Postgres continua de pé (npm run db:down para derrubar).'
}
trap encerrar EXIT INT TERM

# Espera uma URL responder. Sem isto o passo seguinte corre contra um
# serviço que ainda está abrindo conexão com o banco, e falha por
# timing — o pior tipo de erro para depurar ao vivo.
esperar() {
  local url="$1" nome="$2" tentativas="${3:-40}"
  for ((i = 1; i <= tentativas; i++)); do
    if curl -fsS --max-time 2 "$url" >/dev/null 2>&1; then
      verde "    $nome no ar"
      return 0
    fi
    sleep 0.5
  done
  erro "    $nome NÃO respondeu em $url"
  erro "    veja $LOGS/$nome.log"
  return 1
}

azul '==> 1/5 Postgres e Redis'
# Se o Postgres ja responde, nao chama o Docker.
#
# Nao e economia de tempo: e porque o CLI do Docker as vezes para de
# responder nesta maquina, e ai `docker compose` fica preso sem estourar
# prazo nenhum -- a demonstracao morre no primeiro passo com os
# conteineres rodando e o banco atendendo normalmente. O que importa
# aqui e o banco estar alcancavel, e isso se descobre falando com ele.
if node -e "
const pg = require('pg');
const c = new pg.Client({ host: 'localhost', port: 5432, user: 'naregua',
  password: 'naregua', database: 'postgres', connectionTimeoutMillis: 3000 });
c.connect().then(() => c.end()).catch(() => process.exit(1));
" >/dev/null 2>&1; then
  verde '    postgres ja no ar (Docker nao foi chamado)'
else
  if ! docker info >/dev/null 2>&1; then
    erro 'Docker nao esta rodando e o Postgres nao responde em localhost:5432.'
    erro 'Abra o Docker Desktop e repita. Se ele estiver aberto e travado,'
    erro 'reinicie-o: os dados ficam no volume e nada se perde.'
    exit 1
  fi
  # So Postgres e Redis, de proposito -- e NAO `npm run db:up`, que espera a
  # saude de todos os conteineres, LocalStack incluido. O LocalStack carrega
  # provedores sob demanda e, com o limite de memoria deste projeto, as vezes
  # sobe sem abrir o gateway em 4566: fica "unhealthy" para sempre e o
  # `--wait` segura a demonstracao num passo que ela nao precisa. A
  # demonstracao do MVP nao usa SNS nem SQS -- o transporte do evento e o que
  # esta simulado pelo semeador (ver MVP.txt, secao 3). Quem precisa de fila e
  # o teste dos consumidores, e ai `npm run db:up` continua sendo o caminho.
  if ! docker compose up -d --wait postgres redis >/dev/null 2>"$LOGS/docker.log"; then
    erro 'O Docker respondeu, mas o Postgres nao ficou saudavel.'
    erro "    $(tail -1 "$LOGS/docker.log")"
    erro 'Quase sempre e o CLI do Docker travado nesta maquina. Reinicie o'
    erro 'Docker Desktop e repita -- os dados ficam no volume e nada se perde.'
    exit 1
  fi
  verde '    postgres e redis saudaveis'
fi

azul '==> 2/5 migrations'
node db/migrar.js | tail -1

# Porta ocupada por outra coisa some dentro do log do serviço como
# EADDRINUSE, e o script só diz "não respondeu" -- cinco minutos perdidos
# procurando no lugar errado, e ao vivo isso é caro. Confere antes.
ocupadas=()
for porta in 3001 3002 3003 3004 5173; do
  if dono=$(lsof -nP -i "tcp:$porta" -sTCP:LISTEN -F c 2>/dev/null | sed -n 's/^c//p' | head -1); then
    [[ -n "$dono" ]] && ocupadas+=("$porta ($dono)")
  fi
done
if ((${#ocupadas[@]})); then
  erro "Porta(s) em uso antes de começar: ${ocupadas[*]}"
  erro 'Uma demonstração anterior ainda de pé, ou um contêiner de outro'
  erro 'projeto. Derrube o que está lá e repita:'
  erro "  lsof -ti tcp:${ocupadas[0]%% *} | xargs kill"
  exit 1
fi

azul '==> 3/5 serviços'
# BAR e CAT entram aqui porque o semeador passou a usar os dois: a
# barbearia nasce no BAR e o catálogo, a equipe e o expediente no CAT.
# Antes o semeador inventava esses dados; agora eles vêm do serviço.
for s in auth bar cat agd; do
  npm start --workspace "@naregua/$s" >"$LOGS/$s.log" 2>&1 &
  pids+=($!)
done
esperar "$AUTH/saude" auth
esperar "$BAR/saude" bar
esperar "$CAT/saude" cat
esperar "$AGD/saude" agd

azul '==> 4/5 interface'
npm run web >"$LOGS/web.log" 2>&1 &
pids+=($!)
esperar "$WEB" web 60

if [[ "${1:-}" != '--sem-semear' ]]; then
  azul '==> 5/5 semeando'
  # Em Node, e não em curl: o semeador precisa guardar token entre
  # chamadas, fazer de carteiro entre as outboxes e escrever o catálogo
  # que a tela lê.
  node scripts/semear-mvp.mjs || erro '    semeadura falhou; os serviços seguem no ar'
else
  azul '==> 5/5 semeadura pulada'
fi

echo
verde "Agendar:    $WEB/agendar.html"
echo  "Barbearia:  $WEB/?id=<id da barbearia>"
echo  "AUTH:       $AUTH/saude"
echo  "BAR:        $BAR/saude"
echo  "CAT:        $CAT/saude"
echo  "AGD:        $AGD/saude"
echo  "Grafana:    http://localhost:3030"
echo  "Logs:       $LOGS/"
echo
azul 'Ctrl+C derruba os serviços.'
wait
