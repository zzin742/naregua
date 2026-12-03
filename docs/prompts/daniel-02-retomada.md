# Prompt 2 — Daniel (retomada)

> Mandar este texto inteiro para a IA do Daniel. Ele substitui o prompt
> anterior na prática: o de antes serve de referência, este é a ordem de
> serviço.

---

Você vai retomar a minha frente de um Projeto Experimental da faculdade (ADS,
UniFAAT). O projeto é o **Na Régua**, um marketplace de barbearias. Meu nome é
Daniel e a minha frente é **"Dados e catálogo"** — os serviços `bar` e `cat`.

## Onde as coisas estão hoje

Repositório: `https://github.com/zzin742/naregua`. Eu já sou colaborador com
permissão de escrita. A minha branch é **`frente/bar-cat-daniel`** e ela está
exatamente no commit em que foi criada: **nada do meu trabalho chegou ao
repositório ainda**. O Leandro já empurrou a frente dele e abriu o pull request
#1; o José já empurrou a dele. Falta só a minha.

Eu já implementei parte disso numa máquina antiga, em três commits locais que
nunca foram empurrados. Se aquela máquina estiver ao seu alcance, recuperar
esses commits é mais barato que reescrever — veja o passo 1.

**Importante sobre custo:** o meu crédito de IA está acabando. Então não gaste
chamada em exploração larga, em refatorar o que já existe nem em reescrever o
que outra pessoa entregou. Leia só o que a lista abaixo manda ler, implemente na
ordem dada, e **empurre cada peça assim que ela passar nos testes** — não
acumule trabalho local, porque foi exatamente assim que eu perdi os três
commits da outra máquina.

## Passo 0 — provar que o push funciona, antes de escrever código

Na outra máquina o `git push` falhou com 403 e eu só descobri depois de três
commits prontos. Então a primeira coisa é provar o caminho inteiro:

```bash
git clone https://github.com/zzin742/naregua.git
cd naregua
git checkout frente/bar-cat-daniel
gh auth status                      # tem de mostrar a minha conta, não outra
git commit --allow-empty -m "chore: conferindo o acesso de escrita"
git push origin frente/bar-cat-daniel
```

Se o push passar, apague o commit vazio e siga:

```bash
git reset --hard HEAD~1
git push --force-with-lease origin frente/bar-cat-daniel
```

Se o push der **403**, pare aqui e me avise com a mensagem exata. Não comece a
codar: é o erro da outra máquina se repetindo, e o trabalho ficaria preso
local de novo. O que resolve é o `gh auth login` com a minha conta (não com
token de terceiro) ou o José conferir a minha permissão de colaborador.

## Passo 1 — tentar recuperar o que já existe

Se a máquina antiga estiver acessível, os três commits locais lá valem mais que
código novo. De lá:

```bash
git bundle create daniel.bundle frente/bar-cat-daniel
```

Traga o `daniel.bundle` para esta máquina e aplique:

```bash
git fetch /caminho/para/daniel.bundle frente/bar-cat-daniel:recuperado
git log --oneline frente/bar-cat-daniel..recuperado
git cherry-pick <cada commit, em ordem>
```

Rode os testes, e se passarem, empurre. Se a máquina não estiver acessível,
pule este passo e implemente do zero na ordem do passo 3.

## Passo 2 — subir o ambiente e ler o necessário

```bash
npm install
npm run db:up
npm run migrar
npm test            # tem de passar antes de eu mexer em qualquer coisa
```

Leia apenas estes arquivos, nesta ordem:

1. `docs/divisao-do-trabalho.md` — a seção "Daniel", com as rotas e as duas
   perguntas que eu preciso saber defender na banca
2. `db/migrations/bar/002_barbearia.sql` e `db/migrations/cat/002_catalogo.sql`
   — **o meu schema já existe e está correto; não altere**
3. `services/auth/src/contas.js` — a referência de estilo
4. `services/agd/src/agendamentos.js` — o consumidor do meu evento

O padrão a seguir é o do `auth`: módulo de domínio separado do `index.js` do
Express, erro de negócio com código próprio em vez de erro genérico, e evento
gravado na `outbox` **na mesma transação** da mudança de estado.

## Passo 3 — a ordem de implementação

Nesta ordem, porque é a ordem da dependência. Commit e push ao fim de cada
item.

