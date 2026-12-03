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

import { test, before, beforeEach, describe, after } from 'node:test';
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
  id_barbeiro: BARBEIRO,
  expediente: [{ dia_da_semana: TERCA, comeca_em: '09:00', termina_em: '18:00' }],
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

// Fecha o pool no fim. Sem isto o processo fica vivo com as conexões
// abertas, e `testes/um-por-arquivo.mjs` espera por ele antes do
// arquivo seguinte -- a suíte parece lenta e intermitente sem motivo.
after(async () => { await pool.end(); });

beforeEach(async () => {
  await pool.query('TRUNCATE agendamento, expediente_espelho, bloqueio_espelho, espelho_versao, outbox CASCADE');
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
        { dia_da_semana: TERCA, comeca_em: '09:00', termina_em: '12:00' },
        { dia_da_semana: TERCA, comeca_em: '13:00', termina_em: '18:00' },
      ],
    }));
    assert.equal((await faixas()).length, 2);

    // a barbearia juntou as duas faixas numa só
    await espelharExpediente(retrato({
      expediente: [{ dia_da_semana: TERCA, comeca_em: '09:00', termina_em: '18:00' }],
    }));

    const linhas = await faixas();
    assert.equal(linhas.length, 1, 'a faixa antiga tinha de ter saído');
    assert.equal(linhas[0].termina, '18:00');
  });

  test('a mesma entrega duas vezes deixa o mesmo estado', async () => {
    const corpo = retrato({
      bloqueios: [{
        id: 'eeeeeeee-1111-1111-1111-111111111111',
        comeca_em: '2027-03-09T16:00:00-03:00',
        termina_em: '2027-03-09T17:00:00-03:00',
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
      retrato({ expediente: [{ dia_da_semana: TERCA, comeca_em: '09:00', termina_em: '18:00' }] }),
      { pendenteDesde: '2027-01-02T10:00:00Z' },
    );

    // o retrato velho chega atrasado, dizendo que o barbeiro para às 12h
    const r = await espelharExpediente(
      retrato({ expediente: [{ dia_da_semana: TERCA, comeca_em: '09:00', termina_em: '12:00' }] }),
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
      retrato({ expediente: [{ dia_da_semana: TERCA, comeca_em: '10:00', termina_em: '20:00' }] }),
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
        expediente: [{ dia_da_semana: TERCA, comeca_em: '9h', termina_em: '18:00' }],
      })),
      (e) => e instanceof RetratoInvalido,
    );
  });

  test('faixa que termina antes de começar é recusada', async () => {
    await assert.rejects(
      () => espelharExpediente(retrato({
        expediente: [{ dia_da_semana: TERCA, comeca_em: '18:00', termina_em: '09:00' }],
      })),
      (e) => e instanceof RetratoInvalido && /não é depois/.test(e.message),
    );
  });

  test('nada é gravado quando o retrato é recusado', async () => {
    await espelharExpediente(retrato());
    await assert.rejects(() => espelharExpediente(retrato({
      expediente: [{ dia_da_semana: 9, comeca_em: '09:00', termina_em: '18:00' }],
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
      corpo: retrato({ expediente: [{ dia_da_semana: TERCA, comeca_em: '09:00', termina_em: '10:00' }] }),
      atributos: { pendente_desde: { StringValue: '2027-01-01T10:00:00Z' } },
    });

    assert.equal(r.aplicado, false, 'o atributo não foi lido: o retrato velho entrou');
  });
});

describe('o efeito no agendamento — por que este espelho existe', () => {
  // Em camelCase, e isto NÃO é descuido: o `agendar()` é a API interna do
  // serviço, e o snake_case vale só para o payload do evento, que é
  // contrato com outro serviço. Misturar os dois já custou três testes.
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
        comeca_em: '2027-03-09T10:00:00-03:00',
        termina_em: '2027-03-09T11:00:00-03:00',
        motivo: 'almoço',
      }],
    }));

    await assert.rejects(
      () => agendar(pedido),
      (e) => e instanceof AgendamentoRecusado,
    );
  });
});

