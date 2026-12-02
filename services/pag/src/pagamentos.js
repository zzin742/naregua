/**
 * Pagamento — núcleo do PAG.
 *
 * A plataforma cobra da barbearia, não do cliente final. O que o cliente
 * paga pelo corte acontece no balcão e está fora do sistema.
 *
 * ## Idempotência do webhook
 *
 * O provedor reenvia o webhook enquanto não receber 2xx. A coluna
 * `id_evento_externo` tem UNIQUE: a segunda tentativa de gravar o mesmo
 * id falha com `unique_violation` (23505). Tratamos isso como "já
 * processado" e respondemos 2xx — insistir em erro só gera mais chamadas.
 */

import { pool } from './db.js';

export class PagamentoRecusado extends Error {
  constructor(codigo, mensagem) {
    super(mensagem);
    this.codigo = codigo;
  }
}

/**
 * Registra um pagamento manual (operador da plataforma).
 *
 * Não tem `id_evento_externo` — é um lançamento interno, não webhook.
 */
export async function registrarManual({ idBarbearia, pagoEm, valorCentavos, observacao }) {
  if (valorCentavos <= 0) {
    throw new PagamentoRecusado('valor_invalido', 'O valor deve ser positivo');
  }

  const { rows: [pagamento] } = await pool.query(
    `INSERT INTO pagamento_plataforma
       (id_barbearia, pago_em, valor_centavos, observacao)
     VALUES ($1, $2, $3, $4)
     RETURNING *`,
    [idBarbearia, pagoEm, valorCentavos, observacao ?? null],
  );

  return pagamento;
}

/**
 * Processa webhook de provedor externo.
 *
 * Retorna `{ jaProcessado: true }` se o `idEventoExterno` já existe.
 * O chamador deve responder 2xx mesmo assim — o provedor para de
 * reenviar quando recebe 2xx; receber 4xx faz ele tentar para sempre.
 */
export async function processarWebhook({ idBarbearia, pagoEm, valorCentavos, idEventoExterno, provedor }) {
  if (valorCentavos <= 0) {
    throw new PagamentoRecusado('valor_invalido', 'O valor deve ser positivo');
  }

  try {
    const { rows: [pagamento] } = await pool.query(
      `INSERT INTO pagamento_plataforma
         (id_barbearia, pago_em, valor_centavos, observacao, id_evento_externo)
       VALUES ($1, $2, $3, $4, $5)
       RETURNING *`,
      [idBarbearia, pagoEm, valorCentavos, `webhook:${provedor}`, idEventoExterno],
    );
    return { jaProcessado: false, pagamento };
  } catch (e) {
    // 23505 = unique_violation: id_evento_externo já existe.
    // Responder sucesso: o provedor para de reenviar.
    if (e.code === '23505') {
      const { rows: [existente] } = await pool.query(
        `SELECT * FROM pagamento_plataforma WHERE id_evento_externo = $1`,
        [idEventoExterno],
      );
      return { jaProcessado: true, pagamento: existente };
    }
    throw e;
  }
}

/**
 * Histórico de pagamentos de uma barbearia, do mais recente para trás.
 */
export async function listarPorBarbearia(idBarbearia, { limite = 50 } = {}) {
  const { rows } = await pool.query(
    `SELECT * FROM pagamento_plataforma
     WHERE id_barbearia = $1
     ORDER BY pago_em DESC, registrado_em DESC
     LIMIT $2`,
    [idBarbearia, limite],
  );
  return rows;
}
