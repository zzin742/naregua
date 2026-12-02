/**
 * NOT — serviço de notificação.
 *
 * Não expõe HTTP. Só consome filas SQS (uma por tipo de evento).
 * É o isolamento que garante que falha no provedor de e-mail não
 * bloqueia o agendamento.
 */

import { criarConsumidor } from '@naregua/shared';
import {
  tratarAgendamentoCriado,
  tratarAgendamentoCancelado,
  tratarAtendimentoConcluido,
} from './notificacoes.js';
import { pool } from './db.js';

const URL_BASE = process.env.AWS_ENDPOINT ?? 'http://localhost:4566';
const URL_FILA_CRIADO = process.env.URL_FILA_AGENDAMENTO_CRIADO
  ?? `${URL_BASE}/000000000000/not-agendamento-criado`;
const URL_FILA_CANCELADO = process.env.URL_FILA_AGENDAMENTO_CANCELADO
  ?? `${URL_BASE}/000000000000/not-agendamento-cancelado`;
const URL_FILA_CONCLUIDO = process.env.URL_FILA_ATENDIMENTO_CONCLUIDO
  ?? `${URL_BASE}/000000000000/not-atendimento-concluido`;

/**
 * Monta um consumidor para cada fila e despacha para o tratador certo.
 *
 * O padrão — `criarConsumidor` + função `tratar` idempotente — é o mesmo
 * do AGD. Quem consome é responsável por deduplicar (ADR-004).
 */
function criarConsumidorDeEvento(urlFila, tratar) {
  return criarConsumidor({
    urlFila,
    async tratar({ idEvento, corpo }) {
      await tratar({ idEvento, corpo });
    },
  });
}

const consumidorCriado = criarConsumidorDeEvento(
  URL_FILA_CRIADO,
  tratarAgendamentoCriado,
);

const consumidorCancelado = criarConsumidorDeEvento(
  URL_FILA_CANCELADO,
  tratarAgendamentoCancelado,
);

const consumidorConcluido = criarConsumidorDeEvento(
  URL_FILA_CONCLUIDO,
  tratarAtendimentoConcluido,
);

// Só sobe os consumidores fora do contexto de teste.
if (process.env.NODE_ENV !== 'test' && !process.env.NODE_TEST_CONTEXT) {
  console.log('[not] iniciando consumidores...');
  consumidorCriado.iniciar();
  consumidorCancelado.iniciar();
  consumidorConcluido.iniciar();
  console.log('[not] aguardando eventos.');
}

export { consumidorCriado, consumidorCancelado, consumidorConcluido, pool };
