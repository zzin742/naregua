/**
 * Assinatura: o plano mensal da barbearia.
 *
 * Os dois casos que importam aqui não são de tela, são de corrida:
 *
 *   - duas assinaturas vivas do mesmo cliente na mesma barbearia, que o
 *     índice único parcial recusa;
 *   - o mesmo corte descontado duas vezes do plano, que o
 *     `UNIQUE (id_agendamento)` recusa — e que vai acontecer, porque a
 *     entrega de evento é "ao menos uma vez".
 *
 * Os dois são exercitados em paralelo de verdade, não em sequência:
 * verificar e inserir em dois passos passa num teste sequencial e falha
 * em produção.
 */

import { test, before, beforeEach, describe, after } from 'node:test';
import assert from 'node:assert/strict';

import { pool } from '../src/db.js';
import {
  criarPlano, planosDaBarbearia, assinar, confirmarPagamento, cancelar,
  assinaturaDoCliente, descontarUso, devolverUso, usoDoCiclo,
  AssinaturaRecusada, tratarAgendamentoCriado, tratarAgendamentoCancelado,
} from '../src/assinaturas.js';

const BARBEARIA = '11111111-aaaa-4aaa-8aaa-111111111111';
const CLIENTE = 'dddddddd-1111-4111-8111-111111111111';
const OUTRO_CLIENTE = 'dddddddd-2222-4222-8222-222222222222';
const CORTE = 'cccccccc-1111-4111-8111-111111111111';
const BARBA = 'cccccccc-2222-4222-8222-222222222222';
const FORA_DO_PLANO = 'cccccccc-9999-4999-8999-999999999999';

const agendamento = (n) => `aaaaaaaa-0000-4000-8000-${String(n).padStart(12, '0')}`;

const CICLO = { comecaEm: '2027-03-01', terminaEm: '2027-04-01' };
const DIA_NO_CICLO = '2027-03-10';

before(async () => { await pool.query('SELECT 1'); });

// Fecha o pool no fim. Sem isto o processo fica vivo com as conexões
// abertas, e `testes/um-por-arquivo.mjs` espera por ele antes do
// arquivo seguinte -- a suíte parece lenta e intermitente sem motivo.
after(async () => { await pool.end(); });

beforeEach(async () => {
  await pool.query('TRUNCATE plano, plano_servico, assinatura, uso_assinatura, outbox CASCADE');
});

/** Plano com corte ilimitado e barba limitada a duas por ciclo. */
async function planoPadrao() {
  return criarPlano({
    idBarbearia: BARBEARIA,
    nome: 'Corte à vontade',
    precoCentavos: 9900,
    servicos: [
      { idServico: CORTE, limitePorCiclo: null },
      { idServico: BARBA, limitePorCiclo: 2 },
    ],
  });
}

async function assinaturaAtiva(idCliente = CLIENTE) {
  const plano = await planoPadrao();
  const a = await assinar({ idCliente, idPlano: plano.id, ...CICLO });
  await confirmarPagamento(a.id);
  return { plano, assinatura: a };
}

describe('planos', () => {
  test('plano sem serviço é recusado: não daria direito a nada', async () => {
    await assert.rejects(
      () => criarPlano({ idBarbearia: BARBEARIA, nome: 'Vazio', precoCentavos: 1000, servicos: [] }),
      (e) => e instanceof AssinaturaRecusada && e.codigo === 'plano_sem_servico',
    );
  });

  test('o plano nasce com os serviços que cobre', async () => {
    const plano = await planoPadrao();
    const vitrine = await planosDaBarbearia(BARBEARIA);

    assert.equal(vitrine.length, 1);
    assert.equal(vitrine[0].id, plano.id);
    assert.equal(vitrine[0].servicos.length, 2);
  });

  test('plano inativo sai da vitrine sem sumir do histórico', async () => {
    const { id } = await planoPadrao();
    await pool.query('UPDATE plano SET ativo = false WHERE id = $1', [id]);

    assert.equal((await planosDaBarbearia(BARBEARIA)).length, 0);

    const { rows } = await pool.query('SELECT count(*)::int AS n FROM plano');
    assert.equal(rows[0].n, 1, 'o plano sumiu do banco, e não devia');
  });
});

