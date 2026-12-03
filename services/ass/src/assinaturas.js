/**
 * Assinatura: o plano mensal da barbearia (RF-027 a RF-029).
 *
 * O cliente paga um valor por mês e tem direito a um conjunto de
 * serviços, com ou sem limite por ciclo. Quem cobra é a barbearia, em
 * dinheiro ou por fora — este serviço **não processa pagamento**. Ele
 * registra o plano, de quem é a assinatura, até quando ela vale, e
 * quanto já foi usado.
 *
 * Duas regras críticas estão no banco, não aqui:
 *
 *   assinatura_viva_unica    índice único PARCIAL: um cliente tem no
 *                            máximo uma assinatura viva por barbearia.
 *                            Parcial porque assinatura cancelada ou
 *                            inativa pode existir às dezenas no
 *                            histórico — o que não pode é duas valendo
 *                            ao mesmo tempo, e a aplicação sozinha teria
 *                            corrida entre verificar e inserir.
 *
 *   uso_assinatura.id_agendamento UNIQUE
 *                            o mesmo corte não é descontado duas vezes
 *                            do plano. A entrega de evento é "ao menos
 *                            uma vez": sem esta chave, a reentrega de
 *                            `agendamento_criado` cobraria o cliente por
 *                            um corte só duas vezes.
 */

import { pool, emTransacao } from './db.js';

/** Recusa de negócio: tem código próprio e não vira 500. */
export class AssinaturaRecusada extends Error {
  constructor(codigo, mensagem) {
    super(mensagem);
    this.codigo = codigo;
  }
}

/** Status em que a assinatura ainda ocupa a vaga do cliente na barbearia. */
const VIVOS = ['aguardando_pagamento', 'ativa', 'vence_em_breve', 'vencida'];

/** Status em que o plano pode ser usado para descontar um corte. */
const VALENDO = ['ativa', 'vence_em_breve'];

// ── planos ───────────────────────────────────────────────────────────

/**
 * Cria um plano da barbearia, com os serviços que ele cobre.
 *
 * `limiteporCiclo` nulo significa ilimitado dentro do ciclo — é o caso
 * do "corte à vontade", que é como a maioria das barbearias vende.
 */
export async function criarPlano({
  idBarbearia, nome, precoCentavos, descontoPct = null,
  modoCobranca = 'offline', instrucoesPagamento = null, servicos = [],
}) {
  if (servicos.length === 0) {
    throw new AssinaturaRecusada(
      'plano_sem_servico',
      'Um plano precisa cobrir ao menos um serviço, senão não dá direito a nada',
    );
  }

  return emTransacao(async (cx) => {
    const { rows: [plano] } = await cx.query(
      `INSERT INTO plano (id_barbearia, nome, preco_centavos, desconto_pct,
                          modo_cobranca, instrucoes_pagamento)
       VALUES ($1, $2, $3, $4, $5, $6)
       RETURNING *`,
      [idBarbearia, nome, precoCentavos, descontoPct, modoCobranca, instrucoesPagamento],
    );

    for (const s of servicos) {
      await cx.query(
        `INSERT INTO plano_servico (id_plano, id_servico, limite_por_ciclo)
         VALUES ($1, $2, $3)`,
        [plano.id, s.idServico, s.limitePorCiclo ?? null],
      );
    }

    return { ...plano, servicos };
  });
}

/** A vitrine: só plano ativo aparece. O inativo some da venda, não do histórico. */
export async function planosDaBarbearia(idBarbearia) {
  const { rows } = await pool.query(
    `SELECT p.*,
            coalesce(
              json_agg(json_build_object(
                'idServico', ps.id_servico,
                'limitePorCiclo', ps.limite_por_ciclo
              )) FILTER (WHERE ps.id_servico IS NOT NULL),
              '[]'
            ) AS servicos
       FROM plano p
       LEFT JOIN plano_servico ps ON ps.id_plano = p.id
      WHERE p.id_barbearia = $1 AND p.ativo
      GROUP BY p.id
      ORDER BY p.preco_centavos`,
    [idBarbearia],
  );
  return rows;
}

