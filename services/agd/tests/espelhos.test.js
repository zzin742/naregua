/**
 * O espelho do expediente.
 *
 * Este arquivo cobre o que o resto da suíte do AGD assumia pronto: até
 * agora os testes de agendamento escreviam direto no
 * `expediente_espelho`, então o caminho real — o evento do CAT chegando
 * e virando linha no espelho — nunca tinha sido exercitado. Era uma
 * verificação que passava sem provar o que importa.
 *
 * O caso que mais importa aqui é o retrato fora de ordem: o SQS não
 * garante ordem, e aplicar o retrato velho por último deixa o espelho
 * descrevendo um expediente que o CAT já abandonou.
 */

import { test, before, beforeEach, describe } from 'node:test';
import assert from 'node:assert/strict';

import { pool } from '../src/db.js';
import {
  espelharExpediente, tratarExpedienteMudou, RetratoInvalido,
} from '../src/espelhos.js';
import { agendar, AgendamentoRecusado } from '../src/agendamentos.js';

const BARBEIRO = 'bbbbbbbb-9999-9999-9999-999999999999';
const BARBEARIA = '11111111-9999-9999-9999-999999999999';
const SERVICO = 'cccccccc-9999-9999-9999-999999999999';
const CLIENTE = 'dddddddd-9999-9999-9999-999999999999';

/** Uma terça-feira bem no futuro, para o teste não vencer com o tempo. */
const DIA = '2027-03-09';
const TERCA = 2;

const retrato = (extra = {}) => ({
  idBarbeiro: BARBEIRO,
  expediente: [{ diaDaSemana: TERCA, comecaEm: '09:00', terminaEm: '18:00' }],
  bloqueios: [],
  ...extra,
});

const faixas = async () => (await pool.query(
  `SELECT dia_da_semana, to_char(comeca_em,'HH24:MI') AS comeca,
          to_char(termina_em,'HH24:MI') AS termina, atualizado_em
     FROM expediente_espelho WHERE id_barbeiro = $1
    ORDER BY dia_da_semana, comeca_em`,
  [BARBEIRO],
)).rows;

const bloqueiosNoEspelho = async () => (await pool.query(
  'SELECT id, motivo FROM bloqueio_espelho WHERE id_barbeiro = $1 ORDER BY comeca_em',
  [BARBEIRO],
)).rows;

before(async () => { await pool.query('SELECT 1'); });

beforeEach(async () => {
  await pool.query('TRUNCATE agendamento, expediente_espelho, bloqueio_espelho, outbox CASCADE');
});

describe('aplicar o retrato', () => {
  test('o retrato vira linha no espelho', async () => {
    const r = await espelharExpediente(retrato());

    assert.equal(r.aplicado, true);
    assert.equal(r.faixas, 1);

    const linhas = await faixas();
    assert.equal(linhas.length, 1);
    assert.equal(linhas[0].comeca, '09:00');
    assert.equal(linhas[0].termina, '18:00');
  });

  test('é um retrato, não um delta: o que saiu do CAT desaparece do espelho', async () => {
    await espelharExpediente(retrato({
      expediente: [
        { diaDaSemana: TERCA, comecaEm: '09:00', terminaEm: '12:00' },
        { diaDaSemana: TERCA, comecaEm: '13:00', terminaEm: '18:00' },
      ],
    }));
    assert.equal((await faixas()).length, 2);

    // a barbearia juntou as duas faixas numa só
    await espelharExpediente(retrato({
      expediente: [{ diaDaSemana: TERCA, comecaEm: '09:00', terminaEm: '18:00' }],
    }));

    const linhas = await faixas();
    assert.equal(linhas.length, 1, 'a faixa antiga tinha de ter saído');
    assert.equal(linhas[0].termina, '18:00');
  });

  test('a mesma entrega duas vezes deixa o mesmo estado', async () => {
    const corpo = retrato({
      bloqueios: [{
        id: 'eeeeeeee-1111-1111-1111-111111111111',
        comecaEm: '2027-03-09T16:00:00-03:00',
        terminaEm: '2027-03-09T17:00:00-03:00',
        motivo: 'dentista',
      }],
    });

    await espelharExpediente(corpo, { pendenteDesde: '2027-01-01T10:00:00Z' });
    await espelharExpediente(corpo, { pendenteDesde: '2027-01-01T10:00:00Z' });

    assert.equal((await faixas()).length, 1);
    assert.equal((await bloqueiosNoEspelho()).length, 1);
  });

  test('o espelho mexe só no barbeiro do retrato', async () => {
    const outro = 'bbbbbbbb-7777-7777-7777-777777777777';
    await pool.query(
      `INSERT INTO expediente_espelho (id_barbeiro, dia_da_semana, comeca_em, termina_em)
       VALUES ($1, $2, '08:00', '14:00')`,
      [outro, TERCA],
    );

    await espelharExpediente(retrato());

    const { rows } = await pool.query(
      'SELECT count(*)::int AS n FROM expediente_espelho WHERE id_barbeiro = $1',
      [outro],
    );
    assert.equal(rows[0].n, 1, 'o expediente do outro barbeiro foi apagado');
  });
});

