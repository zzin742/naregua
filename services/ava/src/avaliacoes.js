/**
 * Avaliação — núcleo do AVA.
 *
 * Duas regras de negócio que o banco impõe:
 *
 *   1. Uma avaliação por atendimento — UNIQUE (id_agendamento).
 *      Sem isso o cliente avalia de novo e empurra a média da barbearia.
 *
 *   2. Só quem foi atendido avalia — a avaliação nasce de um
 *      `atendimento_espelho`, que só existe quando o AGD publicou
 *      `atendimento_concluido`. Avaliação sem espelho é recusada aqui,
 *      sem consultar o AGD por rede a cada tentativa.
 *
 * A nota de 1 a 5 é imposta por CHECK na migration.
 */

import { pool, emTransacao } from './db.js';

export class AvaliacaoRecusada extends Error {
  constructor(codigo, mensagem) {
    super(mensagem);
    this.codigo = codigo;
  }
}

/**
 * Registra uma avaliação.
 *
 * `idAvaliador` vem do token (sessão do cliente) — nunca do corpo da
 * requisição, para não deixar avaliar em nome de outro.
 */
export async function avaliar({ idAgendamento, idAvaliador, nota, texto }) {
  return emTransacao(async (cx) => {
    // ── 1. o atendimento existe e pertence a quem avalia? ─────────────
    const { rows: [espelho] } = await cx.query(
      `SELECT id_cliente FROM atendimento_espelho WHERE id_agendamento = $1`,
      [idAgendamento],
    );

    if (!espelho) {
      throw new AvaliacaoRecusada(
        'atendimento_nao_encontrado',
        'Atendimento não encontrado ou ainda não concluído',
      );
    }

    // O id_cliente do espelho é UUID; comparamos como string.
    if (espelho.id_cliente !== idAvaliador) {
      throw new AvaliacaoRecusada(
        'nao_e_seu',
        'Você só pode avaliar seus próprios atendimentos',
      );
    }

    // ── 2. insere (a constraint impede duplicata) ─────────────────────
    let avaliacao;
    try {
      const { rows: [row] } = await cx.query(
        `INSERT INTO avaliacao
           (id_agendamento, id_cliente, id_barbearia, id_barbeiro, nota, texto)
         SELECT
           ae.id_agendamento,
           ae.id_cliente,
           ae.id_barbearia,
           ae.id_barbeiro,
           $2, $3
         FROM atendimento_espelho ae
         WHERE ae.id_agendamento = $1
         RETURNING *`,
        [idAgendamento, nota, texto ?? null],
      );
      avaliacao = row;
    } catch (e) {
      // 23505 = unique_violation: já avaliou este atendimento.
      if (e.code === '23505') {
        throw new AvaliacaoRecusada(
          'ja_avaliado',
          'Você já avaliou este atendimento',
        );
      }
      throw e;
    }

    return avaliacao;
  });
}

/**
 * Avaliações públicas de uma barbearia, da mais recente para trás.
 * Paginado por cursor (createdBefore) para escalar sem OFFSET.
 */
export async function listarPorBarbearia(idBarbearia, { limite = 20 } = {}) {
  const { rows } = await pool.query(
    `SELECT id, id_agendamento, id_barbeiro, nota, texto, criada_em
     FROM avaliacao
     WHERE id_barbearia = $1
     ORDER BY criada_em DESC
     LIMIT $2`,
    [idBarbearia, limite],
  );

  const { rows: [{ media, total }] } = await pool.query(
    `SELECT
       round(avg(nota), 2) AS media,
       count(*)::int        AS total
     FROM avaliacao
     WHERE id_barbearia = $1`,
    [idBarbearia],
  );

  return { media: media ? Number(media) : null, total, avaliacoes: rows };
}

/**
 * Consome `atendimento_concluido` e grava no espelho.
 *
 * Idempotente: `INSERT ... ON CONFLICT DO NOTHING` — o mesmo evento
 * chegando duas vezes não duplica o espelho.
 */
export async function tratarAtendimentoConcluido({ corpo }) {
  const { id_agendamento, id_cliente, id_barbearia, id_barbeiro } = corpo;

  await pool.query(
    `INSERT INTO atendimento_espelho
       (id_agendamento, id_cliente, id_barbearia, id_barbeiro, concluido_em)
     VALUES ($1, $2, $3, $4, now())
     ON CONFLICT (id_agendamento) DO NOTHING`,
    [id_agendamento, id_cliente, id_barbearia, id_barbeiro ?? null],
  );
}