// ── assinaturas ──────────────────────────────────────────────────────

/**
 * O cliente assina um plano.
 *
 * Nasce em `aguardando_pagamento`: a barbearia cobra por fora e confirma
 * depois. Carimbar `ativa` aqui seria dizer que recebeu sem ter
 * recebido.
 */
export async function assinar({ idCliente, idPlano, comecaEm, terminaEm }) {
  const { rows: [plano] } = await pool.query(
    'SELECT * FROM plano WHERE id = $1',
    [idPlano],
  );
  if (!plano) {
    throw new AssinaturaRecusada('plano_nao_encontrado', 'Plano não encontrado');
  }
  if (!plano.ativo) {
    throw new AssinaturaRecusada('plano_inativo', 'Esse plano não está mais à venda');
  }

  try {
    return await emTransacao(async (cx) => {
      const { rows: [nova] } = await cx.query(
        `INSERT INTO assinatura (id_cliente, id_plano, id_barbearia, comeca_em, termina_em)
         VALUES ($1, $2, $3, $4, $5)
         RETURNING *`,
        [idCliente, idPlano, plano.id_barbearia, comecaEm, terminaEm],
      );

      await cx.query(
        `INSERT INTO outbox (agregado, id_agregado, tipo_evento, payload)
         VALUES ('assinatura', $1, 'assinatura_criada', $2)`,
        [nova.id, JSON.stringify({
          id_assinatura: nova.id,
          id_cliente: nova.id_cliente,
          id_barbearia: nova.id_barbearia,
          id_plano: nova.id_plano,
          status: nova.status,
        })],
      );

      return nova;
    });
  } catch (e) {
    // 23505 no índice parcial: o cliente já tem assinatura viva nesta
    // barbearia. A aplicação sozinha teria corrida aqui — dois cliques
    // simultâneos passariam os dois pela verificação antes de qualquer
    // um inserir.
    if (e.code === '23505') {
      throw new AssinaturaRecusada(
        'ja_tem_assinatura',
        'Você já tem uma assinatura nesta barbearia',
      );
    }
    throw e;
  }
}

/** A barbearia confirma que recebeu. É o que torna o plano utilizável. */
export async function confirmarPagamento(idAssinatura) {
  return emTransacao(async (cx) => {
    const { rows: [atual] } = await cx.query(
      'SELECT * FROM assinatura WHERE id = $1 FOR UPDATE',
      [idAssinatura],
    );
    if (!atual) {
      throw new AssinaturaRecusada('nao_encontrada', 'Assinatura não encontrada');
    }
    if (atual.status === 'ativa') {
      return { mudou: false, assinatura: atual };
    }
    if (!VIVOS.includes(atual.status)) {
      throw new AssinaturaRecusada(
        'assinatura_encerrada',
        `Não dá para ativar uma assinatura ${atual.status}`,
      );
    }

    const { rows: [nova] } = await cx.query(
      "UPDATE assinatura SET status = 'ativa' WHERE id = $1 RETURNING *",
      [idAssinatura],
    );

    await cx.query(
      `INSERT INTO outbox (agregado, id_agregado, tipo_evento, payload)
       VALUES ('assinatura', $1, 'assinatura_ativada', $2)`,
      [nova.id, JSON.stringify({
        id_assinatura: nova.id, id_cliente: nova.id_cliente,
        id_barbearia: nova.id_barbearia,
      })],
    );

    return { mudou: true, assinatura: nova };
  });
}

