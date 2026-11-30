/**
 * NOT — testes de notificação.
 *
 * O caso que mais importa: entregar o mesmo evento duas vezes e provar
 * que o e-mail é enviado uma vez só. É o critério da idempotência.
 */

import { test, before, beforeEach, after, describe } from 'node:test';
import assert from 'node:assert/strict';

import { pool } from '../src/db.js';
import {
  notificar,
  tratarAgendamentoCriado,
  tratarAgendamentoCancelado,
  tratarAtendimentoConcluido,
} from '../src/notificacoes.js';

const ID_EVENTO = 'aaaaaaaa-0000-0000-0000-000000000001';
const ID_AGENDAMENTO = 'bbbbbbbb-0000-0000-0000-000000000001';
const ID_CLIENTE = 'cccccccc-0000-0000-0000-000000000001';
const ID_BARBEARIA = 'dddddddd-0000-0000-0000-000000000001';

before(async () => { await pool.query('SELECT 1'); });

beforeEach(async () => {
  await pool.query('TRUNCATE notificacao');
});

after(async () => { await pool.end(); });

describe('idempotência — o caso mais importante', () => {
  test('(a) mesmo evento entregue duas vezes: só uma notificação gravada', async () => {
    const payload = {
      idEvento: ID_EVENTO,
      tipo: 'agendamento_criado_cliente',
      destinatario: ID_CLIENTE,
      referencia: `agendamento:${ID_AGENDAMENTO}`,
      assunto: 'Confirmado',
      corpo: 'Seu horário está confirmado.',
    };

    const primeira = await notificar(payload);
    const segunda = await notificar(payload);

    assert.equal(primeira.jaEnviada, false, 'primeira deveria ser enviada');
    assert.equal(segunda.jaEnviada, true, 'segunda deveria ser ignorada');

    const { rows } = await pool.query(
      'SELECT count(*)::int AS n FROM notificacao WHERE id_evento = $1',
      [ID_EVENTO],
    );
    assert.equal(rows[0].n, 1, 'deve haver exatamente uma notificação gravada');
  });

  test('(b) mesmo evento em paralelo: ainda uma notificação só', async () => {
    // Simula a entrega simultânea do mesmo evento por dois workers.
    const payload = {
      idEvento: `${ID_EVENTO}_par`,
      tipo: 'agendamento_criado_cliente',
      destinatario: ID_CLIENTE,
      referencia: `agendamento:${ID_AGENDAMENTO}`,
      assunto: 'Confirmado',
      corpo: 'Seu horário está confirmado.',
    };

    const resultados = await Promise.allSettled([
      notificar(payload),
      notificar(payload),
    ]);

    // Pelo menos um deve ter sido enviado (não jaEnviada) e nenhum deve
    // ter lançado erro real.
    const erros = resultados.filter((r) => r.status === 'rejected');
    assert.equal(erros.length, 0, `erros inesperados: ${erros.map((e) => e.reason?.message)}`);

    const { rows } = await pool.query(
      'SELECT count(*)::int AS n FROM notificacao WHERE id_evento = $1',
      [`${ID_EVENTO}_par`],
    );
    assert.equal(rows[0].n, 1, 'deve haver exatamente uma notificação');
  });
});

describe('agendamento_criado', () => {
  test('notifica cliente e barbearia com id_evento distintos', async () => {
    await tratarAgendamentoCriado({
      idEvento: ID_EVENTO,
      corpo: {
        id_agendamento: ID_AGENDAMENTO,
        id_cliente: ID_CLIENTE,
        id_barbearia: ID_BARBEARIA,
        dia: '2027-03-09',
        comeca_em: '10:00',
      },
    });

    const { rows } = await pool.query(
      `SELECT tipo FROM notificacao
       WHERE id_evento IN ($1, $2)
       ORDER BY tipo`,
      [`${ID_EVENTO}_cli`, `${ID_EVENTO}_bar`],
    );

    assert.equal(rows.length, 2);
    assert.ok(rows.some((r) => r.tipo === 'agendamento_criado_cliente'));
    assert.ok(rows.some((r) => r.tipo === 'agendamento_criado_barbearia'));
  });

  test('repetir o evento não duplica as notificações', async () => {
    const args = {
      idEvento: `${ID_EVENTO}_dup`,
      corpo: {
        id_agendamento: ID_AGENDAMENTO,
        id_cliente: ID_CLIENTE,
        id_barbearia: ID_BARBEARIA,
        dia: '2027-03-09',
        comeca_em: '10:00',
      },
    };

    await tratarAgendamentoCriado(args);
    await tratarAgendamentoCriado(args);

    const { rows } = await pool.query(
      'SELECT count(*)::int AS n FROM notificacao',
    );
    assert.equal(rows[0].n, 2, 'deve haver exatamente 2 (uma por destinatário)');
  });
});

describe('agendamento_cancelado', () => {
  test('quando o cliente cancela, avisa a barbearia', async () => {
    await tratarAgendamentoCancelado({
      idEvento: `${ID_EVENTO}_canc`,
      corpo: {
        id_agendamento: ID_AGENDAMENTO,
        id_cliente: ID_CLIENTE,
        id_barbearia: ID_BARBEARIA,
        por: 'cliente',
      },
    });

    const { rows } = await pool.query(
      `SELECT tipo FROM notificacao WHERE id_evento = $1`,
      [`${ID_EVENTO}_canc_bar`],
    );
    assert.equal(rows.length, 1);
    assert.equal(rows[0].tipo, 'agendamento_cancelado_barbearia');
  });

  test('quando a barbearia cancela, avisa o cliente', async () => {
    await tratarAgendamentoCancelado({
      idEvento: `${ID_EVENTO}_canc2`,
      corpo: {
        id_agendamento: ID_AGENDAMENTO,
        id_cliente: ID_CLIENTE,
        id_barbearia: ID_BARBEARIA,
        por: 'barbearia',
      },
    });

    const { rows } = await pool.query(
      `SELECT tipo FROM notificacao WHERE id_evento = $1`,
      [`${ID_EVENTO}_canc2_cli`],
    );
    assert.equal(rows.length, 1);
    assert.equal(rows[0].tipo, 'agendamento_cancelado_cliente');
  });
});

describe('atendimento_concluido', () => {
  test('convida o cliente a avaliar', async () => {
    await tratarAtendimentoConcluido({
      idEvento: `${ID_EVENTO}_conc`,
      corpo: {
        id_agendamento: ID_AGENDAMENTO,
        id_cliente: ID_CLIENTE,
      },
    });

    const { rows } = await pool.query(
      `SELECT tipo FROM notificacao WHERE id_evento = $1`,
      [`${ID_EVENTO}_conc_ava`],
    );
    assert.equal(rows.length, 1);
    assert.equal(rows[0].tipo, 'convite_avaliacao');
  });
});
