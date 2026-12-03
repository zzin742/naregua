# Evidências dos critérios de aceite — Na Régua

Este documento liga cada critério do `quadro-acompanhamento-criterios.md`
à evidência que o comprova, com o caminho do arquivo e o resultado
medido. A intenção é que a verificação não dependa de confiar na nossa
palavra: cada linha aponta para algo que o orientador pode abrir, rodar
ou acessar.

**Grupo:** José Henrique Teixeira Luiz (3225002), Daniel de Oliveira
Tavares Júnior (6325032), Leandro Duarte (6325072).

**Repositório:** <https://github.com/zzin742/naregua>
**Entrega documental:** PR #58, em `Projetos/NaRegua/`
**Conta AWS da medição:** 227895737777 (AWS Academy Learner Lab)
**Data das medições:** 03/12/2026

---

## Quadro resumido

| ID | Critério | Situação | Onde conferir |
|----|----------|----------|---------------|
| C1 | Arquitetura de Microsserviços | atendido | `services/`, 8 serviços e 8 bancos |
| C2 | Integração com API Externa | atendido | `web/src/api/google.js` — Google Places |
| C3 | Banco com justificativa técnica | atendido | `db/migrations/agd/002_agendamento.sql` |
| C4 | Deploy em nuvem | atendido | ALB respondendo, 7 serviços |
| C5 | Infraestrutura com Terraform | atendido | `infra/`, 103 recursos aplicados |
| C6 | CI/CD com GitHub Actions | atendido | `.github/workflows/`, CI bloqueia merge |
| C7 | Cobertura de testes ≥ 60% | atendido | **76,0%** |
| C8 | Monitoramento Prometheus + Grafana | atendido | 7 de 7 alvos UP |
| C9 | Documentação técnica (8 documentos) | atendido | PR #58, 10 arquivos |
| C10 | Participação nos encontros | do orientador | — |

---

## C1 — Arquitetura de microsserviços

Oito serviços, cada um com **banco de dados próprio**:

```
services/   agd ass auth ava bar cat not pag
db/migrations/   agd ass auth ava bar cat not pag  (+ _comum)
```

Nenhum serviço lê a tabela do outro. O que atravessa a fronteira são
eventos, pelo padrão **outbox** — o evento é gravado na mesma transação
que muda o estado (`packages/shared/src/outbox.js`), publicado no SNS e
consumido de uma fila SQS por serviço
(`packages/shared/src/consumidor.js`).

O `not` não expõe HTTP nenhum: só consome filas. É o que garante, na
estrutura e não só na intenção, que falha no envio de notificação não
derruba um agendamento.

Onde um serviço precisa de dado do outro para decidir, ele mantém um
**espelho de leitura** alimentado por evento — `expediente_espelho`,
`bloqueio_espelho`, `membro_espelho` — em vez de fazer chamada HTTP
dentro de uma transação.

## C2 — Integração com API externa

`web/src/api/google.js` consome a **Google Places API**
(`https://places.googleapis.com/v1`). A barbearia tem o campo
`id_google_place`, e as avaliações públicas do Google aparecem junto com
as nossas.

A chave vem de `VITE_GOOGLE_API_KEY` e **não está no repositório**.

## C3 — Banco de dados com justificativa técnica

PostgreSQL, escolhido pela razão que está no ADR-003 e que se vê em uma
linha:

```sql
CONSTRAINT cadeira_ocupada_uma_vez EXCLUDE USING gist (
  id_barbeiro WITH =,
  tsrange((dia + comeca_em), (dia + termina_em), '[)') WITH &&
) WHERE (status IN ('agendado', 'concluido'))
```

A garantia central do produto — **a mesma cadeira não é vendida duas
vezes** — é imposta pelo banco, não pela aplicação. A diferença aparece
sob concorrência: entre ler "está livre" e gravar existe uma janela, e
sob carga ela é alcançada. A constraint não tem janela.

Medido localmente, 12 pedidos simultâneos no mesmo horário:

```
8. 12 SIMULTANEOS -> 1 aceito, 11 recusados por horario_ocupado, 0 outros | 3664 ms
```

## C4 — Deploy em nuvem (AWS)

ALB da medição: `naregua-dev-alb-313864746.us-east-1.elb.amazonaws.com`

> **Este endereço não responde mais, e isso é de propósito.** A camada
> efêmera é derrubada ao fim de cada sessão porque RDS, NAT e ALB
> consomem o crédito do Learner Lab enquanto estiverem de pé. O ALB
> recebe um nome novo a cada `apply`, então o endereço acima vale para a
> medição de 03/12/2026 e não como link permanente. As telas abaixo são
> o registro do ambiente no ar; para vê-lo ao vivo, um `terraform apply`
> na camada efêmera mais o Deploy reconstroem tudo em poucos minutos.

