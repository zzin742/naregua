#!/usr/bin/env bash
#
# Põe a credencial do AWS Academy Learner Lab nos secrets do repositório,
# para o workflow Deploy conseguir falar com a AWS.
#
# Por que existe: o Learner Lab não dá chave permanente. Cada sessão
# abre uma credencial TEMPORÁRIA (`ASIA...` + token de sessão) que morre
# em cerca de 4 horas. Deixar isso no `deploy.yml` como segredo fixo não
# funciona, e digitar os três valores na mão a cada sessão é onde se
# erra um caractere e se perde meia hora achando que a AWS está fora.
#
# Como usar:
#
#   1. Abra o Learner Lab, clique em "AWS Details" e depois em
#      "AWS CLI" -> "Show". Copie o bloco inteiro.
#   2. bash scripts/credenciais-ci.sh
#
# O script lê da área de transferência. Os valores não passam por
# argumento de linha de comando (ficariam visíveis em `ps`), não vão
# para o histórico do shell e não são impressos na tela. Para ler de um
# arquivo em vez da área de transferência:
#
#   bash scripts/credenciais-ci.sh --de-arquivo caminho/do/bloco.txt
#
set -euo pipefail

REPO="${REPO_DESTINO:-zzin742/naregua}"

erro()  { printf '\033[31m%s\033[0m\n' "$*" >&2; }
verde() { printf '\033[32m%s\033[0m\n' "$*"; }
azul()  { printf '\033[34m%s\033[0m\n' "$*"; }

for programa in gh aws; do
  if ! command -v "$programa" >/dev/null 2>&1; then
    erro "falta o \`$programa\` no PATH."
    exit 1
  fi
done

# ── de onde vem o bloco ──────────────────────────────────────────────
if [[ "${1:-}" == '--de-arquivo' ]]; then
  arquivo="${2:-}"
  [[ -r "$arquivo" ]] || { erro "não consigo ler $arquivo"; exit 1; }
  bloco=$(cat "$arquivo")
else
  command -v pbpaste >/dev/null 2>&1 || {
    erro 'sem `pbpaste` (isto é macOS). Use: bash scripts/credenciais-ci.sh --de-arquivo <arquivo>'
    exit 1
  }
  bloco=$(pbpaste)
fi

# ── extrai os três valores ───────────────────────────────────────────
# Aceita `chave=valor` e `chave = valor`, com ou sem aspas, que são as
# formas em que o bloco do lab aparece dependendo de onde foi copiado.
valor_de() {
  printf '%s\n' "$bloco" \
    | sed -n "s/^[[:space:]]*$1[[:space:]]*=[[:space:]]*[\"']\\{0,1\\}\\([^\"']*\\)[\"']\\{0,1\\}[[:space:]]*$/\\1/p" \
    | head -1
}

CHAVE=$(valor_de aws_access_key_id)
SEGREDO=$(valor_de aws_secret_access_key)
TOKEN=$(valor_de aws_session_token)

faltando=()
[[ -n "$CHAVE" ]]   || faltando+=(aws_access_key_id)
[[ -n "$SEGREDO" ]] || faltando+=(aws_secret_access_key)
[[ -n "$TOKEN" ]]   || faltando+=(aws_session_token)

if ((${#faltando[@]})); then
  erro "não achei no texto copiado: ${faltando[*]}"
  erro 'Copie o bloco de "AWS CLI" do AWS Details, inteiro, incluindo a linha [default].'
  exit 1
fi

# Credencial de sessão do Academy começa com ASIA. AKIA é chave
# permanente de conta pessoal -- avisa, mas não impede: pode ser uso
# deliberado em outra conta.
if [[ "$CHAVE" != ASIA* ]]; then
  erro "aviso: a chave não começa com ASIA, então não é do Learner Lab."
  erro "Se for da sua conta pessoal, o custo do ALB e do ECS é seu."
fi

# ── a credencial ainda vale? ─────────────────────────────────────────
# Conferir ANTES de gravar. Secret com credencial morta deixa o Deploy
# vermelho por um motivo que não aparece no log do Terraform.
azul '==> conferindo a credencial na AWS'
identidade=$(
  AWS_ACCESS_KEY_ID="$CHAVE" \
  AWS_SECRET_ACCESS_KEY="$SEGREDO" \
  AWS_SESSION_TOKEN="$TOKEN" \
  AWS_DEFAULT_REGION=us-east-1 \
  aws sts get-caller-identity --output text --query 'Account' 2>&1
) || {
  erro 'a AWS recusou a credencial:'
  erro "    $identidade"
  erro 'A sessão do lab provavelmente expirou. Clique em "Start Lab" e copie de novo.'
  exit 1
}
verde "    conta $identidade respondeu"

# ── grava nos secrets ────────────────────────────────────────────────
# Por `stdin`, nunca por `--body`: argumento de linha de comando aparece
# em `ps` para qualquer processo da máquina.
azul "==> gravando os secrets em $REPO"
printf '%s' "$CHAVE"   | gh secret set AWS_ACCESS_KEY_ID     --repo "$REPO" >/dev/null
printf '%s' "$SEGREDO" | gh secret set AWS_SECRET_ACCESS_KEY --repo "$REPO" >/dev/null
printf '%s' "$TOKEN"   | gh secret set AWS_SESSION_TOKEN     --repo "$REPO" >/dev/null
verde '    AWS_ACCESS_KEY_ID, AWS_SECRET_ACCESS_KEY e AWS_SESSION_TOKEN gravados'

echo
verde 'Pronto. Para implantar agora:'
echo  "  gh workflow run Deploy --repo $REPO"
echo
azul 'A credencial morre junto com a sessão do lab (cerca de 4 h).'
azul 'Depois disso, rode este script de novo antes de implantar.'
