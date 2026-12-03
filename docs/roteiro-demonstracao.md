# Roteiro da demonstração — Na Régua

**Grupo:** José Henrique Teixeira Luiz (3225002) · Daniel de Oliveira Tavares
Júnior (6325032) · Leandro Duarte (6325072)
**Alvo:** 12 minutos de demonstração, e depois a arguição

---

## Antes de entrar na sala

Faça isto **15 minutos antes**, não na hora.

```bash
cd naregua
bash scripts/demo.sh
```

O script sobe o banco, aplica as migrations, sobe `auth`, `bar`, `cat` e `agd`,
sobe a interface e semeia dois barbeiros com expediente, três serviços e uma
conta de cliente — **esperando cada peça responder antes da seguinte**. Ele
imprime o e-mail, a senha e o dia sugerido. Anote o dia.

**Sobre as portas:** se alguma das portas de sempre estiver ocupada — nesta
máquina contêineres de outro projeto seguram a 3002 e a 3003 —, o script não
aborta: escolhe a próxima livre, avisa em vermelho qual foi, e repassa a
escolha ao Vite e ao semeador. As URLs que ele imprime no fim são as que
valem. Use essas, não as da tabela abaixo.

Ctrl+C derruba o que ele subiu.

**Checagem de 30 segundos:**

| O quê | Esperado |
|---|---|
| `curl -s localhost:3001/saude` | `{"servico":"auth","ok":true}` |
| `curl -s localhost:3004/saude` | `{"servico":"agd","ok":true}` |
| o BAR e o CAT | use a porta que o script imprimiu; pode não ser 3002 e 3003 |
| `localhost:5173/agendar.html` | a tela do cliente, com e-mail já preenchido |
| `localhost:5173/painel.html` | o painel, com a agenda do dia |

Deixe **quatro abas** abertas e nada mais: a tela do cliente, o painel, um
terminal e o Grafana em `localhost:3030`.

> **Reinicie o Docker Desktop antes.** Quando o CLI do Docker trava — já
> aconteceu nesta máquina — abrir conexão com o Postgres passa de 250 ms para
> 3,5 s, variando a cada tentativa, e a disputa do cartão 6 leva 40 segundos em
> vez de 1. Nada quebra; fica só lento o bastante para estragar o momento.
>
> Se o Docker travar na hora e o Postgres ainda estiver respondendo, **não
> reinicie**: o script detecta isso e não chama o Docker. Em 03/12 a
> demonstração rodou inteira com o CLI do Docker sem responder — 1 aceito e 11
> recusados na disputa, em 3,7 s.

> **Não rode `npm test` depois de semear.** Os testes dão `TRUNCATE` para
> começar limpos: a tela fica vazia e o login passa a dar "e-mail ou senha
> incorretos". Se acontecer, `node scripts/semear-mvp.mjs` devolve tudo em
> poucos segundos, com credenciais novas.

---

## Bloco 1 — O problema (1 min) · DANIEL

> "Barbearia de bairro marca horário por WhatsApp. Quem atende para no meio do
> corte para responder, anota em caderno ou de cabeça, e três coisas acontecem
> sempre: dois clientes marcados na mesma cadeira no mesmo horário; o cliente
> que não sabe se tem vaga sem perguntar, e desiste; e ninguém sabe quanto
> entrou no mês nem quem faltou."

> "O Na Régua é um marketplace de barbearias — e é um produto real, no ar. O
> Projeto Experimental reconstrói o backend com a arquitetura que o termo de
> aceite pede."

> "O núcleo técnico do MVP é uma garantia só: **com vários clientes pedindo ao
> mesmo tempo, a mesma cadeira não é marcada duas vezes.** É isso que a gente
> veio provar."

Bloco falado. Não abra tela ainda.

---

## Bloco 2 — A arquitetura (2 min) · DANIEL

```
   ┌── AUTH ──┐ ┌── BAR ──┐ ┌── CAT ──┐ ┌── ASS ──┐
   │          │ │         │ │         │ │         │
   └── AGD ───┘ └── AVA ──┘ └── PAG ──┘ └── NOT ──┘

   Postgres: UM BANCO POR SERVIÇO, sem acesso cruzado
   Entre eles: SNS → SQS, com outbox
```

Três frases, uma por ideia:

> "São oito serviços, cada um com **o seu próprio banco**. Nenhum lê a tabela
> do outro — a separação é imposta por usuário do Postgres, não por combinação
> entre nós. Com um banco só, o contrato entre serviços viraria a tabela, e
> mudar uma coluna quebraria o vizinho."

> "Eles conversam por evento, com **outbox**: o evento é gravado na mesma
> transação da mudança de estado. Sem isso existe o instante em que o corte
> está marcado e o evento se perdeu, e ninguém nunca fica sabendo."

> "As regras críticas estão **no banco**, como constraint, não só no código. Se
> a aplicação tiver bug, o banco ainda recusa."

