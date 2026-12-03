/**
 * Catálogo: serviços e barbeiros.
 *
 * Três regras: serviço inativo sai da vitrine mas continua existindo;
 * preço é inteiro em centavos; barbeiro com `faz_todos` atende qualquer
 * serviço sem preencher `barbeiro_servico`. E, por cima delas, só dono ou
 * sócio aceito mexe no catálogo da própria casa.
 */

import { test, before, beforeEach, after, describe } from 'node:test';
import assert from 'node:assert/strict';

import { pool } from '../src/db.js';
import { tratarMembroAceito } from '../src/membros.js';
import {
  criarServico, editarServico, vitrine, criarBarbeiro, equipe,
} from '../src/catalogo.js';
import { RecusaDeCatalogo } from '../src/erros.js';

const BARBEARIA = '11111111-1111-1111-1111-111111111111';
const OUTRA_BARBEARIA = '22222222-2222-2222-2222-222222222222';
const DONO = 'aaaaaaaa-1111-1111-1111-111111111111';
const DONO_DA_OUTRA = 'aaaaaaaa-2222-2222-2222-222222222222';
const FUNCIONARIO = 'aaaaaaaa-3333-3333-3333-333333333333';
const ESTRANHO = 'aaaaaaaa-9999-9999-9999-999999999999';

let n = 0;
const membro = (idBarbearia, idConta, papel) => tratarMembroAceito({
  idEvento: null,
  corpo: {
    id_membro: `ffffffff-0000-0000-0000-${String(++n).padStart(12, '0')}`,
    id_barbearia: idBarbearia, id_conta: idConta, papel,
    aceito_em: new Date().toISOString(),
  },
});

before(async () => { await pool.query('SELECT 1'); });

beforeEach(async () => {
  await pool.query('TRUNCATE servico, barbeiro, membro_espelho, outbox CASCADE');
  await membro(BARBEARIA, DONO, 'dono');
  await membro(BARBEARIA, FUNCIONARIO, 'funcionario');
  await membro(OUTRA_BARBEARIA, DONO_DA_OUTRA, 'dono');
});

after(async () => { await pool.end(); });

const corte = (extra = {}) => criarServico(DONO, {
  idBarbearia: BARBEARIA, nome: 'Corte degradê', precoCentavos: 4500, duracaoMin: 40, ...extra,
});

async function recusa(promessa, codigo) {
  await assert.rejects(promessa, (e) => {
    assert.ok(e instanceof RecusaDeCatalogo, `recusa inesperada: ${e.code ?? ''} ${e.message}`);
    assert.equal(e.codigo, codigo);
    return true;
  });
}