describe('assinar', () => {
  test('nasce aguardando pagamento, não ativa', async () => {
    const plano = await planoPadrao();
    const a = await assinar({ idCliente: CLIENTE, idPlano: plano.id, ...CICLO });

    assert.equal(a.status, 'aguardando_pagamento');
  });

  test('a assinatura publica evento na mesma transação', async () => {
    const plano = await planoPadrao();
    await assinar({ idCliente: CLIENTE, idPlano: plano.id, ...CICLO });

    const { rows } = await pool.query(
      "SELECT tipo_evento FROM outbox WHERE tipo_evento = 'assinatura_criada'",
    );
    assert.equal(rows.length, 1);
  });

  test('plano inexistente é recusado com código próprio', async () => {
    await assert.rejects(
      () => assinar({ idCliente: CLIENTE, idPlano: FORA_DO_PLANO, ...CICLO }),
      (e) => e instanceof AssinaturaRecusada && e.codigo === 'plano_nao_encontrado',
    );
  });

  test('a segunda assinatura viva na mesma barbearia é recusada', async () => {
    const plano = await planoPadrao();
    await assinar({ idCliente: CLIENTE, idPlano: plano.id, ...CICLO });

    await assert.rejects(
      () => assinar({ idCliente: CLIENTE, idPlano: plano.id, ...CICLO }),
      (e) => e instanceof AssinaturaRecusada && e.codigo === 'ja_tem_assinatura',
    );
  });

  test('duas tentativas SIMULTÂNEAS: exatamente uma entra', async () => {
    const plano = await planoPadrao();

    const r = await Promise.allSettled([
      assinar({ idCliente: CLIENTE, idPlano: plano.id, ...CICLO }),
      assinar({ idCliente: CLIENTE, idPlano: plano.id, ...CICLO }),
    ]);

    assert.equal(r.filter((x) => x.status === 'fulfilled').length, 1);

    const recusada = r.find((x) => x.status === 'rejected');
    assert.equal(recusada.reason.codigo, 'ja_tem_assinatura',
      'vazou erro cru do Postgres em vez de recusa de negócio');

    const { rows } = await pool.query('SELECT count(*)::int AS n FROM assinatura');
    assert.equal(rows[0].n, 1);
  });

  test('cancelar libera a vaga para assinar de novo', async () => {
    const plano = await planoPadrao();
    const a = await assinar({ idCliente: CLIENTE, idPlano: plano.id, ...CICLO });
    await cancelar(a.id);

    const nova = await assinar({ idCliente: CLIENTE, idPlano: plano.id, ...CICLO });
    assert.ok(nova.id);

    const { rows } = await pool.query('SELECT count(*)::int AS n FROM assinatura');
    assert.equal(rows[0].n, 2, 'a cancelada tinha de continuar no histórico');
  });
});

describe('confirmar pagamento', () => {
  test('ativa a assinatura e publica evento', async () => {
    const plano = await planoPadrao();
    const a = await assinar({ idCliente: CLIENTE, idPlano: plano.id, ...CICLO });

    const r = await confirmarPagamento(a.id);
    assert.equal(r.mudou, true);
    assert.equal(r.assinatura.status, 'ativa');

    const { rows } = await pool.query(
      "SELECT count(*)::int AS n FROM outbox WHERE tipo_evento = 'assinatura_ativada'",
    );
    assert.equal(rows[0].n, 1);
  });

  test('confirmar duas vezes não publica o evento duas vezes', async () => {
    const plano = await planoPadrao();
    const a = await assinar({ idCliente: CLIENTE, idPlano: plano.id, ...CICLO });
    await confirmarPagamento(a.id);

    const segunda = await confirmarPagamento(a.id);
    assert.equal(segunda.mudou, false);

    const { rows } = await pool.query(
      "SELECT count(*)::int AS n FROM outbox WHERE tipo_evento = 'assinatura_ativada'",
    );
    assert.equal(rows[0].n, 1);
  });

  test('assinatura cancelada não volta a ativar', async () => {
    const plano = await planoPadrao();
    const a = await assinar({ idCliente: CLIENTE, idPlano: plano.id, ...CICLO });
    await cancelar(a.id);

    await assert.rejects(
      () => confirmarPagamento(a.id),
      (e) => e instanceof AssinaturaRecusada && e.codigo === 'assinatura_encerrada',
    );
  });
});

