# Contratos dos eventos de `bar` e `cat`

**Frente:** Dados e catálogo — Daniel de Oliveira Tavares Júnior (6325032)

Este documento é o acordo entre quem publica e quem consome. Quem mudar um
campo avisa antes (divisão do trabalho, regra 4).

Os dois eventos saem pela outbox, **na mesma transação** da mudança. A
entrega é ao menos uma vez e sem ordem garantida: todo consumidor precisa
ser idempotente.

---

## `expediente_mudou` — `cat` → `agd`

Publicado quando muda o expediente semanal ou um bloqueio de um barbeiro.
Alimenta `expediente_espelho` e `bloqueio_espelho` no `agd` (ADR-005).

| Campo da outbox | Valor |
|---|---|
| `agregado` | `barbeiro` |
| `id_agregado` | id do barbeiro |
| `tipo_evento` | `expediente_mudou` |

```json
{
  "id_barbeiro": "uuid",
  "id_barbearia": "uuid",
  "gerado_em": "2027-03-09T17:02:11.123456+00:00",
  "expediente": [
    { "dia_da_semana": 2, "comeca_em": "09:00:00", "termina_em": "12:00:00" }
  ],
  "bloqueios": [
    { "id": "uuid", "comeca_em": "2027-03-09T15:00:00+00:00",
      "termina_em": "2027-03-09T16:00:00+00:00", "motivo": "almoço" }
  ]
}
```

- Os campos de `expediente` e de `bloqueios` têm o **mesmo nome e tipo** das
  colunas de `expediente_espelho` e `bloqueio_espelho`
  (`db/migrations/agd/002_agendamento.sql`).
- **É o estado inteiro do barbeiro, não a diferença.** Lista vazia quer dizer
  "não tem nada": o consumidor apaga o que tinha.
- `bloqueios` traz só os que ainda não terminaram. Bloqueio passado não muda
  decisão nenhuma do `agd`, já que horário no passado é recusado antes.
- `gerado_em` vem do relógio do banco do `cat`, em ISO 8601 **com microssegundos**, e é **crescente por barbeiro,
  na ordem dos commits** (trava na linha do barbeiro + `clock_timestamp()`).

### Como o `agd` deve aplicar

Ainda **não existe** consumidor no `agd`: hoje ele só lê os espelhos. É a
tarefa T-009 do planejamento ("CAT publica; AGD consome"). A metade do `cat`
está pronta. Proposta para a metade do `agd`, numa transação só:

```sql
-- 1. trava o barbeiro e descarta o evento velho ou repetido
--    (o último gerado_em aplicado pode morar numa tabela pequena,
--     ex.: espelho_versao(id_barbeiro PK, gerado_em))
SELECT gerado_em FROM espelho_versao WHERE id_barbeiro = $1 FOR UPDATE;
-- se existir e for >= payload.gerado_em: não faz nada e confirma a mensagem

-- 2. substitui tudo daquele barbeiro
DELETE FROM expediente_espelho WHERE id_barbeiro = $1;
DELETE FROM bloqueio_espelho  WHERE id_barbeiro = $1;
INSERT INTO expediente_espelho (...) SELECT ... FROM jsonb_to_recordset($2);
INSERT INTO bloqueio_espelho  (...) SELECT ... FROM jsonb_to_recordset($3);

-- 3. registra a versão aplicada
INSERT INTO espelho_versao VALUES ($1, $4)
  ON CONFLICT (id_barbeiro) DO UPDATE SET gerado_em = EXCLUDED.gerado_em;
```

Com isso, o evento repetido não faz nada, o que chega fora de ordem é
descartado, e um evento perdido é corrigido pela próxima mudança daquele
barbeiro.

---

## `membro_aceito` — `bar` → `cat`

Publicado quando alguém aceita um convite, e também quando a barbearia é
criada (o dono entra já aceito). Alimenta `membro_espelho` no `cat`, que
decide quem pode editar o catálogo (ADR-003: o `cat` não lê o banco do
`bar`).

| Campo da outbox | Valor |
|---|---|
| `agregado` | `membro` |
| `id_agregado` | id do membro |
| `tipo_evento` | `membro_aceito` |

```json
{
  "id_membro": "uuid",
  "id_barbearia": "uuid",
  "id_conta": "uuid",
  "papel": "dono | socio | funcionario",
  "aceito_em": "2026-12-02T18:00:00.000Z"
}
```

O consumidor do `cat` (`services/cat/src/membros.js`) faz UPSERT e só
sobrescreve quando o `aceito_em` recebido não é mais velho que o gravado.

---

## O que falta fora desta frente

| O quê | Onde | Por quê |
|---|---|---|
| Consumidor de `expediente_mudou` no `agd` | `services/agd` | sem ele os espelhos nunca são preenchidos (T-009) |
| Tópico `membro-aceito` e fila `cat-espelhar-membro` (+ DLQ) | `infra/ambientes/dev/persistente/main.tf` e `infra/localstack-init/` | o inventário não tem o evento |
| `infra/localstack-init/10-mensageria.sh` com os tópicos do Na Régua | `infra/` | o script ainda cria as filas do projeto anterior (leilão, caução) |
| Publicador da outbox ligado nos serviços | todos os que publicam | nenhum serviço chama `criarPublicador` ainda: os eventos ficam na outbox |
| `bar` e `cat` na matriz de imagens do CI | `.github/workflows/ci.yml` | hoje só `auth` e `agd` são construídos e provados |

O `cat` lê a URL da fila em `URL_FILA_MEMBRO_ACEITO`. Sem ela, o serviço sobe
e atende normalmente, mas a cópia de membros não se atualiza.

### Limite conhecido

Não existe evento de saída de membro. Quem deixa a barbearia continua em
`membro_espelho` até existir um `membro_removido`: a remoção de membro nem
existe como rota no `bar` hoje.