/**
 * Cancela a assinatura e avisa quem depende disso.
 *
 * Era um UPDATE solto, sem transação e sem evento. O efeito: o tópico
 * `assinatura_encerrada` existia na infraestrutura, o publicador estava
 * configurado para ele em `index.js`, e nada no código inteiro gravava
 * esse evento — `assinatura_encerrada` só aparecia como CÓDIGO DE ERRO
 * de `confirmarPagamento`. Quem assinasse o tópico esperaria para sempre
 * por uma mensagem que ninguém produzia.
 *
 * O INSERT na outbox vai na MESMA transação do UPDATE, que é o ponto
 * inteiro do padrão: ou o cancelamento e o aviso acontecem juntos, ou
 * nenhum dos dois. Gravar o evento depois, fora da transação, abriria a
 * janela em que a assinatura está cancelada e ninguém foi avisado.
 *
 * Continua idempotente: cancelar de novo devolve 200 e a mesma linha.
 * Cancelamento é um pedido para chegar a um estado, não uma operação que
 * precise acontecer exatamente uma vez — e o cliente que clicou duas
 * vezes não merece um erro. Mas o evento só sai quando o status REALMENTE
 * mudou, senão cada clique repetido viraria uma notificação.
 */
export async function cancelar(idAssinatura) {
  return emTransacao(async (cx) => {
    const { rows: [atual] } = await cx.query(
      'SELECT * FROM assinatura WHERE id = $1 FOR UPDATE',
      [idAssinatura],
    );
    if (!atual) {
      throw new AssinaturaRecusada('nao_encontrada', 'Assinatura não encontrada');
    }
    if (atual.status === 'cancelada') {
      return atual;
    }

    const { rows: [nova] } = await cx.query(
      "UPDATE assinatura SET status = 'cancelada' WHERE id = $1 RETURNING *",
      [idAssinatura],
    );

    await cx.query(
      `INSERT INTO outbox (agregado, id_agregado, tipo_evento, payload)
       VALUES ('assinatura', $1, 'assinatura_encerrada', $2)`,
      [nova.id, JSON.stringify({
        id_assinatura: nova.id,
        id_cliente: nova.id_cliente,
        id_barbearia: nova.id_barbearia,
        id_plano: nova.id_plano,
        status_anterior: atual.status,
        encerrada_em: new Date().toISOString(),
      })],
    );

    return nova;
  });
}

/** A assinatura viva do cliente nesta barbearia, se houver. */
export async function assinaturaDoCliente(idCliente, idBarbearia) {
  const { rows: [a] } = await pool.query(
    `SELECT * FROM assinatura
      WHERE id_cliente = $1 AND id_barbearia = $2 AND status = ANY($3)
      LIMIT 1`,
    [idCliente, idBarbearia, VIVOS],
  );
  return a ?? null;
}

// ── consumo ──────────────────────────────────────────────────────────

/**
 * Desconta um corte do plano.
 *
 * Chamado pelo consumidor de `agendamento_criado`, e por isso **tem de
 * ser idempotente**: a entrega é ao menos uma vez. A idempotência não é
 * feita por consulta prévia — seria corrida sob reentrega em paralelo —
 * e sim pelo `UNIQUE (id_agendamento)`. A segunda tentativa cai no
 * 23505, e a resposta é "já estava descontado", não erro.
 *
 * O limite por ciclo é conferido **dentro da transação**, depois de uma
 * trava consultiva no par (assinatura, serviço). Sem a trava, dois
 * agendamentos simultâneos do último corte disponível passariam os dois
 * pela contagem antes de qualquer um gravar.
 */
