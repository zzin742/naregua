/**
 * Barbearia — perfil, funcionamento e quem trabalha nela.
 *
 * As regras que importam estão no banco: um dono só (índice único
 * parcial) e apelido de URL único sem diferenciar maiúsculas. O que se
 * prova aqui é que a recusa do Postgres chega como recusa de NEGÓCIO,
 * com código próprio — e que o convite pendente não conta como membro.
 */

import { test, before, beforeEach, after, describe } from 'node:test';
import assert from 'node:assert/strict';

import { pool } from '../src/db.js';
import {
  criarBarbearia, perfilPublico, definirHorarios, adicionarFechamento,
  convidarMembro, aceitarConvite, listarMembros, RecusaDeBarbearia,
} from '../src/barbearias.js';

const DONO = 'aaaaaaaa-1111-1111-1111-111111111111';
const SOCIO = 'aaaaaaaa-2222-2222-2222-222222222222';
const BARBEIRO = 'aaaaaaaa-3333-3333-3333-333333333333';
const ESTRANHO = 'aaaaaaaa-9999-9999-9999-999999999999';

before(async () => { await pool.query('SELECT 1'); });

beforeEach(async () => {
  await pool.query('TRUNCATE barbearia, membro, horario_barbearia, fechamento, outbox CASCADE');
});

after(async () => { await pool.end(); });

const nova = (extra = {}) => criarBarbearia({
  idConta: DONO, nome: 'Navalha de Ouro', apelidoUrl: 'navalha-de-ouro', ...extra,
});

/** Espera que `promessa` seja recusada com o código de negócio `codigo`. */
async function recusa(promessa, codigo) {
  await assert.rejects(promessa, (e) => {
    assert.ok(e instanceof RecusaDeBarbearia, `recusa inesperada: ${e.code ?? ''} ${e.message}`);
    assert.equal(e.codigo, codigo);
    return true;
  });
}

describe('criar barbearia', () => {
  test('quem cria vira dono, já aceito', async () => {
    const b = await nova();
    const { rows } = await pool.query('SELECT * FROM membro WHERE id_barbearia = $1', [b.id]);
    assert.equal(rows.length, 1);
    assert.equal(rows[0].id_conta, DONO);
    assert.equal(rows[0].papel, 'dono');
    assert.ok(rows[0].aceito_em, 'o dono não pode nascer como convite pendente');
  });

  test('o dono também sai como membro_aceito: é assim que o CAT sabe quem edita o catálogo', async () => {
    const b = await nova();
    const { rows } = await pool.query(
      "SELECT payload FROM outbox WHERE tipo_evento = 'membro_aceito'",
    );
    assert.equal(rows.length, 1);
    assert.equal(rows[0].payload.id_barbearia, b.id);
    assert.equal(rows[0].payload.id_conta, DONO);
    assert.equal(rows[0].payload.papel, 'dono');
  });

  test('apelido repetido, mesmo com outra caixa, vira 409 apelido_em_uso', async () => {
    await nova();
    await recusa(nova({ idConta: ESTRANHO, apelidoUrl: 'NAVALHA-de-Ouro' }), 'apelido_em_uso');
  });

  test('apelido recusado não deixa barbearia nem evento pela metade', async () => {
    await nova();
    await nova({ idConta: ESTRANHO, apelidoUrl: 'Navalha-De-Ouro' }).catch(() => {});
    const { rows: [b] } = await pool.query('SELECT count(*)::int AS n FROM barbearia');
    const { rows: [o] } = await pool.query('SELECT count(*)::int AS n FROM outbox');
    assert.equal(b.n, 1);
    assert.equal(o.n, 1);
  });
});

describe('perfil público', () => {
  test('acha pelo apelido sem diferenciar maiúsculas, com horários e fechamentos', async () => {
    const b = await nova();
    await definirHorarios(b.id, DONO, [{ diaDaSemana: 2, abreEm: '09:00', fechaEm: '19:00' }]);
    await adicionarFechamento(b.id, DONO, { dia: '2027-12-25', motivo: 'Natal' });

    const p = await perfilPublico('NAVALHA-DE-OURO');
    assert.equal(p.id, b.id);
    assert.deepEqual(p.horarios, [{ dia_da_semana: 2, abre_em: '09:00:00', fecha_em: '19:00:00' }]);
    assert.equal(p.fechamentos.length, 1);
    assert.equal(p.fechamentos[0].motivo, 'Natal');
  });

  test('o perfil não expõe quem é o dono', async () => {
    await nova();
    const p = await perfilPublico('navalha-de-ouro');
    assert.equal(p.id_dono, undefined);
  });

  test('apelido que não existe é nao_encontrada', async () => {
    await recusa(perfilPublico('nao-existe'), 'nao_encontrada');
  });

  test('barbearia desativada some do perfil público', async () => {
    const b = await nova();
    await pool.query('UPDATE barbearia SET ativa = false WHERE id = $1', [b.id]);
    await recusa(perfilPublico('navalha-de-ouro'), 'nao_encontrada');
  });
});

