# Prompt 2 — Leandro (fechar a frente)

> Mandar este texto inteiro para a IA do Leandro.

---

Você vai fechar a minha frente de um Projeto Experimental da faculdade (ADS,
UniFAAT). O projeto é o **Na Régua**, um marketplace de barbearias. Meu nome é
**Leandro Duarte**, RA 6325072, e a minha frente é **"Eventos e borda"** — os
serviços `not` (notificação), `ava` (avaliação) e `pag` (pagamento), mais a
integração das telas.

## O que já está entregue, e está bom

Eu já empurrei três commits na branch `frente/eventos-leandro` e abri o pull
request **#1**. Os três serviços estão implementados com os testes de
idempotência que o projeto exige, inclusive os casos em paralelo:

- `webhook repetido em paralelo: ainda um registro só`
- `mesmo evento em paralelo: ainda uma notificação só`
- `segunda avaliação do mesmo atendimento é recusada`

Não refaça nada disso. O que falta é o entorno.

## Antes de qualquer coisa: traga as correções que entraram na branch

Duas coisas foram consertadas por fora e já estão na minha branch:

1. O `package-lock.json` da raiz não listava `@naregua/not`, `@naregua/ava`,
   `@naregua/pag`, `@naregua/web`, `axios` nem `vite`. O `npm ci` morria antes
   de rodar teste nenhum, e dois jobs do CI ficavam vermelhos sem culpa do meu
   código.
2. O `web/vite.config.js` mandava `/auth`, `/agd`, `/ava`, `/pag`, `/bar` e
   `/cat` todos para `http://localhost:3000`, com o comentário "gateway" — e
   esse gateway não existe no projeto. A porta 3000 só aparece como porta
   interna do Grafana, publicada em 3030. Resultado: **as minhas telas
   carregavam e não traziam dado nenhum.** Agora cada prefixo vai para a porta
   do seu serviço: auth 3001, bar 3002, cat 3003, agd 3004, ava 3005, pag 3006.

```bash
cd naregua
git checkout frente/eventos-leandro
git pull origin frente/eventos-leandro
npm install
npm run db:up
npm run migrar
npm test            # tem de passar antes de eu mexer em nada
```

Se `npm test` falhar aqui, me avise antes de continuar.

## O que falta na minha frente, em ordem

### 1. Dockerfile para `not`, `ava` e `pag` — JÁ FEITO, não refaça

O José fez enquanto você estava sem crédito. Mudou de forma: em vez de um
`Dockerfile` por serviço, existe **um só na raiz**, parametrizado por
`SERVICO`. As seis cópias eram idênticas e divergiriam na primeira correção.

Fica aqui só o motivo, porque ele vale para o resto do seu trabalho: **a
imagem é o único lugar que revela importação não declarada**, porque
`npm ci --workspace <x>` instala só o que `<x>` declara — no monorepo o
`npm test` passa mesmo com a dependência faltando, porque outro workspace a
instalou. Já aconteceu três vezes neste projeto.

A matriz do CI agora é `[auth, agd, ass, ava, pag, not]`. Se você adicionar
uma importação nova e esquecer o `package.json`, a esteira acusa. Para provar
localmente, sem esperar o CI:

```bash
docker build --build-arg SERVICO=ava -f Dockerfile -t naregua/ava:prova .
docker run --rm -e PORTA=3000 -p 3000:3000 naregua/ava:prova
# noutro terminal:
curl -sf localhost:3000/saude
```

O `not` é a exceção: não tem HTTP, então a prova dele é subir, chegar a
"aguardando eventos" e **continuar de pé sem SQS alcançável**. Está no
`ci.yml`, no passo "Provar que a imagem RODA (worker)".

### 2. Teste da camada HTTP dos três serviços

`auth` e `agd` têm `tests/http.test.js`; os meus três não têm nenhum. Falta
testar o que só aparece na borda: status code certo para cada recusa, corpo
inválido virando 400 e não 500, e o preflight do CORS sendo respondido.

Siga `services/agd/tests/http.test.js` como modelo. O que eu preciso cobrir:

- `ava`: segunda avaliação do mesmo atendimento responde **409**, não 500
- `ava`: nota fora de 1–5 responde **400** com código de negócio
- `pag`: webhook repetido responde **200** dizendo que já foi processado — e
  **não** 409, porque repetir webhook é normal, não é erro do cliente
