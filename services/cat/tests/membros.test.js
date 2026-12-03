/**
 * Cópia local dos membros, alimentada por `membro_aceito`.
 *
 * O CAT não lê o banco do BAR (ADR-003), então quem pode editar o
 * catálogo é decidido por esta cópia. A entrega do evento é ao menos uma
 * vez: o tratamento tem de aguentar o mesmo evento duas vezes e um evento
 * velho chegando depois de um novo.
 */

import { test, before, beforeEach, after, describe } from 'node:test';
import assert from 'node:assert/strict';

import { pool } from '../src/db.js';
import { tratarMembroAceito, exigirGestor } from '../src/membros.js';
import { RecusaDeCatalogo } from '../src/erros.js';

const BARBEARIA = '11111111-1111-1111-1111-111111111111';
const DONO = 'aaaaaaaa-1111-1111-1111-111111111111';
const FUNCIONARIO = 'aaaaaaaa-3333-3333-3333-333333333333';

before(async () => { await pool.query('SELECT 1'); });
beforeEach(async () => { await pool.query('TRUNCATE membro_espelho'); });
after(async () => { await pool.end(); });

const evento = (extra = {}) => ({
  idEvento: 'eeeeeeee-0000-0000-0000-000000000001',
  corpo: {
    id_membro: 'ffffffff-0000-0000-0000-000000000001',
    id_barbearia: BARBEARIA, id_conta: DONO, papel: 'dono',
    aceito_em: '2026-12-01T12:00:00.000Z',
    ...extra,
  },
});

describe('membro_aceito', () => {
  test('grava a cópia', async () => {
    await tratarMembroAceito(evento());
    const { rows } = await pool.query('SELECT * FROM membro_espelho');
    assert.equal(rows.length, 1);
    assert.equal(rows[0].papel, 'dono');
  });

  test('o mesmo evento duas vezes deixa uma linha só', async () => {
    await tratarMembroAceito(evento());
    await tratarMembroAceito(evento());
    const { rows } = await pool.query('SELECT count(*)::int AS n FROM membro_espelho');
    assert.equal(rows[0].n, 1);
  });

  test('evento mais velho chegando depois não desfaz o mais novo', async () => {
    await tratarMembroAceito(evento({ papel: 'socio', aceito_em: '2026-12-02T12:00:00.000Z' }));
    await tratarMembroAceito(evento({ papel: 'funcionario', aceito_em: '2026-12-01T12:00:00.000Z' }));
    const { rows } = await pool.query('SELECT papel FROM membro_espelho');
    assert.equal(rows[0].papel, 'socio');
  });

  test('payload sem os campos do contrato é recusado, para ir à DLQ e ser visto', async () => {
    await assert.rejects(tratarMembroAceito({ idEvento: 'x', corpo: { id_conta: DONO } }));
    const { rows } = await pool.query('SELECT count(*)::int AS n FROM membro_espelho');
    assert.equal(rows[0].n, 0);
  });
});

describe('quem administra o catálogo', () => {
  test('dono aceito passa', async () => {
    await tratarMembroAceito(evento());
    assert.equal(await exigirGestor(pool, BARBEARIA, DONO), 'dono');
  });

  test('funcionário não administra', async () => {
    await tratarMembroAceito(evento({ id_conta: FUNCIONARIO, papel: 'funcionario' }));
    await assert.rejects(exigirGestor(pool, BARBEARIA, FUNCIONARIO), (e) => {
      assert.ok(e instanceof RecusaDeCatalogo);
      assert.equal(e.codigo, 'sem_permissao');
      return true;
    });
  });

  test('quem a cópia não conhece não administra', async () => {
    await assert.rejects(exigirGestor(pool, BARBEARIA, DONO), { codigo: 'sem_permissao' });
  });
});
