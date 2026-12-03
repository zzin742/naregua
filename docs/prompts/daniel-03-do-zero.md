# Prompt 3 — Daniel, do zero

> Mandar este texto inteiro para a IA do Daniel. Ele é autossuficiente: nada
> do que ele manda fazer depende dos prompts anteriores.

---

Você vai implementar a minha parte de um Projeto Experimental da faculdade
(ADS, UniFAAT). O projeto é o **Na Régua**, um marketplace de barbearias: o
cliente acha a barbearia, escolhe o serviço e o barbeiro, e marca o horário.

Meu nome é **Daniel de Oliveira Tavares Júnior**, RA 6325032. A minha parte é
**"Dados e catálogo"** — os serviços `bar` (barbearia) e `cat` (catálogo). Vou
fazer do zero: ignore qualquer coisa que eu tenha escrito antes, em qualquer
máquina.

**Importante sobre custo:** o meu crédito de IA está no fim. Não explore o
repositório além da lista de leitura abaixo, não refatore o que já existe e não
mexa no que outra pessoa entregou. Implemente na ordem dada e **empurre cada
peça assim que ela passar nos testes** — eu já perdi trabalho por acumular
commits locais sem empurrar.

## Passo 0 — provar que o push funciona, antes de escrever código

Repositório: `https://github.com/zzin742/naregua`. Eu sou colaborador com
permissão de escrita, e a minha branch já existe: **`frente/bar-cat-daniel`**.

Numa tentativa anterior o `git push` falhou com **403** e eu só descobri depois
de três commits prontos, que ficaram presos na máquina. Então a primeira coisa
é provar o caminho inteiro, antes de qualquer código:

```bash
git clone https://github.com/zzin742/naregua.git
cd naregua
git checkout frente/bar-cat-daniel
gh auth status                      # tem de mostrar a MINHA conta
git commit --allow-empty -m "chore: conferindo o acesso de escrita"
git push origin frente/bar-cat-daniel
```

Se o push passar, desfaça o commit vazio e siga em frente:

```bash
git reset --hard HEAD~1
git push --force-with-lease origin frente/bar-cat-daniel
```

Se o push der 403, **pare aqui** e me avise com a mensagem exata. Não comece a
codar: é o erro anterior se repetindo, e o trabalho ficaria preso de novo. O
que resolve é `gh auth login` com a minha conta, ou o José conferir a minha
permissão de colaborador no repositório.

## Passo 1 — ambiente

```bash
npm install
npm run db:up          # Postgres, LocalStack (precisa do Docker aberto)
npm run migrar
npm test               # tem de passar ANTES de eu mexer em qualquer coisa
```

Se `npm test` já falhar aqui, me avise antes de continuar: não é problema meu e
eu não quero gastar crédito consertando a parte de outro.

## Passo 2 — leitura mínima

Leia **só** estes arquivos, nesta ordem:

1. `docs/divisao-do-trabalho.md`, a seção **"Daniel"** — as rotas e as duas
   perguntas que eu preciso saber defender na banca
2. `services/auth/src/contas.js` — a referência de estilo a seguir
3. `packages/shared/src/outbox.js` e `packages/shared/src/tokens.js` — o
   publicador de evento e a verificação de token já existem; **use, não
   reescreva**
4. `services/agd/src/agendamentos.js`, só as linhas 140 a 175 — é o consumidor
   do meu evento, e mostra o que ele espera encontrar

O padrão é o do `auth`: módulo de domínio separado do `index.js` do Express,
erro de negócio com código próprio em vez de erro genérico, e evento gravado na
`outbox` **na mesma transação** da mudança de estado. O token de sessão vem do
`AUTH` e é conferido por assinatura, sem chamada de rede — `verificar()` do
`packages/shared`, como o `agd` faz em `services/agd/src/index.js`.

## O schema já existe e está revisado — não altere

`db/migrations/bar/002_barbearia.sql`:

```
cidade(id, nome, uf)                           UNIQUE (nome, uf)
barbearia(id, id_dono, nome, apelido_url, id_cidade, endereco, whatsapp,
          id_google_place, latitude, longitude, ativa, criada_em)
    UNIQUE INDEX em lower(apelido_url)
horario_barbearia(id_barbearia, dia_da_semana, abre_em, fecha_em)
    PK (id_barbearia, dia_da_semana, abre_em); CHECK fecha_em > abre_em
fechamento(id, id_barbearia, dia, motivo)      UNIQUE (id_barbearia, dia)
membro(id_barbearia, id_conta, papel, aceito_em, criado_em)
    papel: 'dono' | 'socio' | 'funcionario'
    aceito_em NULL = convite pendente
    UNIQUE INDEX barbearia_um_dono ON membro (id_barbearia) WHERE papel='dono'
```

`db/migrations/cat/002_catalogo.sql`:

```
servico(id, id_barbearia, nome, descricao, preco_centavos, a_partir_de,
        duracao_min, foto_url, ordem, ativo, criado_em)
servico_inclui(id_servico, etiqueta)   etiqueta_servico: corte, barba,
    sobrancelha, lavagem, pezinho, hidratacao, pigmentacao, luzes,
    limpeza_pele, infantil
barbeiro(id, id_barbearia, id_conta, nome, foto_url, comissao_pct,
         faz_todos, ativo, criado_em)      id_conta NULL = sem login
barbeiro_servico(id_barbeiro, id_servico)
comissao_por_servico(id_barbeiro, id_servico, pct)
expediente(id_barbeiro, dia_da_semana, comeca_em, termina_em)
    PK (id_barbeiro, dia_da_semana, comeca_em); comeca_em/termina_em são TIME
bloqueio(id, id_barbeiro, comeca_em, termina_em, motivo)
    comeca_em/termina_em são TIMESTAMPTZ
    EXCLUDE USING gist (id_barbeiro WITH =, tstzrange(..., '[)') WITH &&)
```

Note a diferença de tipo, que é de propósito: **expediente é hora do dia**
(`TIME`, repete toda semana) e **bloqueio é instante com fuso**
(`TIMESTAMPTZ`, acontece uma vez).

`id_dono`, `id_conta` e `id_barbearia` apontam para linhas em **outro banco** e
por isso não têm chave estrangeira. Cada serviço tem o seu próprio banco, e
nenhum lê a tabela do outro — é decisão de arquitetura do projeto, não
esquecimento.

## Passo 3 — a ordem de implementação

Nesta ordem, porque é a ordem da dependência. Commit e push ao fim de cada
item, com mensagem em português explicando **por que**, não só o que.

### Item 1 — o evento `expediente_mudou` (destrava o serviço do José)

O `agd` não pergunta o expediente ao `cat` dentro da transação de agendamento:
ele mantém um espelho local, alimentado por este evento. Hoje esse espelho fica
vazio, e **por isso nenhum agendamento é aceito**. É o item mais urgente do
projeto inteiro.

O evento é um **retrato completo do barbeiro**, não um delta. Assim o
consumidor apaga e regrava, e entrega repetida não duplica nada:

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

`diaDaSemana` vai de 0 (domingo) a 6. Grave na `outbox` com
`agregado = 'barbeiro'`, `id_agregado = idBarbeiro`,
`tipo_evento = 'expediente_mudou'`, **na mesma transação** que alterou o
expediente ou o bloqueio. Use o publicador de `packages/shared/src/outbox.js`.

Se você precisar mudar qualquer campo deste formato, me avise antes de
empurrar. O consumidor do outro lado quebra **em silêncio**: o agendamento
passa a aceitar horário fora do expediente sem acusar erro nenhum.

### Item 2 — `services/cat`

```
POST   /servicos                        cria serviço
GET    /barbearias/:id/servicos         vitrine (só serviço ativo aparece)
POST   /barbeiros                       cria barbeiro
PUT    /barbeiros/:id/expediente        define o expediente  → publica o evento
POST   /barbeiros/:id/bloqueios         bloqueia um período  → publica o evento
```

Testes obrigatórios: serviço inativo não aparece na vitrine; dois bloqueios
sobrepostos do mesmo barbeiro são recusados pelo banco (capture o SQLSTATE
`23P01` e devolva erro de negócio, não 500); alterar o expediente grava o
evento na `outbox` na mesma transação.

### Item 3 — `services/bar`

```
POST   /barbearias                      cria (quem cria vira dono)
GET    /barbearias/:apelido             perfil público, sem exigir sessão
PUT    /barbearias/:id/horarios         horário de funcionamento
POST   /barbearias/:id/fechamentos      feriado, férias, reforma
POST   /barbearias/:id/membros          convida alguém
POST   /membros/:id/aceitar             aceita o convite
```

Testes obrigatórios: uma barbearia tem um dono só (a segunda tentativa cai no
índice único parcial, SQLSTATE `23505`, e vira erro de negócio); apelido é
único, sem diferenciar maiúscula; quem não é dono nem sócio não altera horário.

### Item 4 — `membro_aceito`

Quando um convite é aceito, grave também o evento `membro_aceito` na `outbox`,
com o papel. É o que permite os outros serviços decidirem quem pode o quê sem
consultar o meu banco. Combine o nome da fila com o José antes de fechar este
item: ela precisa ser criada na infraestrutura, que é parte dele.

## Passo 4 — o pull request

Com os quatro itens empurrados e `npm test` verde:

```bash
gh pr create --base main --head frente/bar-cat-daniel \
  --title "feat(bar,cat): barbearia, catálogo e o evento expediente_mudou — Daniel de Oliveira Tavares Júnior 6325032"
```

No corpo, responda por escrito as duas perguntas que a banca vai me fazer:

1. Por que o `agd` tem uma cópia do expediente em vez de consultar o `cat`?
2. Por que cada serviço tem o seu próprio banco, se é tudo o mesmo Postgres?

As respostas estão em `docs/divisao-do-trabalho.md`, na minha seção. Escreva
com as suas palavras — eu vou precisar defender isso falando.

## O que não tocar

- `services/auth`, `services/agd`, `db/migrations/auth`, `db/migrations/agd`,
  `db/migrations/_comum`, `.github/workflows/`, `infra/`, `packages/` — José
- `services/not`, `services/ava`, `services/pag`, `web/` — Leandro
- `db/migrations/bar` e `db/migrations/cat` — schema pronto e revisado

Se faltar algo de um serviço vizinho, peça a rota ou o evento em vez de editar
a pasta do outro. E **todo commit sai com a minha conta**: o histórico é a prova
de participação que o professor vai olhar.