**Diga o que não está pronto, aqui, antes que perguntem:** "Os oito serviços
estão implementados. O que falta no meio é um salto só: SNS e SQS, que
dependem do LocalStack. Nesse salto o semeador da demonstração faz de
carteiro — **lê a linha que o serviço gravou na própria outbox** e entrega à
mesma função que o consumidor da fila chama. O payload não é inventado; é o
que o publicador produziu. O que está simulado é o transporte."

---

## Bloco 3 — A tela do cliente (3 min) · JOSÉ

`localhost:5173/agendar.html`. Seis cartões, na ordem do critério de sucesso
do MVP.

**Cartão 1.** Entrar. O e-mail já vem preenchido pelo semeador.

**Cartão 2 e 3.** Escolher serviço, barbeiro e dia, e tocar em *Ver horários*.

> "Esses horários saem do expediente do barbeiro, menos os bloqueios, menos o
> que já está marcado. Repare que às 12h não tem nada: é o almoço, e ele veio
> de um evento, não de uma consulta ao serviço de catálogo."

**Cartão 4.** Agendar. Aparece a confirmação, e o horário **sai da lista**.

**Mostre a recusa.** Toque em *Ver horários* de novo, escolha o mesmo horário
pelo painel na outra aba — ou simplesmente tente agendar duas vezes seguidas.

> "A recusa vem com motivo em português, não com 'erro 409'. E repare: a tela
> acabou de mostrar esse horário como livre. **Consulta não é reserva** — entre
> ver e marcar, outra pessoa pode marcar. Quem garante não é essa lista."

**Cartão 5.** Cancelar um agendamento, e tocar em *Ver horários*: o horário
**volta**.

> "Cancelar libera a cadeira. Concluir não libera, porque o atendimento
> aconteceu. E isso não é código: é o `WHERE status IN (...)` da constraint."

---

## Bloco 4 — O núcleo, na tela (2 min) · JOSÉ

**Este é o momento da apresentação. Não corra.**

Cartão 6, com 12 pedidos. Toque em *Disputar o mesmo horário*.

```
  1 aceito    11 recusados    0 erros crus    1281 ms
  11 × horario_ocupado
```

> "Doze pedidos de agendamento disparados ao mesmo tempo, do navegador, para o
> mesmo barbeiro e o mesmo horário. Um entra. Onze recebem recusa de negócio —
> **não erro interno**."

> "O que garante isso é uma constraint do Postgres:"

```sql
EXCLUDE USING gist (
  id_barbeiro WITH =,
  tsrange((dia + comeca_em), (dia + termina_em), '[)') WITH &&
) WHERE (status IN ('agendado', 'concluido'))
```

> "Verificar no código deixaria uma janela entre o 'está livre' e o 'gravei'.
> Sob dois cliques simultâneos essa janela é alcançada, e os dois entram. A
> constraint não tem janela."

**Então vá ao terminal**, e seja explícito sobre o que é prova:

```bash
cd services/agd && npm test
```

> "A tela é ilustração. A prova é esta: trinta pedidos simultâneos, por teste
> automatizado, e é o critério de sucesso que está escrito no documento 08 — e
> verificado por automação, não por conferência manual."

---

## Bloco 5 — O outro lado do balcão (2 min) · LEANDRO

`localhost:5173/painel.html`.

> "A mesma agenda, do lado da barbearia. O atendimento que o José marcou agora
> aparece aqui."

**Faça um encaixe:** nome, barbeiro, hora, *Encaixar*.

> "Cliente que chegou sem marcar. Não tem conta, é anotado no balcão — e ocupa
> a cadeira **igual a qualquer outro**, pela mesma constraint. Se o horário
> estiver tomado, o encaixe é recusado igual."

**Conclua um atendimento.** O caixa do dia sobe.

> "Só o que foi concluído entra no caixa. Agendado ainda não aconteceu e falta
> não foi paga — somar os três daria um número que a barbearia não tem no
> bolso."

**Aponte o aviso no alto da tela**, não espere perguntarem:

> "Esse painel ainda não controla papel: qualquer conta autenticada abre. O
> `agd` confere a sessão, mas não sabe quem é dono de qual barbearia. O BAR já
> publica `membro_aceito` e o CAT já usa esse espelho para decidir quem edita
> o catálogo — falta o AGD fazer o mesmo. Está escrito na tela em vez de
> escondido."

---

## Bloco 6 — Qualidade e processo (1,5 min) · LEANDRO

```bash
npm test
```

> "Cento e sessenta e dois testes nos seis serviços, nenhuma falha. E o CI faz
> mais do que rodar teste: ele **derruba uma constraint de propósito e exige
> que o teste acuse**. Teste que não falha quando a regra some não prova nada."

> "A esteira roda em cada pull request: testes, as constraints do banco,
> construção das imagens dos serviços e `terraform validate` nas três camadas."

Abra `localhost:3030` e mostre o painel provisionado.

> "Prometheus e Grafana sobem junto, com o painel já provisionado — não é
> configuração feita na mão que se perde."

---