describe('descontar do plano', () => {
  test('corte coberto desconta', async () => {
    const { assinatura } = await assinaturaAtiva();

    const r = await descontarUso({
      idAgendamento: agendamento(1), idCliente: CLIENTE, idBarbearia: BARBEARIA,
      idServico: CORTE, quando: DIA_NO_CICLO,
    });

    assert.equal(r.descontado, true);
    assert.equal(r.idAssinatura, assinatura.id);
  });

  test('sem assinatura ativa não desconta, e não é erro', async () => {
    await planoPadrao();

    const r = await descontarUso({
      idAgendamento: agendamento(2), idCliente: CLIENTE, idBarbearia: BARBEARIA,
      idServico: CORTE, quando: DIA_NO_CICLO,
    });

    assert.equal(r.descontado, false);
    assert.equal(r.motivo, 'sem_assinatura_valendo');
  });

  test('assinatura só aguardando pagamento não desconta', async () => {
    const plano = await planoPadrao();
    await assinar({ idCliente: CLIENTE, idPlano: plano.id, ...CICLO });

    const r = await descontarUso({
      idAgendamento: agendamento(3), idCliente: CLIENTE, idBarbearia: BARBEARIA,
      idServico: CORTE, quando: DIA_NO_CICLO,
    });

    assert.equal(r.motivo, 'sem_assinatura_valendo');
  });

  test('serviço fora do plano não desconta', async () => {
    await assinaturaAtiva();

    const r = await descontarUso({
      idAgendamento: agendamento(4), idCliente: CLIENTE, idBarbearia: BARBEARIA,
      idServico: FORA_DO_PLANO, quando: DIA_NO_CICLO,
    });

    assert.equal(r.motivo, 'servico_fora_do_plano');
  });

  test('corte em dia fora do ciclo não desconta', async () => {
    await assinaturaAtiva();

    const r = await descontarUso({
      idAgendamento: agendamento(5), idCliente: CLIENTE, idBarbearia: BARBEARIA,
      idServico: CORTE, quando: '2027-05-10',
    });

    assert.equal(r.motivo, 'fora_do_ciclo');
  });

  test('o limite por ciclo é respeitado', async () => {
    await assinaturaAtiva();
    const comum = { idCliente: CLIENTE, idBarbearia: BARBEARIA, idServico: BARBA, quando: DIA_NO_CICLO };

    assert.equal((await descontarUso({ ...comum, idAgendamento: agendamento(10) })).descontado, true);
    assert.equal((await descontarUso({ ...comum, idAgendamento: agendamento(11) })).descontado, true);

    const terceira = await descontarUso({ ...comum, idAgendamento: agendamento(12) });
    assert.equal(terceira.descontado, false);
    assert.equal(terceira.motivo, 'limite_do_plano_atingido');
    assert.equal(terceira.limite, 2);
  });

  test('o limite aguenta pedidos SIMULTÂNEOS: só dois passam', async () => {
    await assinaturaAtiva();
    const comum = { idCliente: CLIENTE, idBarbearia: BARBEARIA, idServico: BARBA, quando: DIA_NO_CICLO };

    const r = await Promise.all([20, 21, 22, 23, 24].map(
      (n) => descontarUso({ ...comum, idAgendamento: agendamento(n) }),
    ));

    assert.equal(r.filter((x) => x.descontado).length, 2,
      'a contagem correu sem trava e o limite foi furado');
  });

  test('ilimitado não tem limite', async () => {
    await assinaturaAtiva();
    const comum = { idCliente: CLIENTE, idBarbearia: BARBEARIA, idServico: CORTE, quando: DIA_NO_CICLO };

    for (const n of [30, 31, 32, 33]) {
      assert.equal((await descontarUso({ ...comum, idAgendamento: agendamento(n) })).descontado, true);
    }
  });

  test('o plano de um cliente não desconta do outro', async () => {
    await assinaturaAtiva(CLIENTE);

    const r = await descontarUso({
      idAgendamento: agendamento(40), idCliente: OUTRO_CLIENTE, idBarbearia: BARBEARIA,
      idServico: CORTE, quando: DIA_NO_CICLO,
    });

    assert.equal(r.motivo, 'sem_assinatura_valendo');
  });
});

