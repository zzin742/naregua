/**
 * Espelhos de leitura do AGD, alimentados por evento do CAT (ADR-005).
 *
 * Por que existir: `agendar()` precisa saber se o horário cabe no
 * expediente do barbeiro, e essa pergunta é feita **dentro** da
 * transação do agendamento. Uma chamada HTTP ao CAT ali dentro
 * seguraria a transação pelo tempo da rede, e todo agendamento daquele
 * barbeiro ficaria na fila atrás dela. O preço de espelhar é
 * consistência eventual: mudar o expediente leva alguns segundos para
 * valer no agendamento. A fonte de verdade continua sendo o CAT.
 *
 * O evento é um **retrato completo** do barbeiro, não um delta. Por
 * isso o tratamento é apagar e regravar: entrega repetida — que o
 * contrato da fila garante acontecer, porque é "ao menos uma vez" —
 * produz exatamente o mesmo estado final.
 *
 * ## O contrato é o do publicador, em snake_case
 *
 * Os campos são os de `docs/contratos-eventos-bar-cat.md`, e são os
 * nomes das colunas do banco do CAT: `id_barbeiro`, `dia_da_semana`,
 * `comeca_em`, `termina_em`. Este arquivo já nasceu uma vez com os
 * mesmos campos em camelCase, inventados aqui, e as duas metades
 * passaram nos seus próprios testes enquanto a emenda entre elas não
 * existia: o `cat` publicava `id_barbeiro`, o esquema exigia
 * `idBarbeiro`, todo retrato caía como fora do contrato e o espelho
 * nunca era preenchido. Sem erro nenhum aparecendo, porque retrato fora
 * do contrato é descartado de propósito. Quem publica define o nome.
 *
 * As horas chegam como `HH:MM:SS`, que é o que o driver do Postgres
 * devolve para coluna `TIME`. `HH:MM` também é aceito, para quem monta
 * o retrato à mão.
 *
 * ## O retrato atrasado, e por que `gerado_em` decide
 *
 * O SQS **não garante ordem**. Dois retratos do mesmo barbeiro podem
 * chegar trocados, e aplicar o mais velho por último deixaria o
 * espelho num estado que o CAT já abandonou — e aí o agendamento passa
 * a recusar horário legítimo, ou a aceitar horário que não existe
 * mais.
 *
 * `gerado_em` vem do `clock_timestamp()` do banco do CAT, dentro da
 * transação que mudou o expediente, com a linha do barbeiro travada.
 * É crescente por barbeiro na ordem dos COMMITs — um relógio da
 * origem, não do consumidor. A regra: aplica só o que é estritamente
 * mais novo que o último aplicado. Igual é reentrega, e mais velho é
 * retrato atrasado; os dois são descartados e a mensagem sai da fila,
 * porque reentregar repetiria o mesmo descarte.
 *
 * ## Por que a versão mora em tabela própria
 *
 * Deduzir a versão de `max(atualizado_em)` dos espelhos parece bastar e
 * não basta: **retrato vazio apaga as duas tabelas**. Barbeiro sem
 * expediente e sem bloqueio não deixa linha, o `max` volta NULL, a
 * versão é esquecida, e um retrato antigo que chegue depois é aplicado
 * como se fosse novo. `espelho_versao` sobrevive ao retrato vazio.
 */

import { z } from 'zod';
import { pool as poolPadrao } from './db.js';
import { transacaoEm } from '@naregua/shared';

// `HH:MM:SS` do driver do Postgres, ou `HH:MM` escrito à mão.
const HORA = /^([01]\d|2[0-3]):[0-5]\d(:[0-5]\d)?$/;

const esquema = z.object({
  id_barbeiro: z.string().uuid(),
  // Vem no contrato e não é usado aqui: o espelho é por barbeiro. Fica
  // declarado para o retrato ser recusado se o publicador parar de mandar.
  id_barbearia: z.string().uuid().optional(),
  gerado_em: z.string().min(1).optional(),
  expediente: z.array(z.object({
    dia_da_semana: z.number().int().min(0).max(6),
    comeca_em: z.string().regex(HORA, 'use HH:MM ou HH:MM:SS'),
    termina_em: z.string().regex(HORA, 'use HH:MM ou HH:MM:SS'),
  })).default([]),
  bloqueios: z.array(z.object({
    id: z.string().uuid(),
    comeca_em: z.string().datetime({ offset: true }),
    termina_em: z.string().datetime({ offset: true }),
    motivo: z.string().max(120).nullish(),
  })).default([]),
});

/** Erro de contrato: o retrato não serve, e repetir não conserta. */
export class RetratoInvalido extends Error {
  constructor(motivo) {
    super(motivo);
    this.codigo = 'retrato_invalido';
  }
}

/** `09:00` e `09:00:00` são a mesma hora: compara em segundos. */
function emSegundos(hora) {
  const [h, m, s = 0] = hora.split(':').map(Number);
  return h * 3600 + m * 60 + s;
}

/**
 * Aplica um retrato de `expediente_mudou` nos espelhos.
 *
 * @param corpo         o payload do evento, como o CAT publica
 * @param pendenteDesde ISO-8601, só usado se o payload não trouxer
 *                      `gerado_em`: é o `pendente_desde` que o
 *                      publicador da outbox manda como atributo da
 *                      mensagem. Sem nenhum dos dois, o retrato é
 *                      tratado como o mais novo — é o que o semeador
 *                      da demonstração faz.
 * @returns `{ aplicado, idBarbeiro, faixas, bloqueios }`
 */
