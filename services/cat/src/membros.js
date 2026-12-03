/**
 * Quem pode administrar o catálogo de cada barbearia.
 *
 * A resposta mora no BAR, e o CAT não lê o banco do BAR (ADR-003). Então
 * o CAT consome `membro_aceito` e mantém `membro_espelho` — o mesmo
 * arranjo que o AGD usa com o expediente (ADR-005). Sem esta cópia, ou o
 * catálogo ficaria aberto a qualquer sessão válida, ou cada edição
 * dependeria de uma chamada HTTP ao BAR no meio da transação.
 */

import { pool } from './db.js';
import { RecusaDeCatalogo } from './erros.js';

/** Papéis que decidem pela casa. Funcionário atende, mas não administra. */
const GESTORES = ['dono', 'socio'];

/**
 * Aplica um `membro_aceito`.
 *
 * A entrega é ao menos uma vez, e pode vir fora de ordem. O UPSERT cobre
 * a repetição; a condição em `aceito_em` impede que um evento mais velho,
 * chegando depois, desfaça o mais novo.
 *
 * Payload fora do contrato LANÇA, em vez de ser ignorado: o consumidor
 * não apaga a mensagem, ela vai para a DLQ depois de três tentativas, e é
 * lá que alguém vê que o BAR mudou o formato.
 */
export async function tratarMembroAceito({ idEvento, corpo }) {
  const { id_barbearia: idBarbearia, id_conta: idConta, papel, aceito_em: aceitoEm } = corpo ?? {};
  if (!idBarbearia || !idConta || !papel || !aceitoEm) {
    throw new Error(`membro_aceito fora do contrato: ${JSON.stringify(corpo)}`);
  }

  await pool.query(
    `INSERT INTO membro_espelho (id_barbearia, id_conta, papel, aceito_em, id_evento)
     VALUES ($1, $2, $3, $4, $5)
     ON CONFLICT (id_barbearia, id_conta) DO UPDATE
        SET papel = EXCLUDED.papel,
            aceito_em = EXCLUDED.aceito_em,
            id_evento = EXCLUDED.id_evento,
            atualizado_em = now()
      WHERE membro_espelho.aceito_em <= EXCLUDED.aceito_em`,
    [idBarbearia, idConta, papel, aceitoEm, idEvento ?? null],
  );
}

/** Lança `sem_permissao` se a conta não for dono ou sócio da barbearia. */
export async function exigirGestor(cx, idBarbearia, idConta) {
  const { rows: [m] } = await cx.query(
    `SELECT papel FROM membro_espelho
      WHERE id_barbearia = $1 AND id_conta = $2 AND papel = ANY($3)`,
    [idBarbearia, idConta, GESTORES],
  );
  if (!m) {
    throw new RecusaDeCatalogo('sem_permissao', 'Só o dono ou um sócio altera o catálogo desta barbearia');
  }
  return m.papel;
}

/** Igual a `exigirGestor`, mas devolve falso em vez de lançar. */
export async function eGestor(cx, idBarbearia, idConta) {
  try {
    await exigirGestor(cx, idBarbearia, idConta);
    return true;
  } catch (e) {
    if (e instanceof RecusaDeCatalogo) return false;
    throw e;
  }
}