- `pag`: valor zero responde **400**
- os três: `GET /saude` responde `{ "servico": "<sigla>", "ok": true }`
- os três: requisição `OPTIONS` é respondida com 204 e os cabeçalhos de CORS

### 3. A tela da barbearia precisa funcionar sem o `bar`

`web/src/main.js` hoje exige `?id=UUID` na URL e, sem isso, escreve
"Barbearia não informada". Numa apresentação isso é uma tela de erro.

O `BAR` e o `CAT` ainda não existem — são a frente do Daniel. Enquanto isso, o
semeador da demonstração grava um catálogo em
`web/public/catalogo-semeado.json`, com o id da barbearia, os barbeiros e os
serviços. Faça a tela:

1. tentar ler do serviço real primeiro (`GET /bar/barbearias/:apelido`);
2. se ele não responder, cair no `catalogo-semeado.json`;
3. **mostrar na tela, visível, que o catálogo é semeado** — tem um estilo
   `.aviso` pronto em `web/src/estilo.css`.

O aviso não é detalhe: esconder que o dado é semeado é o tipo de coisa que a
banca pergunta e que não tem resposta boa.

### 4. Não mexa em `web/agendar.html` nem em `web/src/agendar.js`

O José está escrevendo a tela do fluxo do MVP (entrar, ver horário livre,
agendar, cancelar) nesses arquivos, mais `web/src/api/auth.js` e
`web/src/api/agd.js`. A minha parte do `web/` é `index.html`, `src/main.js`,
`src/barbearia.js` e `src/api/{ava,pag,google}.js`.

### 5. A chave do Google, para o dia da apresentação

`web/src/api/google.js` lê `VITE_GOOGLE_API_KEY`. Sem valor, o painel do Google
cai no aviso "Avaliações do Google indisponíveis" — a tela não quebra, porque
eu usei `Promise.allSettled`, mas o termo de aceite exige uma API externa e o
painel vazio é justamente o que o professor vai apontar.

Crie um `web/.env.local` **fora do git** (confira que `.env.local` está no
`.gitignore`; se não estiver, me avise) com:

```
VITE_GOOGLE_API_KEY=a-chave
VITE_ID_GOOGLE_PLACE=o-place-id-de-uma-barbearia-real
```

**Nunca** escreva a chave num arquivo versionado, nem num commit, nem numa
mensagem. Se ela aparecer em arquivo rastreado, me avise para eu revogar.

### 6. Os meus três documentos

Os documentos 01 (Solicitação do Sistema), 02 (Requisitos) e 06 (C4) são da
minha frente e estão em `docs/entregaveis/`. Eles já existem, mas foram
escritos antes dos meus serviços. Leia os três e me diga, em lista curta,
**onde o documento e o código discordam** — principalmente o C4, que descreve
contêineres que ainda não existem. Não reescreva nada sem me avisar: a
arguição é individual e eu preciso saber o que mudou antes de defender.

## Ao terminar

Empurre e atualize o PR #1:

```bash
git push origin frente/eventos-leandro
gh pr comment 1 --body "testes de HTTP e fallback do catalogo"
```

No corpo do PR, responda por escrito as duas perguntas que a banca vai me
fazer:

1. Por que notificação é por evento e não por chamada direta do `agd`?
2. A entrega do evento é "ao menos uma vez". Como o cliente não recebe o mesmo
   lembrete duas vezes?

As respostas estão em `docs/divisao-do-trabalho.md`, na minha seção. Escreva
com as minhas palavras — eu vou precisar defender isso falando, sem o texto na
frente.

## O que não tocar

- `services/auth`, `services/agd`, `db/migrations/{auth,agd,_comum}`,
  `packages/`, `.github/workflows/`, `infra/` — José
- `services/bar`, `services/cat`, `db/migrations/{bar,cat}` — Daniel
- `web/agendar.html`, `web/src/agendar.js`, `web/src/api/auth.js`,
  `web/src/api/agd.js`, `web/src/estilo.css` — José

E **todo commit sai com a minha conta**: o histórico é a prova de participação
que o professor vai olhar.