describe('a emenda com o CAT', () => {
  /**
   * Este é o teste que faltava na primeira versão do consumidor.
   *
   * O retrato abaixo é copiado de `docs/contratos-eventos-bar-cat.md` e
   * do que `services/cat/src/expediente.js` monta de verdade: snake_case,
   * hora em `HH:MM:SS` como o driver devolve para coluna `TIME`, e
   * `gerado_em` no corpo. O consumidor nasceu esperando camelCase e
   * `HH:MM` — nomes inventados deste lado — e as duas metades passavam
   * nos seus próprios testes com a emenda rompida: todo retrato caía
   * como fora do contrato, em silêncio, e o espelho ficava vazio.
   *
   * Nenhum teste de uma ponta só pega isso. Só o payload do outro lado.
   */
  const comoOCatPublica = {
    id_barbeiro: BARBEIRO,
    id_barbearia: BARBEARIA,
    gerado_em: '2027-03-01T12:00:00.123456+00:00',
    expediente: [
      { dia_da_semana: TERCA, comeca_em: '09:00:00', termina_em: '12:00:00' },
      { dia_da_semana: TERCA, comeca_em: '13:00:00', termina_em: '18:00:00' },
    ],
    bloqueios: [{
      id: 'eeeeeeee-3333-3333-3333-333333333333',
      comeca_em: '2027-03-09T15:00:00+00:00',
      termina_em: '2027-03-09T16:00:00+00:00',
      motivo: 'almoço',
    }],
  };

  test('o payload que o CAT publica é aceito como está', async () => {
    const r = await espelharExpediente(comoOCatPublica);

    assert.equal(r.aplicado, true, 'o retrato do CAT tem de ser aceito sem tradução');
    assert.equal(r.faixas, 2);
    assert.equal(r.bloqueios, 1);
    assert.deepEqual(
      (await faixas()).map((f) => [f.comeca, f.termina]),
      [['09:00', '12:00'], ['13:00', '18:00']],
    );
  });

  test('o `gerado_em` do corpo manda mais que o atributo da mensagem', async () => {
    // O atributo diz que é velho; o corpo diz que é novo. O contrato é o
    // corpo: `pendente_desde` é só o reserva de quem não manda gerado_em.
    await espelharExpediente(comoOCatPublica);

    const maisNovo = {
      ...comoOCatPublica,
      gerado_em: '2027-03-02T12:00:00.000001+00:00',
      expediente: [{ dia_da_semana: TERCA, comeca_em: '10:00:00', termina_em: '20:00:00' }],
      bloqueios: [],
    };
    const r = await espelharExpediente(maisNovo, { pendenteDesde: '2020-01-01T00:00:00Z' });

    assert.equal(r.aplicado, true);
    assert.deepEqual((await faixas()).map((f) => [f.comeca, f.termina]), [['10:00', '20:00']]);
  });

  test('a reentrega do mesmo retrato é descartada, não reaplicada', async () => {
    await espelharExpediente(comoOCatPublica);
    const r = await espelharExpediente(comoOCatPublica);

    assert.equal(r.aplicado, false);
    assert.equal(r.motivo, 'retrato_repetido');
    assert.equal((await faixas()).length, 2, 'o estado não pode mudar na reentrega');
  });

  test('retrato VAZIO não faz a versão ser esquecida', async () => {
    // O buraco que `espelho_versao` fecha. Antes a versão era deduzida de
    // `max(atualizado_em)` dos espelhos; o barbeiro que fica sem expediente
    // e sem bloqueio não deixa linha nenhuma, o `max` volta NULL, e aí um
    // retrato ANTIGO que chegue depois passa como se fosse novo -- o
    // barbeiro volta a ter expediente que o CAT já tirou.
    await espelharExpediente(comoOCatPublica);

    const demitido = {
      ...comoOCatPublica,
      gerado_em: '2027-03-05T12:00:00.000000+00:00',
      expediente: [],
      bloqueios: [],
    };
    assert.equal((await espelharExpediente(demitido)).aplicado, true);
    assert.equal((await faixas()).length, 0, 'o retrato vazio tem de limpar o espelho');

    // agora o retrato antigo chega atrasado
    const atrasado = await espelharExpediente(comoOCatPublica);

    assert.equal(atrasado.aplicado, false);
    assert.equal(atrasado.motivo, 'retrato_mais_velho_que_o_espelho');
    assert.equal(
      (await faixas()).length, 0,
      'o retrato velho ressuscitou um expediente que o CAT ja tinha tirado',
    );
  });

  test('o tratador da fila aceita o payload do CAT ponta a ponta', async () => {
    const tratar = tratarExpedienteMudou();
    const r = await tratar({
      idEvento: 'f0000000-0000-4000-8000-000000000001',
      corpo: comoOCatPublica,
      atributos: { pendente_desde: { StringValue: '2027-03-01T12:00:00.123456Z' } },
    });

    assert.equal(r.aplicado, true);
    assert.equal(r.faixas, 2);
  });
});