describe('o mesmo corte não é descontado duas vezes', () => {
  test('o evento repetido não duplica o uso', async () => {
    const { assinatura } = await assinaturaAtiva();
    const pedido = {
      idAgendamento: agendamento(50), idCliente: CLIENTE, idBarbearia: BARBEARIA,
      idServico: CORTE, quando: DIA_NO_CICLO,
    };

    assert.equal((await descontarUso(pedido)).descontado, true);

    const repetido = await descontarUso(pedido);
    assert.equal(repetido.descontado, false);
    assert.equal(repetido.motivo, 'ja_descontado');

    assert.equal((await usoDoCiclo(assinatura.id))[0].usados, 1);
  });

  test('o mesmo evento em PARALELO: ainda um uso só', async () => {
    const { assinatura } = await assinaturaAtiva();
    const pedido = {
      idAgendamento: agendamento(51), idCliente: CLIENTE, idBarbearia: BARBEARIA,
      idServico: CORTE, quando: DIA_NO_CICLO,
    };

    const r = await Promise.all([pedido, pedido, pedido, pedido].map(descontarUso));

    assert.equal(r.filter((x) => x.descontado).length, 1);
    assert.equal((await usoDoCiclo(assinatura.id))[0].usados, 1);
  });
});

describe('devolver ao cancelar', () => {
  test('cancelar o agendamento devolve o corte ao plano', async () => {
    const { assinatura } = await assinaturaAtiva();
    const pedido = {
      idAgendamento: agendamento(60), idCliente: CLIENTE, idBarbearia: BARBEARIA,
      idServico: BARBA, quando: DIA_NO_CICLO,
    };

    await descontarUso(pedido);
    assert.equal((await devolverUso(pedido.idAgendamento)).devolvido, true);
    assert.equal((await usoDoCiclo(assinatura.id)).length, 0);

    // e o mesmo atendimento pode ser remarcado e descontado de novo
    assert.equal((await descontarUso(pedido)).descontado, true);
  });

  test('devolver duas vezes não quebra', async () => {
    await assinaturaAtiva();
    const id = agendamento(61);

    await descontarUso({
      idAgendamento: id, idCliente: CLIENTE, idBarbearia: BARBEARIA,
      idServico: CORTE, quando: DIA_NO_CICLO,
    });

    assert.equal((await devolverUso(id)).devolvido, true);
    assert.equal((await devolverUso(id)).devolvido, false);
  });
});

describe('os consumidores da fila', () => {
  test('o evento do AGD desconta', async () => {
    await assinaturaAtiva();
    const tratar = tratarAgendamentoCriado();

    const r = await tratar({
      corpo: {
        id_agendamento: agendamento(70), id_cliente: CLIENTE,
        id_barbearia: BARBEARIA, id_servico: CORTE, dia: DIA_NO_CICLO,
      },
    });

    assert.equal(r.descontado, true);
  });

  test('encaixe de balcão não desconta de plano nenhum', async () => {
    await assinaturaAtiva();
    const tratar = tratarAgendamentoCriado();

    const r = await tratar({
      corpo: {
        id_agendamento: agendamento(71), id_cliente: null,
        id_barbearia: BARBEARIA, id_servico: CORTE, dia: DIA_NO_CICLO,
      },
    });

    assert.equal(r.descontado, false);
    assert.equal(r.motivo, 'encaixe_sem_cliente');
  });

  test('o evento de cancelamento devolve', async () => {
    await assinaturaAtiva();
    const id = agendamento(72);
    await tratarAgendamentoCriado()({
      corpo: {
        id_agendamento: id, id_cliente: CLIENTE, id_barbearia: BARBEARIA,
        id_servico: CORTE, dia: DIA_NO_CICLO,
      },
    });

    const r = await tratarAgendamentoCancelado()({ corpo: { id_agendamento: id } });
    assert.equal(r.devolvido, true);
  });
});

describe('consultar', () => {
  test('a assinatura viva do cliente é encontrada', async () => {
    const { assinatura } = await assinaturaAtiva();
    const achada = await assinaturaDoCliente(CLIENTE, BARBEARIA);
    assert.equal(achada.id, assinatura.id);
  });

  test('cliente sem assinatura devolve nulo, não erro', async () => {
    assert.equal(await assinaturaDoCliente(OUTRO_CLIENTE, BARBEARIA), null);
  });
});