## Bloco 7 — Fechamento (30 s) · DANIEL

> "O que a gente leva do projeto não é o agendamento. É que **regra crítica em
> sistema distribuído não mora no código, mora no banco** — e que verificação
> que não falha quando a regra some não é verificação."

---

## Arguição — quem responde o quê

| Pergunta provável | Quem | Resposta |
|---|---|---|
| Por que oito bancos em vez de um? | Daniel | Acoplamento. Com um banco só, qualquer serviço lê a tabela do outro e o contrato vira a tabela. A separação é imposta por usuário do Postgres, com `REVOKE CONNECT` do público — não por combinação entre nós. |
| Isso não é overengineering para um trabalho de faculdade? | Daniel | O termo de aceite pede microsserviços. E o problema do núcleo é **concorrência**, não distribuição: num monolito a dupla marcação existiria igual. |
| Por que `EXCLUDE USING gist` e não verificar no código? | José | Entre verificar e gravar existe uma janela, e sob dois cliques simultâneos ela é alcançada. A constraint não tem janela. Precisa de `btree_gist`, porque `uuid` não tem classe de operador gist por padrão. |
| Por que `'[)'` e não `'[]'`? | José | Com intervalo fechado, um corte que termina às 10h30 bloquearia o que começa às 10h30 — a agenda perderia um horário a cada atendimento. |
| Por que o `WHERE` na constraint? | José | Sem ele, um agendamento cancelado continuaria ocupando a cadeira para sempre. É o filtro que faz "cancelar libera" valer, sem código nenhum. |
| `now()` não bastaria para saber se o horário já passou? | José | Não. `now()` é `transaction_timestamp()`: congela no início da transação. Como o pedido pode esperar na fila de uma trava, seria julgado com o relógio de antes da espera. Usamos `clock_timestamp()`. |
| Por que o `agd` tem cópia do expediente em vez de consultar o `cat`? | Daniel | Porque a consulta acontece dentro da transação do agendamento. Uma chamada HTTP ali seguraria a transação pelo tempo da rede, e todo agendamento daquele barbeiro ficaria na fila atrás dela. O preço é consistência eventual; a fonte de verdade continua sendo o CAT. |
| E se dois eventos de expediente chegarem fora de ordem? | José | O SQS não garante ordem. Cada evento carrega `pendente_desde`, o instante em que foi gravado na transação da origem; retrato mais velho que o espelho é descartado. |
| E se o serviço cair entre gravar e publicar o evento? | Leandro | Não cai: o evento é gravado na mesma transação, na tabela `outbox`. Um publicador separado lê de lá. É o padrão outbox, na ADR. |
| A entrega é "ao menos uma vez". Como o cliente não recebe o mesmo aviso duas vezes? | Leandro | `UNIQUE (id_evento)` na tabela de notificação. A segunda gravação falha e o envio não acontece. Mesma estratégia no `pag`, com `id_evento_externo`, e no `ass`, com `id_agendamento`. |
| Por que notificação por evento e não chamada direta? | Leandro | Se o `agd` chamasse o `not` por HTTP, o provedor de e-mail fora do ar derrubaria o agendamento junto. |
| O que não está pronto? | Daniel | Os oito serviços existem e os 33 requisitos funcionais estão cobertos. O que falta é operacional: o transporte SNS/SQS na demonstração local, a tela lendo a vitrine do CAT em vez do arquivo semeado, e o controle de papel no painel da barbearia. |
| Isso roda na AWS ou só local? | José | Terraform em três camadas, ECS Fargate, RDS, ALB, SNS/SQS, validado no CI. O que fica no ar é o que o Learner Lab permite manter — a sessão expira. |
| Vocês mudaram de tema no meio? | Daniel | Mudamos: era o Arremate, um leilão de máquinas industriais. Está registrado na ADR-007, inclusive o que foi reaproveitado — o esqueleto de infraestrutura. O domínio, o modelo de dados e a regra crítica foram escritos do zero. |

---

## Se algo der errado ao vivo

| Sintoma | O que fazer |
|---|---|
| A tela não abre | `cat .demo-logs/web.log`. Se o Vite não subiu, `npm run web` à parte. |
| "E-mail ou senha incorretos" com a credencial certa | Algum `npm test` truncou as tabelas. `node scripts/semear-mvp.mjs`. |
| A tela abre e não traz dado nenhum | Algum serviço caiu: `cat .demo-logs/auth.log` e `.demo-logs/agd.log`. |
| "Nenhum horário livre nesse dia" | O dia escolhido é domingo, que não tem expediente no semeador. Use o dia que o script imprimiu. |
| A disputa demora mais de 10 segundos | Docker travado. Não conserte ao vivo: a demonstração continua, só lenta. |
| Um teste falha na hora | **Não tente consertar na frente da banca.** Mostre o último CI verde: `gh run list -R zzin742/naregua`. |

**Regra do dia:** se a tela travar, vá para o terminal e rode os testes. A tela
é ilustração; o teste é a prova que o critério de sucesso exige.
