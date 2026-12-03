-- Cópia de quem trabalha em cada barbearia, alimentada por `membro_aceito`.
--
-- O CAT precisa saber se quem edita o catálogo é dono ou sócio da casa, e
-- essa informação mora no banco do BAR — que o CAT não pode ler (ADR-003).
-- É o mesmo arranjo do expediente no AGD (ADR-005), na direção contrária:
-- o BAR é a fonte de verdade; aqui é cópia para decidir localmente.
--
-- O preço é o mesmo também: aceitar o convite leva alguns segundos para
-- valer no catálogo, enquanto o evento percorre outbox -> SNS -> SQS.
CREATE TABLE membro_espelho (
  id_barbearia  UUID NOT NULL,
  id_conta      UUID NOT NULL,
  papel         VARCHAR(20) NOT NULL,
  aceito_em     TIMESTAMPTZ NOT NULL,
  -- Id do evento que deixou a linha como está. A entrega é ao menos uma
  -- vez; com ele dá para ver no banco qual mensagem foi aplicada.
  id_evento     UUID,
  atualizado_em TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (id_barbearia, id_conta)
);

COMMENT ON TABLE membro_espelho IS
  'Copia de leitura dos membros aceitos, publicada pelo BAR. Fonte de verdade e o BAR';