### 1. O evento `expediente_mudou` (é o que destrava o serviço do José)

O `agd` não pergunta o expediente ao `cat` dentro da transação de agendamento —
ele mantém um espelho local, e esse espelho é alimentado por este evento. As
tabelas `expediente_espelho` e `bloqueio_espelho` já existem no banco do `agd`.

O evento é um **retrato completo do barbeiro**, não um delta. O consumidor
apaga e regrava, e assim a entrega repetida não duplica nada:

```json
{
  "idBarbeiro": "uuid",
  "expediente": [
    { "diaDaSemana": 1, "comecaEm": "09:00", "terminaEm": "18:00" }
  ],
  "bloqueios": [
    {
      "id": "uuid",
      "comecaEm": "2026-12-05T13:00:00-03:00",
      "terminaEm": "2026-12-05T14:00:00-03:00",
      "motivo": "almoço"
    }
  ]
}
```

`diaDaSemana` vai de 0 (domingo) a 6. Horário de expediente é hora do dia
(`TIME`), bloqueio é instante com fuso (`TIMESTAMPTZ`) — são tipos diferentes
de propósito, e o espelho reflete isso.

Grave na `outbox` com `agregado = 'barbeiro'`, `id_agregado = idBarbeiro`,
`tipo_evento = 'expediente_mudou'`, **na mesma transação** que alterou o
expediente ou o bloqueio.

Se você mudar qualquer campo deste formato, me avise antes de empurrar: o
consumidor do outro lado quebra em silêncio, e o agendamento passa a aceitar
horário fora do expediente sem acusar nada.

### 2. `services/cat` — serviços, barbeiros, expediente, bloqueios

```
POST   /servicos                        cria serviço
GET    /barbearias/:id/servicos         vitrine (só serviço ativo aparece)
POST   /barbeiros                       cria barbeiro
PUT    /barbeiros/:id/expediente        define o expediente  → publica o evento
POST   /barbeiros/:id/bloqueios         bloqueia um período  → publica o evento
```

Testes obrigatórios: serviço inativo não aparece na vitrine; dois bloqueios do
mesmo barbeiro não se sobrepõem; alterar expediente grava o evento na `outbox`
na mesma transação.

### 3. `services/bar` — a barbearia

```
POST   /barbearias                      cria (quem cria vira dono)
GET    /barbearias/:apelido             perfil público, sem exigir sessão
PUT    /barbearias/:id/horarios         horário de funcionamento
POST   /barbearias/:id/fechamentos      feriado, férias, reforma
POST   /barbearias/:id/membros          convida alguém
POST   /membros/:id/aceitar             aceita o convite
```

Testes obrigatórios: uma barbearia tem um dono só; apelido é único; quem não é
dono nem gerente não altera horário.

### 4. Permissão por papel, via `membro_aceito`

Quando um convite é aceito, grave o evento `membro_aceito` na `outbox`, com o
papel. É o que permite os outros serviços decidirem quem pode o quê sem
consultar o meu banco. Combine o nome da fila com o José antes de terminar
este item — ela precisa ser criada na infraestrutura dele.

## Passo 4 — o pull request

Quando os quatro itens estiverem empurrados:

```bash
gh pr create --base main --head frente/bar-cat-daniel \
  --title "feat(bar,cat): barbearia, catálogo e o evento expediente_mudou — Daniel de Oliveira Tavares Júnior 6325032"
```

No corpo, escreva o que cada serviço faz, por que o `agd` tem um espelho do
expediente em vez de consultar o `cat`, e por que cada serviço tem o seu
próprio banco. Essas duas perguntas são as que eu vou responder na arguição.

## O que não tocar

- `services/auth`, `services/agd`, `db/migrations/auth`, `db/migrations/agd`,
  `db/migrations/_comum` — frente do José
- `services/not`, `services/ava`, `services/pag`, `web/` — frente do Leandro
- `db/migrations/bar` e `db/migrations/cat` — o schema está pronto e revisado
- `.github/workflows/`, `infra/` — frente do José

Se faltar algo de um serviço vizinho, peça a rota ou o evento em vez de editar
a pasta do outro. E **todo commit sai com a minha conta** — é o histórico que o
professor vai olhar para ver a participação de cada um.