describe('retrato fora de ordem', () => {
  test('o retrato mais velho é descartado, e o espelho fica com o mais novo', async () => {
    await espelharExpediente(
      retrato({ expediente: [{ diaDaSemana: TERCA, comecaEm: '09:00', terminaEm: '18:00' }] }),
      { pendenteDesde: '2027-01-02T10:00:00Z' },
    );

    // o retrato velho chega atrasado, dizendo que o barbeiro para às 12h
    const r = await espelharExpediente(
      retrato({ expediente: [{ diaDaSemana: TERCA, comecaEm: '09:00', terminaEm: '12:00' }] }),
      { pendenteDesde: '2027-01-01T10:00:00Z' },
    );

    assert.equal(r.aplicado, false);
    assert.equal(r.motivo, 'retrato_mais_velho_que_o_espelho');

    const linhas = await faixas();
    assert.equal(linhas[0].termina, '18:00', 'o retrato velho sobrescreveu o novo');
  });

  test('o retrato mais novo entra', async () => {
    await espelharExpediente(retrato(), { pendenteDesde: '2027-01-01T10:00:00Z' });

    const r = await espelharExpediente(
      retrato({ expediente: [{ diaDaSemana: TERCA, comecaEm: '10:00', terminaEm: '20:00' }] }),
      { pendenteDesde: '2027-01-02T10:00:00Z' },
    );

    assert.equal(r.aplicado, true);
    assert.equal((await faixas())[0].comeca, '10:00');
  });
});

describe('retrato fora do contrato', () => {
  test('sem idBarbeiro é recusado', async () => {
    await assert.rejects(
      () => espelharExpediente({ expediente: [] }),
      (e) => e instanceof RetratoInvalido,
    );
  });

  test('hora em formato errado é recusada', async () => {
    await assert.rejects(
      () => espelharExpediente(retrato({
        expediente: [{ diaDaSemana: TERCA, comecaEm: '9h', terminaEm: '18:00' }],
      })),
      (e) => e instanceof RetratoInvalido,
    );
  });

  test('faixa que termina antes de começar é recusada', async () => {
    await assert.rejects(
      () => espelharExpediente(retrato({
        expediente: [{ diaDaSemana: TERCA, comecaEm: '18:00', terminaEm: '09:00' }],
      })),
      (e) => e instanceof RetratoInvalido && /não é depois/.test(e.message),
    );
  });

  test('nada é gravado quando o retrato é recusado', async () => {
    await espelharExpediente(retrato());
    await assert.rejects(() => espelharExpediente(retrato({
      expediente: [{ diaDaSemana: 9, comecaEm: '09:00', terminaEm: '18:00' }],
    })));

    const linhas = await faixas();
    assert.equal(linhas.length, 1, 'o espelho bom foi apagado por um retrato ruim');
    assert.equal(linhas[0].termina, '18:00');
  });
});

describe('o consumidor da fila', () => {
  test('o retrato inválido NÃO volta para a fila: tratar devolve sem erro', async () => {
    const tratar = tratarExpedienteMudou();

    // se isto lançasse, o consumidor não apagaria a mensagem, e ela
    // daria três voltas antes da DLQ sem nunca melhorar
    const r = await tratar({
      idEvento: 'ffffffff-1111-1111-1111-111111111111',
      corpo: { expediente: 'não é lista' },
      atributos: {},
    });

    assert.equal(r.aplicado, false);
    assert.equal(r.motivo, 'retrato_invalido');
  });

  test('o consumidor lê pendente_desde dos atributos da mensagem', async () => {
    const tratar = tratarExpedienteMudou();

    await tratar({
      idEvento: 'ffffffff-2222-2222-2222-222222222222',
      corpo: retrato(),
      atributos: { pendente_desde: { StringValue: '2027-01-02T10:00:00Z' } },
    });

    const r = await tratar({
      idEvento: 'ffffffff-3333-3333-3333-333333333333',
      corpo: retrato({ expediente: [{ diaDaSemana: TERCA, comecaEm: '09:00', terminaEm: '10:00' }] }),
      atributos: { pendente_desde: { StringValue: '2027-01-01T10:00:00Z' } },
    });

    assert.equal(r.aplicado, false, 'o atributo não foi lido: o retrato velho entrou');
  });
});

describe('o efeito no agendamento — por que este espelho existe', () => {
  const pedido = {
    idBarbearia: BARBEARIA, idBarbeiro: BARBEIRO, idServico: SERVICO,
    idCliente: CLIENTE, dia: DIA, comecaEm: '10:00', duracaoMin: 30,
    valorCentavos: 5000, origem: 'site',
  };

  test('sem espelho, nenhum agendamento é aceito', async () => {
    await assert.rejects(
      () => agendar(pedido),
      (e) => e instanceof AgendamentoRecusado && e.codigo === 'fora_do_expediente',
    );
  });

  test('com o retrato aplicado, o mesmo pedido passa', async () => {
    await espelharExpediente(retrato());

    const marcado = await agendar(pedido);
    assert.equal(marcado.status, 'agendado');
  });

  test('bloqueio do retrato recusa o horário', async () => {
    await espelharExpediente(retrato({
      bloqueios: [{
        id: 'eeeeeeee-2222-2222-2222-222222222222',
        comecaEm: '2027-03-09T10:00:00-03:00',
        terminaEm: '2027-03-09T11:00:00-03:00',
        motivo: 'almoço',
      }],
    }));

    await assert.rejects(
      () => agendar(pedido),
      (e) => e instanceof AgendamentoRecusado,
    );
  });
});