describe('serviços', () => {
  test('cria com as etiquetas do que inclui', async () => {
    const s = await corte({ inclui: ['corte', 'lavagem'] });
    assert.equal(s.preco_centavos, 4500);
    assert.deepEqual(s.inclui.sort(), ['corte', 'lavagem']);
  });

  test('preço com fração de centavo é recusado, e não arredondado em silêncio', async () => {
    // O Postgres converte 4590.5 para 4591 numa coluna INTEGER sem
    // reclamar. É a diferença no caixa que a regra existe para impedir.
    await recusa(corte({ precoCentavos: 4590.5 }), 'preco_invalido');
    const { rows } = await pool.query('SELECT count(*)::int AS n FROM servico');
    assert.equal(rows[0].n, 0);
  });

  test('preço negativo é recusado', async () => {
    await recusa(corte({ precoCentavos: -1 }), 'preco_invalido');
  });

  test('funcionário não cria serviço', async () => {
    await recusa(criarServico(FUNCIONARIO, {
      idBarbearia: BARBEARIA, nome: 'X', precoCentavos: 100, duracaoMin: 10,
    }), 'sem_permissao');
  });

  test('dono de outra casa não cria serviço nesta', async () => {
    await recusa(criarServico(DONO_DA_OUTRA, {
      idBarbearia: BARBEARIA, nome: 'X', precoCentavos: 100, duracaoMin: 10,
    }), 'sem_permissao');
  });

  test('serviço inativo sai da vitrine, mas continua existindo para o histórico', async () => {
    const s = await corte();
    await corte({ nome: 'Barba' });
    await editarServico(DONO, s.id, { ativo: false });

    const v = await vitrine(BARBEARIA);
    assert.deepEqual(v.map((x) => x.nome), ['Barba']);

    const { rows } = await pool.query('SELECT ativo FROM servico WHERE id = $1', [s.id]);
    assert.equal(rows.length, 1, 'serviço inativo foi apagado — o agendamento antigo perde a referência');
    assert.equal(rows[0].ativo, false);
  });

  test('vitrine segue a ordem que o dono escolheu', async () => {
    await corte({ nome: 'B', ordem: 2 });
    await corte({ nome: 'A', ordem: 1 });
    assert.deepEqual((await vitrine(BARBEARIA)).map((x) => x.nome), ['A', 'B']);
  });

  test('editar troca preço e etiquetas', async () => {
    const s = await corte({ inclui: ['corte'] });
    const e = await editarServico(DONO, s.id, { precoCentavos: 5000, inclui: ['corte', 'barba'] });
    assert.equal(e.preco_centavos, 5000);
    assert.deepEqual(e.inclui.sort(), ['barba', 'corte']);
  });

  test('editar com preço fracionado é recusado', async () => {
    const s = await corte();
    await recusa(editarServico(DONO, s.id, { precoCentavos: 10.25 }), 'preco_invalido');
  });

  test('dono de outra casa não edita serviço desta', async () => {
    const s = await corte();
    await recusa(editarServico(DONO_DA_OUTRA, s.id, { precoCentavos: 1 }), 'sem_permissao');
  });

  test('editar serviço que não existe é nao_encontrado', async () => {
    await recusa(editarServico(DONO, 'cccccccc-0000-0000-0000-000000000000', { nome: 'X' }), 'nao_encontrado');
  });
});

describe('barbeiros', () => {
  test('faz_todos atende todo serviço ativo sem preencher barbeiro_servico', async () => {
    const a = await corte();
    const b = await corte({ nome: 'Barba' });
    const zeca = await criarBarbeiro(DONO, { idBarbearia: BARBEARIA, nome: 'Zeca' });

    const { rows } = await pool.query('SELECT count(*)::int AS n FROM barbeiro_servico');
    assert.equal(rows[0].n, 0);

    const [eq] = await equipe(BARBEARIA);
    assert.equal(eq.id, zeca.id);
    assert.deepEqual(eq.servicos.sort(), [a.id, b.id].sort());
  });

  test('sem faz_todos, só os serviços escolhidos', async () => {
    const a = await corte();
    await corte({ nome: 'Barba' });
    await criarBarbeiro(DONO, {
      idBarbearia: BARBEARIA, nome: 'Tião', fazTodos: false, servicos: [a.id],
    });
    const [eq] = await equipe(BARBEARIA);
    assert.deepEqual(eq.servicos, [a.id]);
  });

  test('não dá para atribuir serviço de outra barbearia', async () => {
    const deLa = await criarServico(DONO_DA_OUTRA, {
      idBarbearia: OUTRA_BARBEARIA, nome: 'Corte', precoCentavos: 3000, duracaoMin: 30,
    });
    await recusa(criarBarbeiro(DONO, {
      idBarbearia: BARBEARIA, nome: 'Tião', fazTodos: false, servicos: [deLa.id],
    }), 'servico_de_outra_barbearia');
  });

  test('funcionário não cadastra barbeiro', async () => {
    await recusa(criarBarbeiro(FUNCIONARIO, { idBarbearia: BARBEARIA, nome: 'X' }), 'sem_permissao');
  });

  test('a equipe de uma casa não mostra o barbeiro da outra', async () => {
    await criarBarbeiro(DONO, { idBarbearia: BARBEARIA, nome: 'Zeca' });
    await criarBarbeiro(DONO_DA_OUTRA, { idBarbearia: OUTRA_BARBEARIA, nome: 'Juca' });
    assert.deepEqual((await equipe(BARBEARIA)).map((b) => b.nome), ['Zeca']);
  });

  test('estranho também não', async () => {
    await recusa(criarBarbeiro(ESTRANHO, { idBarbearia: BARBEARIA, nome: 'X' }), 'sem_permissao');
  });
});
