-- Versão do retrato aplicado em cada barbeiro.
--
-- Antes a versão era deduzida de `max(atualizado_em)` das duas tabelas de
-- espelho, e isso tinha um buraco: **retrato vazio apaga as duas tabelas**.
-- Barbeiro que ficou sem expediente nenhum e sem bloqueio nenhum não deixa
-- linha alguma, `max(atualizado_em)` volta NULL, e a versão é esquecida —
-- aí um retrato ANTIGO que chegue depois é aplicado como se fosse novo, e o
-- barbeiro volta a ter expediente que o CAT já tirou.
--
-- Com a versão em tabela própria ela sobrevive ao retrato vazio. É também a
-- proposta do contrato de eventos (docs/contratos-eventos-bar-cat.md), e o
-- lugar natural para a trava por barbeiro: `FOR UPDATE` nesta linha serializa
-- a aplicação de retratos do mesmo barbeiro sem travar os outros.
CREATE TABLE espelho_versao (
  id_barbeiro UUID PRIMARY KEY,

  -- O relógio do CAT, não o nosso: `gerado_em` do payload, gerado com
  -- `clock_timestamp()` dentro da transação que mudou o expediente. Relógio
  -- do consumidor não serviria -- a ordem de chegada no SQS não é a ordem
  -- dos commits na origem.
  gerado_em   TIMESTAMPTZ NOT NULL,

  -- Quando ESTE serviço aplicou. Só para depuração: não decide nada.
  aplicado_em TIMESTAMPTZ NOT NULL DEFAULT clock_timestamp()
);

COMMENT ON TABLE espelho_versao IS
  'Ultimo gerado_em de expediente_mudou aplicado por barbeiro. Descarta retrato velho e repetido';