export async function espelharExpediente(corpo, { pendenteDesde, pool = poolPadrao } = {}) {
  let dados;
  try {
    dados = esquema.parse(corpo);
  } catch (e) {
    throw new RetratoInvalido(
      `expediente_mudou fora do contrato: ${e.issues?.[0]?.path?.join('.') ?? '?'} ${e.issues?.[0]?.message ?? e.message}`,
    );
  }

  for (const faixa of dados.expediente) {
    if (emSegundos(faixa.termina_em) <= emSegundos(faixa.comeca_em)) {
      throw new RetratoInvalido(
        `expediente do dia ${faixa.dia_da_semana} termina em ${faixa.termina_em}, que não é depois de ${faixa.comeca_em}`,
      );
    }
  }

  // O relógio da origem, em ordem de autoridade: `gerado_em` do payload
  // (o contrato), depois o atributo `pendente_desde` da mensagem, e por
  // fim o relógio local — este só para o semeador e para teste.
  const bruto = dados.gerado_em ?? pendenteDesde;
  const relogio = bruto ? new Date(bruto) : new Date();
  if (Number.isNaN(relogio.getTime())) {
    throw new RetratoInvalido(`gerado_em ilegível: ${bruto}`);
  }

  const idBarbeiro = dados.id_barbeiro;

  return transacaoEm(pool, async (cx) => {
    // Trava por barbeiro, para que dois retratos simultâneos não se
    // entrelacem: sem isto, um poderia apagar as linhas do outro entre
    // o DELETE e o INSERT, e o espelho ficaria com meio retrato.
    //
    // Trava de aviso e não `SELECT ... FOR UPDATE` em `espelho_versao`:
    // na primeira mudança de um barbeiro a linha ainda não existe, e
    // `FOR UPDATE` não tem o que travar — duas transações passariam
    // juntas justamente no caso em que as duas vão inserir.
    await cx.query('SELECT pg_advisory_xact_lock(hashtext($1))', [idBarbeiro]);

    const { rows: [versao] } = await cx.query(
      'SELECT gerado_em FROM espelho_versao WHERE id_barbeiro = $1',
      [idBarbeiro],
    );

    if (versao && new Date(versao.gerado_em) >= relogio) {
      const repetido = new Date(versao.gerado_em).getTime() === relogio.getTime();
      return {
        aplicado: false,
        motivo: repetido ? 'retrato_repetido' : 'retrato_mais_velho_que_o_espelho',
        idBarbeiro,
        faixas: 0,
        bloqueios: 0,
      };
    }

    await cx.query('DELETE FROM expediente_espelho WHERE id_barbeiro = $1', [idBarbeiro]);
    await cx.query('DELETE FROM bloqueio_espelho   WHERE id_barbeiro = $1', [idBarbeiro]);

    for (const f of dados.expediente) {
      await cx.query(
        `INSERT INTO expediente_espelho
           (id_barbeiro, dia_da_semana, comeca_em, termina_em, atualizado_em)
         VALUES ($1, $2, $3, $4, $5)`,
        [idBarbeiro, f.dia_da_semana, f.comeca_em, f.termina_em, relogio],
      );
    }

    for (const b of dados.bloqueios) {
      await cx.query(
        `INSERT INTO bloqueio_espelho
           (id, id_barbeiro, comeca_em, termina_em, motivo, atualizado_em)
         VALUES ($1, $2, $3, $4, $5, $6)`,
        [b.id, idBarbeiro, b.comeca_em, b.termina_em, b.motivo ?? null, relogio],
      );
    }

    await cx.query(
      `INSERT INTO espelho_versao (id_barbeiro, gerado_em)
            VALUES ($1, $2)
       ON CONFLICT (id_barbeiro)
       DO UPDATE SET gerado_em = EXCLUDED.gerado_em, aplicado_em = clock_timestamp()`,
      [idBarbeiro, relogio],
    );

    return {
      aplicado: true,
      idBarbeiro,
      faixas: dados.expediente.length,
      bloqueios: dados.bloqueios.length,
    };
  });
}

/**
 * Função `tratar` para o consumidor da fila.
 *
 * Retrato fora do contrato **não** volta para a fila: repetir não
 * conserta dado malformado, e a reentrega só empurraria a mensagem para
 * a DLQ depois de três tentativas inúteis. O erro é registrado e a
 * mensagem segue para o descarte do consumidor.
 */
export function tratarExpedienteMudou({ pool } = {}) {
  return async ({ idEvento, corpo, atributos }) => {
    const pendenteDesde = atributos?.pendente_desde?.Value
      ?? atributos?.pendente_desde?.StringValue;

    try {
      const r = await espelharExpediente(corpo, { pendenteDesde, pool });
      if (!r.aplicado) {
        console.log(`espelho: retrato ${idEvento} descartado (${r.motivo})`);
      }
      return r;
    } catch (e) {
      if (e instanceof RetratoInvalido) {
        console.error(`espelho: ${e.message} (evento ${idEvento}) — descartado`);
        return { aplicado: false, motivo: e.codigo };
      }
      throw e;      // falha de banco: volta para a fila
    }
  };
}