![Serviço auth respondendo pelo ALB](evidencias/01-alb-auth-saude.png)

![Serviços ECS e instância RDS](evidencias/05-ecs-servicos-e-rds.png)

```
auth  {"servico":"auth","ok":true}   [HTTP 200]
bar   {"servico":"bar","ok":true}    [HTTP 200]
cat   {"servico":"cat","ok":true}    [HTTP 200]
agd   {"servico":"agd","ok":true}    [HTTP 200]
ass   {"servico":"ass","ok":true}    [HTTP 200]
ava   {"servico":"ava","ok":true}    [HTTP 200]
pag   {"servico":"pag","ok":true}    [HTTP 200]
```

ECS Fargate, RDS PostgreSQL, ElastiCache, SNS, SQS e ECR. Criar conta,
autenticar e criar barbearia funcionam na nuvem, não só na máquina.

> **Restrição do ambiente, registrada:** o papel `voclabs` do AWS Academy
> nega `servicediscovery:CreatePrivateDnsNamespace` e `CreateHttpNamespace`.
> A descoberta de serviço por Cloud Map foi posta atrás da variável
> `usar_cloud_map`, e no lab o Prometheus encontra os serviços pelo ALB.
> O custo disso está escrito em `infra/ambientes/dev/efemera/variaveis.tf`.

## C5 — Infraestrutura com Terraform

Três camadas, pela razão de ciclo de vida e não de organização:

| Camada | O que guarda | Por que separada |
|---|---|---|
| `infra/bootstrap` | bucket de state, tabela de lock | precisa existir antes do primeiro `init` |
| `infra/ambientes/dev/persistente` | ECR, SNS, SQS | sobrevive entre sessões; apagar perderia imagem e fila |
| `infra/ambientes/dev/efemera` | VPC, ALB, ECS, RDS, observabilidade | é quem gasta crédito; vive derrubada entre sessões |

`Apply complete! Resources: 103 added, 0 changed, 0 destroyed.`

`terraform validate` e `terraform fmt -check` passam na CI, nas duas
camadas de ambiente.

## C6 — CI/CD com GitHub Actions

`.github/workflows/ci.yml` e `.github/workflows/deploy.yml`.

A CI roda lint, testes com banco de verdade, os testes de constraint, a
cobertura, `terraform validate` nas duas camadas, e **constrói a imagem
de cada um dos oito serviços**. Branch protegida: CI vermelha não
merge (RNF-015).

O Deploy **não** dispara por `push`. Dispara por `workflow_run` depois
do CI, e só se ele tiver passado — o que vai para a AWS é sempre um
commit cujos testes passaram. O checkout usa `workflow_run.head_sha`, e
não a ponta da branch: sem isso, um push durante o deploy mandaria para
a nuvem código que ninguém testou.

A imagem é marcada com o SHA do commit, nunca `latest`: os repositórios
do ECR são imutáveis, e `latest` recusaria o segundo push.

![CI e Deploy verdes no GitHub Actions](evidencias/06-github-actions-ci-deploy.png)

Na tela acima o Deploy #32 aparece vermelho. Ficou no registro de
propósito, porque o motivo é o próprio mecanismo funcionando:

```
Error acquiring the state lock
ConditionalCheckFailedException: The conditional request failed
  Path:      naregua-tfstate-227895737777/dev/efemera.tfstate
  Operation: OperationTypeApply
```

Um `terraform apply` rodava na máquina local enquanto o Deploy tentava
aplicar o mesmo state. A tabela de lock no DynamoDB recusou o segundo —
que é exatamente o que ela existe para fazer. O deploy seguinte, com o
lock livre, passou.

## C7 — Cobertura de testes

```
GLOBAL   3507   4613   76.0%
APROVADO: 76.0% >= 60%
```

A regra é **soma das linhas cobertas ÷ soma das linhas executáveis**, de
todos os serviços juntos — e não média de porcentagens, que mascararia
um serviço sem teste. Os 14 arquivos sem teste nenhum **entram no
denominador**: a medida não melhora por ignorar o que não foi testado.

Medida pela CI a cada execução (`db/testes/cobertura.sh`), com o
relatório publicado como artefato.

## C8 — Monitoramento com Prometheus e Grafana

Grafana da medição:
`http://naregua-dev-alb-313864746.us-east-1.elb.amazonaws.com/grafana`
(mesma ressalva do C4: o endereço some com a camada efêmera).

