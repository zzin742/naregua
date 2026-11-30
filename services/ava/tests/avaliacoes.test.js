/**
 * AVA — testes de avaliação.
 *
 * O caso mais importante: entregar atendimento_concluido duas vezes e
 * provar que o espelho não duplica, e que a avaliação ainda só acontece
 * uma vez.
 */

import { test, before, beforeEach, after, describe } from 'node:test';
import assert from 'node:assert/strict';

import { pool } from '../src/db.js';
import {
  avaliar, listarPorBarbearia, tratarAtendimentoConcluido,
  AvaliacaoRecusada,
} from '../src/avaliacoes.js';

const ID_AGENDAMENTO = 'aaaaaaaa-0000-0000-0000-000000000001';
const ID_CLIENTE = 'bbbbbbbb-0000-0000-0000-000000000001';
const ID_BARBEARIA = 'cccccccc-0000-0000-0000-000000000001';
const ID_BARBEIRO = 'dddddddd-0000-0000-0000-000000000001';
const OUTRO_CLIENTE = 'eeeeeeee-0000-0000-0000-000000000001';

before(async () => { await pool.query('SELECT 1'); });

beforeEach(async () => {
  await pool.query('TRUNCATE avaliacao, atendimento_espelho CASCADE');
});

after(async () => { await pool.end(); });

/** Insere um espelho diretamente para preparar o cenário dos testes. */
async function prepararEspelho(idAgendamento = ID_AGENDAMENTO) {
  await pool.query(
    `INSERT INTO atendimento_espelho
       (id_agendamento, id_cliente, id_barbearia, id_barbeiro, concluido_em)
     VALUES ($1, $2, $3, $4, now())`,
    [idAgendamento, ID_CLIENTE, ID_BARBEARIA, ID_BARBEIRO],
  );
}

describe('espelho — idempotência do consumidor', () => {
  test('mesmo evento atendimento_concluido duas vezes: espelho tem uma entrada', async () => {
    const corpo = {
      id_agendamento: ID_AGENDAMENTO,
      id_cliente: ID_CLIENTE,
      id_barbearia: ID_BARBEARIA,
      id_barbeiro: ID_BARBEIRO,
    };

    await tratarAtendimentoConcluido({ corpo });
    await tratarAtendimentoConcluido({ corpo });

    const { rows } = await pool.query(
      'SELECT count(*)::int AS n FROM atendimento_espelho WHERE id_agendamento = $1',
      [ID_AGENDAMENTO],
    );
    assert.equal(rows[0].n, 1, 'espelho deve ter exatamente uma entrada');
  });
});

describe('avaliar', () => {
  test('avaliação válida é registrada', async () => {
    await prepararEspelho();

    const ava = await avaliar({
      idAgendamento: ID_AGENDAMENTO,
      idAvaliador: ID_CLIENTE,
      nota: 5,
      texto: 'Ótimo atendimento!',
    });

    assert.equal(ava.id_agendamento, ID_AGENDAMENTO);
    assert.equal(ava.nota, 5);
    assert.equal(ava.texto, 'Ótimo atendimento!');
  });

  test('segunda avaliação do mesmo atendimento é recusada', async () => {
    await prepararEspelho();

    await avaliar({ idAgendamento: ID_AGENDAMENTO, idAvaliador: ID_CLIENTE, nota: 4 });

    await assert.rejects(
      () => avaliar({ idAgendamento: ID_AGENDAMENTO, idAvaliador: ID_CLIENTE, nota: 3 }),
      (e) => {
        assert.ok(e instanceof AvaliacaoRecusada);
        assert.equal(e.codigo, 'ja_avaliado');
        return true;
      },
    );
  });

  test('atendimento sem espelho é recusado', async () => {
    await assert.rejects(
      () => avaliar({
        idAgendamento: 'ffffffff-0000-0000-0000-000000000099',
        idAvaliador: ID_CLIENTE,
        nota: 5,
      }),
      (e) => {
        assert.ok(e instanceof AvaliacaoRecusada);
        assert.equal(e.codigo, 'atendimento_nao_encontrado');
        return true;
      },
    );
  });

  test('outro cliente não pode avaliar o atendimento', async () => {
    await prepararEspelho();

    await assert.rejects(
      () => avaliar({
        idAgendamento: ID_AGENDAMENTO,
        idAvaliador: OUTRO_CLIENTE,
        nota: 5,
      }),
      (e) => {
        assert.ok(e instanceof AvaliacaoRecusada);
        assert.equal(e.codigo, 'nao_e_seu');
        return true;
      },
    );
  });

  test('nota fora de 1–5 é barrada pelo CHECK do banco', async () => {
    await prepararEspelho();

    await assert.rejects(
      () => avaliar({ idAgendamento: ID_AGENDAMENTO, idAvaliador: ID_CLIENTE, nota: 6 }),
    );
  });
});

describe('listarPorBarbearia', () => {
  test('retorna avaliações e média', async () => {
    for (let i = 1; i <= 3; i++) {
      const idAg = `aaaaaaaa-0000-0000-0000-${String(i).padStart(12, '0')}`;
      await pool.query(
        `INSERT INTO atendimento_espelho
           (id_agendamento, id_cliente, id_barbearia, concluido_em)
         VALUES ($1, $2, $3, now())`,
        [idAg, ID_CLIENTE, ID_BARBEARIA],
      );
      await avaliar({ idAgendamento: idAg, idAvaliador: ID_CLIENTE, nota: i + 2 });
    }

    const resultado = await listarPorBarbearia(ID_BARBEARIA);

    assert.equal(resultado.total, 3);
    assert.ok(resultado.media >= 1 && resultado.media <= 5);
    assert.equal(resultado.avaliacoes.length, 3);
  });

  test('barbearia sem avaliações retorna lista vazia e média nula', async () => {
    const resultado = await listarPorBarbearia('ffffffff-ffff-ffff-ffff-ffffffffffff');
    assert.equal(resultado.total, 0);
    assert.equal(resultado.media, null);
    assert.deepEqual(resultado.avaliacoes, []);
  });
});
