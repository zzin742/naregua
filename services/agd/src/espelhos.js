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
 * ## O retrato atrasado, e por que `pendente_desde` decide
 *
 * O SQS **não garante ordem**. Dois retratos do mesmo barbeiro podem
 * chegar trocados, e aplicar o mais velho por último deixaria o
 * espelho num estado que o CAT já abandonou — e aí o agendamento passa
 * a recusar horário legítimo, ou a aceitar horário que não existe
 * mais.
 *
 * O publicador da outbox já manda `pendente_desde`, o instante em que
 * o evento foi gravado na transação do CAT. É um relógio que vem da
 * origem, não do consumidor. Então a regra é: só aplica o retrato se
 * ele for mais novo que o que está espelhado. O retrato velho é
 * descartado, e a mensagem é apagada da fila — reentregar não
 * melhoraria nada.
 */

import { z } from 'zod';
import { pool as poolPadrao } from './db.js';
import { transacaoEm } from '@naregua/shared';

const HORA = /^([01]\d|2[0-3]):[0-5]\d$/;

const esquema = z.object({
  idBarbeiro: z.string().uuid(),
  expediente: z.array(z.object({
    diaDaSemana: z.number().int().min(0).max(6),
    comecaEm: z.string().regex(HORA, 'use HH:MM'),
    terminaEm: z.string().regex(HORA, 'use HH:MM'),
  })).default([]),
  bloqueios: z.array(z.object({
    id: z.string().uuid(),
    comecaEm: z.string().datetime({ offset: true }),
    terminaEm: z.string().datetime({ offset: true }),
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

/**
 * Aplica um retrato de `expediente_mudou` nos espelhos.
 *
 * @param corpo         o payload do evento
 * @param pendenteDesde ISO-8601; instante em que o CAT gravou o evento.
 *                      Sem ele, o retrato é tratado como o mais novo —
 *                      é o que o semeador da demonstração faz.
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
    if (faixa.terminaEm <= faixa.comecaEm) {
      throw new RetratoInvalido(
        `expediente do dia ${faixa.diaDaSemana} termina em ${faixa.terminaEm}, que não é depois de ${faixa.comecaEm}`,
      );
    }
  }

  // Sem relógio da origem o retrato é considerado o mais novo. Vale para
  // o semeador e para teste; em produção o publicador sempre manda.
  const relogio = pendenteDesde ? new Date(pendenteDesde) : new Date();
  if (Number.isNaN(relogio.getTime())) {
    throw new RetratoInvalido(`pendente_desde ilegível: ${pendenteDesde}`);
  }

  return transacaoEm(pool, async (cx) => {
    // Trava o barbeiro para que dois retratos simultâneos não se
    // entrelacem: sem isto, um poderia apagar as linhas do outro entre
    // o DELETE e o INSERT, e o espelho ficaria com meio retrato.
    await cx.query('SELECT pg_advisory_xact_lock(hashtext($1))', [dados.idBarbeiro]);

    const { rows: [atual] } = await cx.query(
      `SELECT max(atualizado_em) AS em FROM (
         SELECT atualizado_em FROM expediente_espelho WHERE id_barbeiro = $1
         UNION ALL
         SELECT atualizado_em FROM bloqueio_espelho   WHERE id_barbeiro = $1
       ) t`,
      [dados.idBarbeiro],
    );

    if (atual?.em && new Date(atual.em) > relogio) {
      // Retrato mais velho que o espelhado: descarta. A mensagem é
      // apagada da fila pelo consumidor, porque reentregar repetiria o
      // mesmo descarte.
      return {
        aplicado: false,
        motivo: 'retrato_mais_velho_que_o_espelho',
        idBarbeiro: dados.idBarbeiro,
        faixas: 0,
        bloqueios: 0,
      };
    }

    await cx.query('DELETE FROM expediente_espelho WHERE id_barbeiro = $1', [dados.idBarbeiro]);
    await cx.query('DELETE FROM bloqueio_espelho   WHERE id_barbeiro = $1', [dados.idBarbeiro]);

    for (const f of dados.expediente) {
      await cx.query(
        `INSERT INTO expediente_espelho
           (id_barbeiro, dia_da_semana, comeca_em, termina_em, atualizado_em)
         VALUES ($1, $2, $3, $4, $5)`,
        [dados.idBarbeiro, f.diaDaSemana, f.comecaEm, f.terminaEm, relogio],
      );
    }

    for (const b of dados.bloqueios) {
      await cx.query(
        `INSERT INTO bloqueio_espelho
           (id, id_barbeiro, comeca_em, termina_em, motivo, atualizado_em)
         VALUES ($1, $2, $3, $4, $5, $6)`,
        [b.id, dados.idBarbeiro, b.comecaEm, b.terminaEm, b.motivo ?? null, relogio],
      );
    }

    return {
      aplicado: true,
      idBarbeiro: dados.idBarbeiro,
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
