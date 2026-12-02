/**
 * PAG — testes de pagamento.
 *
 * O caso mais importante: webhook entregue duas vezes deve registrar o
 * pagamento uma vez só e responder sucesso nas duas.
 */

import { test, before, beforeEach, after, describe } from 'node:test';
import assert from 'node:assert/strict';

import { pool } from '../src/db.js';
import {
  registrarManual, processarWebhook, listarPorBarbearia,
  PagamentoRecusado,
} from '../src/pagamentos.js';

const ID_BARBEARIA = 'aaaaaaaa-0000-0000-0000-000000000001';
const OUTRA_BARBEARIA = 'aaaaaaaa-0000-0000-0000-000000000002';
const ID_EVENTO_EXTERNO = 'evt_stripe_001';

before(async () => { await pool.query('SELECT 1'); });

beforeEach(async () => {
  await pool.query('TRUNCATE pagamento_plataforma');
});

after(async () => { await pool.end(); });

describe('registrarManual', () => {
  test('registra um pagamento válido', async () => {
    const pag = await registrarManual({
      idBarbearia: ID_BARBEARIA,
      pagoEm: '2027-03-01',
      valorCentavos: 9900,
      observacao: 'Mensalidade março',
    });

    assert.equal(pag.id_barbearia, ID_BARBEARIA);
    assert.equal(pag.valor_centavos, 9900);
    assert.ok(pag.id, 'deve ter id gerado pelo banco');
  });

  test('valor zero é recusado', async () => {
    await assert.rejects(
      () => registrarManual({
        idBarbearia: ID_BARBEARIA,
        pagoEm: '2027-03-01',
        valorCentavos: 0,
      }),
      (e) => {
        assert.ok(e instanceof PagamentoRecusado);
        assert.equal(e.codigo, 'valor_invalido');
        return true;
      },
    );
  });
});

describe('processarWebhook — idempotência', () => {
  test('webhook novo é registrado', async () => {
    const resultado = await processarWebhook({
      idBarbearia: ID_BARBEARIA,
      pagoEm: '2027-03-01',
      valorCentavos: 19900,
      idEventoExterno: ID_EVENTO_EXTERNO,
      provedor: 'stripe',
    });

    assert.equal(resultado.jaProcessado, false);
    assert.equal(resultado.pagamento.id_evento_externo, ID_EVENTO_EXTERNO);
  });

  test('webhook repetido retorna jaProcessado sem duplicar o registro', async () => {
    const payload = {
      idBarbearia: ID_BARBEARIA,
      pagoEm: '2027-03-01',
      valorCentavos: 19900,
      idEventoExterno: `${ID_EVENTO_EXTERNO}_rep`,
      provedor: 'stripe',
    };

    const primeira = await processarWebhook(payload);
    const segunda = await processarWebhook(payload);

    assert.equal(primeira.jaProcessado, false);
    assert.equal(segunda.jaProcessado, true);

    // O banco deve ter exatamente um registro.
    const { rows } = await pool.query(
      `SELECT count(*)::int AS n FROM pagamento_plataforma
       WHERE id_evento_externo = $1`,
      [`${ID_EVENTO_EXTERNO}_rep`],
    );
    assert.equal(rows[0].n, 1, 'deve haver exatamente um pagamento');
  });

  test('webhook repetido em paralelo: ainda um registro só', async () => {
    // Dois workers do provedor entregam o mesmo evento ao mesmo tempo.
    const payload = {
      idBarbearia: ID_BARBEARIA,
      pagoEm: '2027-03-01',
      valorCentavos: 19900,
      idEventoExterno: `${ID_EVENTO_EXTERNO}_par`,
      provedor: 'stripe',
    };

    const resultados = await Promise.allSettled([
      processarWebhook(payload),
      processarWebhook(payload),
    ]);

    // Nenhum deve ter lançado erro real.
    const erros = resultados.filter((r) => r.status === 'rejected');
    assert.equal(erros.length, 0, `erros inesperados: ${erros.map((e) => e.reason?.message)}`);

    const { rows } = await pool.query(
      `SELECT count(*)::int AS n FROM pagamento_plataforma
       WHERE id_evento_externo = $1`,
      [`${ID_EVENTO_EXTERNO}_par`],
    );
    assert.equal(rows[0].n, 1, 'deve haver exatamente um pagamento');
  });
});

describe('listarPorBarbearia', () => {
  test('retorna os pagamentos em ordem decrescente de data', async () => {
    await registrarManual({ idBarbearia: ID_BARBEARIA, pagoEm: '2027-01-01', valorCentavos: 5000 });
    await registrarManual({ idBarbearia: ID_BARBEARIA, pagoEm: '2027-03-01', valorCentavos: 9900 });
    await registrarManual({ idBarbearia: OUTRA_BARBEARIA, pagoEm: '2027-02-01', valorCentavos: 4000 });

    const resultado = await listarPorBarbearia(ID_BARBEARIA);

    assert.equal(resultado.length, 2, 'deve trazer só os da barbearia');
    assert.ok(resultado[0].pago_em >= resultado[1].pago_em, 'deve estar em ordem decrescente');
  });

  test('barbearia sem pagamentos retorna lista vazia', async () => {
    const resultado = await listarPorBarbearia('ffffffff-ffff-ffff-ffff-ffffffffffff');
    assert.deepEqual(resultado, []);
  });
});