describe('horário de funcionamento', () => {
  test('substitui o horário inteiro, não acumula', async () => {
    const b = await nova();
    await definirHorarios(b.id, DONO, [{ diaDaSemana: 1, abreEm: '09:00', fechaEm: '18:00' }]);
    await definirHorarios(b.id, DONO, [{ diaDaSemana: 2, abreEm: '10:00', fechaEm: '20:00' }]);
    const { rows } = await pool.query('SELECT dia_da_semana FROM horario_barbearia');
    assert.deepEqual(rows.map((r) => r.dia_da_semana), [2]);
  });

  test('fechar antes de abrir é horario_invalido', async () => {
    const b = await nova();
    await recusa(
      definirHorarios(b.id, DONO, [{ diaDaSemana: 1, abreEm: '18:00', fechaEm: '09:00' }]),
      'horario_invalido',
    );
  });

  test('quem não é da casa não mexe no horário', async () => {
    const b = await nova();
    await recusa(
      definirHorarios(b.id, ESTRANHO, [{ diaDaSemana: 1, abreEm: '09:00', fechaEm: '18:00' }]),
      'sem_permissao',
    );
  });

  test('funcionário também não: horário da casa é decisão de dono ou sócio', async () => {
    const b = await nova();
    const c = await convidarMembro(b.id, DONO, { idConta: BARBEIRO, papel: 'funcionario' });
    await aceitarConvite(c.id, BARBEIRO);
    await recusa(
      definirHorarios(b.id, BARBEIRO, [{ diaDaSemana: 1, abreEm: '09:00', fechaEm: '18:00' }]),
      'sem_permissao',
    );
  });
});

describe('fechamentos', () => {
  test('o mesmo dia duas vezes é fechamento_repetido', async () => {
    const b = await nova();
    await adicionarFechamento(b.id, DONO, { dia: '2027-12-25', motivo: 'Natal' });
    await recusa(adicionarFechamento(b.id, DONO, { dia: '2027-12-25' }), 'fechamento_repetido');
  });
});

describe('membros', () => {
  test('um dono só: convidar um segundo dono é 409 dono_ja_existe, não 500', async () => {
    const b = await nova();
    await recusa(convidarMembro(b.id, DONO, { idConta: SOCIO, papel: 'dono' }), 'dono_ja_existe');
  });

  test('convidar a mesma pessoa duas vezes é convite_repetido', async () => {
    const b = await nova();
    await convidarMembro(b.id, DONO, { idConta: SOCIO, papel: 'socio' });
    await recusa(convidarMembro(b.id, DONO, { idConta: SOCIO, papel: 'funcionario' }), 'convite_repetido');
  });

  test('convite pendente não aparece como quem trabalha na barbearia', async () => {
    const b = await nova();
    await convidarMembro(b.id, DONO, { idConta: SOCIO, papel: 'socio' });
    const membros = await listarMembros(b.id, DONO);
    assert.deepEqual(membros.map((m) => m.id_conta), [DONO]);
  });

  test('depois de aceito, aparece', async () => {
    const b = await nova();
    const c = await convidarMembro(b.id, DONO, { idConta: SOCIO, papel: 'socio' });
    await aceitarConvite(c.id, SOCIO);
    const membros = await listarMembros(b.id, DONO);
    assert.deepEqual(membros.map((m) => m.id_conta).sort(), [DONO, SOCIO].sort());
  });

  test('convite pendente não dá poder de convidar', async () => {
    const b = await nova();
    await convidarMembro(b.id, DONO, { idConta: SOCIO, papel: 'socio' });
    await recusa(
      convidarMembro(b.id, SOCIO, { idConta: BARBEIRO, papel: 'funcionario' }),
      'sem_permissao',
    );
  });

  test('sócio aceito convida', async () => {
    const b = await nova();
    const c = await convidarMembro(b.id, DONO, { idConta: SOCIO, papel: 'socio' });
    await aceitarConvite(c.id, SOCIO);
    const d = await convidarMembro(b.id, SOCIO, { idConta: BARBEIRO, papel: 'funcionario' });
    assert.equal(d.papel, 'funcionario');
  });

  test('aceitar publica membro_aceito na mesma transação, e o convite sozinho não', async () => {
    const b = await nova();
    const c = await convidarMembro(b.id, DONO, { idConta: SOCIO, papel: 'socio' });
    const antes = await pool.query("SELECT count(*)::int AS n FROM outbox WHERE tipo_evento = 'membro_aceito'");
    assert.equal(antes.rows[0].n, 1, 'só o do dono, por enquanto');

    await aceitarConvite(c.id, SOCIO);
    const { rows } = await pool.query(
      "SELECT payload FROM outbox WHERE tipo_evento = 'membro_aceito' AND payload->>'id_conta' = $1",
      [SOCIO],
    );
    assert.equal(rows.length, 1);
    assert.equal(rows[0].payload.papel, 'socio');
    assert.equal(rows[0].payload.id_barbearia, b.id);
    assert.equal(rows[0].payload.id_membro, c.id);
    assert.ok(rows[0].payload.aceito_em);
  });

  test('ninguém aceita convite dos outros', async () => {
    const b = await nova();
    const c = await convidarMembro(b.id, DONO, { idConta: SOCIO, papel: 'socio' });
    await recusa(aceitarConvite(c.id, ESTRANHO), 'nao_e_seu');
  });

  test('aceitar duas vezes não publica dois eventos', async () => {
    const b = await nova();
    const c = await convidarMembro(b.id, DONO, { idConta: SOCIO, papel: 'socio' });
    await aceitarConvite(c.id, SOCIO);
    const segunda = await aceitarConvite(c.id, SOCIO);
    assert.equal(segunda.aceito, false);
    const { rows } = await pool.query(
      "SELECT count(*)::int AS n FROM outbox WHERE tipo_evento = 'membro_aceito' AND payload->>'id_conta' = $1",
      [SOCIO],
    );
    assert.equal(rows[0].n, 1);
  });

  test('convite que não existe é nao_encontrado', async () => {
    await recusa(aceitarConvite('eeeeeeee-0000-0000-0000-000000000000', SOCIO), 'nao_encontrado');
  });

  test('quem não é da casa não vê a equipe', async () => {
    const b = await nova();
    await recusa(listarMembros(b.id, ESTRANHO), 'sem_permissao');
  });
});