export async function descontarUso({ idAgendamento, idCliente, idBarbearia, idServico, quando }) {
  return emTransacao(async (cx) => {
    const { rows: [assinatura] } = await cx.query(
      `SELECT * FROM assinatura
        WHERE id_cliente = $1 AND id_barbearia = $2 AND status = ANY($3)
        LIMIT 1`,
      [idCliente, idBarbearia, VALENDO],
    );

    if (!assinatura) {
      return { descontado: false, motivo: 'sem_assinatura_valendo' };
    }

    const dia = (quando ?? new Date().toISOString()).slice(0, 10);
    if (dia < assinatura.comeca_em.toISOString().slice(0, 10)
      || dia > assinatura.termina_em.toISOString().slice(0, 10)) {
      return { descontado: false, motivo: 'fora_do_ciclo' };
    }

    const { rows: [cobertura] } = await cx.query(
      'SELECT limite_por_ciclo FROM plano_servico WHERE id_plano = $1 AND id_servico = $2',
      [assinatura.id_plano, idServico],
    );
    if (!cobertura) {
      return { descontado: false, motivo: 'servico_fora_do_plano' };
    }

    // Trava no par antes de contar: sem ela, dois pedidos simultâneos do
    // último corte do ciclo contariam o mesmo valor e os dois entrariam.
    await cx.query(
      'SELECT pg_advisory_xact_lock(hashtext($1), hashtext($2))',
      [assinatura.id, idServico],
    );

    if (cobertura.limite_por_ciclo !== null) {
      const { rows: [{ usados }] } = await cx.query(
        `SELECT count(*)::int AS usados
           FROM uso_assinatura
          WHERE id_assinatura = $1 AND id_servico = $2`,
        [assinatura.id, idServico],
      );
      if (usados >= cobertura.limite_por_ciclo) {
        return {
          descontado: false,
          motivo: 'limite_do_plano_atingido',
          limite: cobertura.limite_por_ciclo,
          usados,
        };
      }
    }

    try {
      const { rows: [uso] } = await cx.query(
        `INSERT INTO uso_assinatura (id_assinatura, id_servico, id_agendamento)
         VALUES ($1, $2, $3)
         RETURNING *`,
        [assinatura.id, idServico, idAgendamento],
      );
      return { descontado: true, uso, idAssinatura: assinatura.id };
    } catch (e) {
      if (e.code === '23505') {
        // Reentrega do mesmo evento. Não é erro: o desconto já existe.
        return { descontado: false, motivo: 'ja_descontado', idAssinatura: assinatura.id };
      }
      throw e;
    }
  });
}

/**
 * Devolve o corte ao plano quando o agendamento é cancelado.
 *
 * Apagar a linha, e não marcar como estornada, porque o
 * `UNIQUE (id_agendamento)` precisa ficar livre: o cliente pode remarcar
 * o mesmo atendimento, e o desconto tem de poder acontecer de novo.
 */
export async function devolverUso(idAgendamento) {
  const { rowCount } = await pool.query(
    'DELETE FROM uso_assinatura WHERE id_agendamento = $1',
    [idAgendamento],
  );
  return { devolvido: rowCount > 0 };
}

/** Quanto já foi usado no ciclo, por serviço. */
export async function usoDoCiclo(idAssinatura) {
  const { rows } = await pool.query(
    `SELECT u.id_servico, count(*)::int AS usados, ps.limite_por_ciclo
       FROM uso_assinatura u
       JOIN assinatura a ON a.id = u.id_assinatura
       LEFT JOIN plano_servico ps
              ON ps.id_plano = a.id_plano AND ps.id_servico = u.id_servico
      WHERE u.id_assinatura = $1
      GROUP BY u.id_servico, ps.limite_por_ciclo
      ORDER BY u.id_servico`,
    [idAssinatura],
  );
  return rows;
}

/**
 * Função `tratar` do consumidor de `agendamento_criado`.
 *
 * O payload vem do AGD. Agendamento sem cliente (encaixe de balcão) não
 * desconta de plano nenhum: não há de quem descontar.
 */
export function tratarAgendamentoCriado() {
  return async ({ corpo }) => {
    if (!corpo?.id_cliente) return { descontado: false, motivo: 'encaixe_sem_cliente' };

    return descontarUso({
      idAgendamento: corpo.id_agendamento,
      idCliente: corpo.id_cliente,
      idBarbearia: corpo.id_barbearia,
      idServico: corpo.id_servico,
      quando: corpo.dia,
    });
  };
}

/** Função `tratar` do consumidor de `agendamento_cancelado`. */
export function tratarAgendamentoCancelado() {
  return async ({ corpo }) => devolverUso(corpo.id_agendamento);
}