```
/prometheus/-/healthy      200
alvos do Prometheus        7 de 7 UP
Grafana -> Prometheus      200, com dado
```

![Alvos do Prometheus, 7 de 7 UP](evidencias/02-prometheus-alvos.png)

A fonte de dados do Grafana não é configurada à mão: nasce de um arquivo
provisionado pela própria task definition, em
`infra/ambientes/dev/efemera/observabilidade.tf`.

![Fonte de dados Prometheus provisionada no Grafana](evidencias/03-grafana-datasource.png)

A consulta `up` pelo Grafana devolve as sete séries com valor `1` — o
painel lendo o Prometheus de verdade, e não apenas apontado para ele:

![Consulta up no Grafana, 7 séries](evidencias/04-grafana-explore-up.png)

P95 de latência por serviço, consultado no Prometheus que roda na AWS:

| serviço | P95 | requisições medidas |
|---|---|---|
| cat | 10 ms | 210 |
| agd | 10 ms | 168 |
| auth | 10 ms | 183 |
| bar | 9 ms | 173 |
| ass | 10 ms | 172 |
| ava | 9 ms | 172 |
| pag | 9 ms | 170 |

As fronteiras do histograma (`packages/shared/src/metricas.js`) incluem
`0.4` de propósito: `histogram_quantile` interpola dentro do balde, e o
RNF-001 fala em 400 ms. Sem um balde exatamente ali, o número relatado
seria interpolado entre 0,3 e 0,5 — e não mediria o limite que o
requisito define.

Há ainda `outbox_pendencia_mais_antiga_segundos` (RNF-018): a idade do
evento mais antigo ainda não publicado. É a métrica que denuncia o
publicador parado — o modo de falhar em que tudo responde e nada é
entregue.

## C9 — Documentação técnica

Dez arquivos em `Projetos/NaRegua/`, entregues pelo PR #58: os oito
documentos numerados, mais `MVP.txt` e `README.md`.

O ADR-007 registra, em vez de esconder, que o esqueleto de
infraestrutura veio de um projeto anterior do grupo (Arremate), de qual
parte veio e o que foi refeito.

## C10 — Participação nos encontros

Avaliação do orientador.

---

## Telas, e por que elas existem

A camada efêmera é derrubada entre sessões, então nenhum endereço da
nuvem serve como link permanente. As seis telas abaixo foram capturadas
em 03/12/2026, com o ambiente no ar, e ficam versionadas em
`docs/evidencias/`:

| Arquivo | O que mostra | Critério |
|---|---|---|
| `01-alb-auth-saude.png` | `/api/auth/saude` respondendo pelo ALB | C4 |
| `02-prometheus-alvos.png` | 7 alvos, todos `1/1 up` | C8 |
| `03-grafana-datasource.png` | fonte Prometheus provisionada, `default` | C8 |
| `04-grafana-explore-up.png` | `up` no Grafana, 7 séries com valor `1` | C8 |
| `05-ecs-servicos-e-rds.png` | 10 serviços ECS `ACTIVE`, RDS `available` | C4 |
| `06-github-actions-ci-deploy.png` | CI #84 e Deploy #34 verdes na `main` | C6 |

Os números do ECS e do RDS vêm da API da AWS (`aws ecs
describe-services`, `aws rds describe-db-instances`) e não do console:
o comando está na própria tela, e pode ser repetido por quem quiser
conferir.

## O que não está pronto, dito aqui em vez de descoberto na banca

1. **Controle de papel no painel da barbearia.** O AGD confere a sessão,
   mas não sabe quem é dono ou membro de qual barbearia. O evento
   `membro_aceito` existe e o CAT já mantém o espelho de membros; falta
   replicá-lo no AGD. Até lá, qualquer conta autenticada abre o painel —
   e a própria tela diz isso.

2. **Descoberta de serviço por Cloud Map**, bloqueada pelo papel do
   Learner Lab (ver C4). Pelo ALB, cada raspagem do Prometheus cai numa
   tarefa sorteada; com uma tarefa por serviço o número é o mesmo, com
   mais de uma a série ficaria intercalada.

3. **`tests/http.test.js` ausente** no `not`. Ele tem teste de regra de
   negócio, não de rota. O `ass`, o `ava` e o `pag` ganharam o teste de
   rota no PR #13.

4. **A camada efêmera é derrubada entre sessões**, por decisão de custo:
   RDS, NAT e ALB consomem o crédito do lab enquanto estiverem de pé.
   Subir de novo é um `terraform apply` mais o Deploy.
