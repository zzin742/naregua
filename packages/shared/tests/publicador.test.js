/**
 * O publicador da outbox — o que tira o evento da tabela.
 *
 * Não tinha teste nenhum, e é o código de que depende o RNF-005 inteiro.
 * Dava para acreditar que funcionava porque ninguém o chamava: a falha
 * só apareceria no dia em que fosse ligado.
 *
 * O banco é o do AGD de propósito. A `outbox` nasce de
 * `db/migrations/_comum/001_outbox.sql` e existe em cada banco de
 * serviço; o código é do `shared` e a tabela é dos serviços, então o
 * teste precisa de uma delas de verdade. Dublê de pool esconderia erro
 * de SQL, que é metade do que pode dar errado aqui.
 *
 * O SNS é dublê: o que interessa provar é o que sai e o que fica
 * pendente, não a rede.
 */

import { test, before, beforeEach, after, describe } from 'node:test';
import assert from 'node:assert/strict';

import { criarPool } from '../src/banco.js';
import { criarPublicador } from '../src/outbox.js';

const pool = criarPool('naregua_agd');

const ARN = 'arn:aws:sns:us-east-1:000000000000:agendamento-criado';
const TOPICOS = { agendamento_criado: ARN };

/** Dublê do SNS: anota o que recebeu e falha quando mandado falhar. */
function snsFalso({ falharEm = () => false } = {}) {
  const enviados = [];
  return {
    enviados,
    async send(comando) {
      const e = comando.input;
      if (falharEm(e)) throw new Error('rede caiu');
      enviados.push(e);
      return {};
    },
  };
}

const gravar = async (tipo, payload = { oi: 1 }) => (await pool.query(
  `INSERT INTO outbox (agregado, id_agregado, tipo_evento, payload)
   VALUES ('agendamento', gen_random_uuid(), $1, $2) RETURNING id`,
  [tipo, JSON.stringify(payload)],
)).rows[0].id;

const pendentes = async () => (await pool.query(
  'SELECT id, tipo_evento FROM outbox WHERE publicado_em IS NULL ORDER BY criado_em',
)).rows;

before(async () => { await pool.query('SELECT 1'); });
beforeEach(async () => { await pool.query('TRUNCATE outbox'); });
after(async () => { await pool.end(); });

describe('publicador da outbox', () => {
  test('o pendente sai e é marcado como publicado', async () => {
    const id = await gravar('agendamento_criado');
    const sns = snsFalso();

    const r = await criarPublicador({ pool, topicos: TOPICOS, cliente: sns }).publicarPendentes();

    assert.deepEqual(r.publicados, [id]);
    assert.equal(r.falhas.length, 0);
    assert.equal((await pendentes()).length, 0, 'publicado tem de sair da fila dos pendentes');
    assert.equal(sns.enviados.length, 1);
    assert.equal(sns.enviados[0].TopicArn, ARN);
  });

  test('leva id_evento e pendente_desde como atributo', async () => {
    // O consumidor deduplica pelo `id_evento`, e o `pendente_desde` é o
    // relógio da origem que decide retrato fora de ordem. Sem os dois a
    // entrega "ao menos uma vez" vira duplicata aplicada.
    const id = await gravar('agendamento_criado');
    const sns = snsFalso();

    await criarPublicador({ pool, topicos: TOPICOS, cliente: sns }).publicarPendentes();

    const atributos = sns.enviados[0].MessageAttributes;
    assert.equal(atributos.id_evento.StringValue, id);
    assert.equal(atributos.tipo_evento.StringValue, 'agendamento_criado');
    assert.match(atributos.pendente_desde.StringValue, /^\d{4}-\d{2}-\d{2}T/);
  });

  test('o mesmo evento NÃO sai duas vezes', async () => {
    await gravar('agendamento_criado');
    const sns = snsFalso();
    const publicador = criarPublicador({ pool, topicos: TOPICOS, cliente: sns });

    await publicador.publicarPendentes();
    const segunda = await publicador.publicarPendentes();

    assert.equal(segunda.pendentesLidos, 0);
    assert.equal(sns.enviados.length, 1, 'a marcação de publicado é o que impede a repetição');
  });

  test('SNS fora do ar deixa o evento PENDENTE, para a próxima rodada', async () => {
    // É o lado que garante o RNF-005: se publicar falha, a linha continua
    // com `publicado_em` nulo. Marcar antes de publicar perderia o evento.
    const id = await gravar('agendamento_criado');
    const sns = snsFalso({ falharEm: () => true });

    const r = await criarPublicador({ pool, topicos: TOPICOS, cliente: sns }).publicarPendentes();

    assert.equal(r.publicados.length, 0);
    assert.equal(r.falhas[0].id, id);
    assert.deepEqual((await pendentes()).map((p) => p.id), [id]);
  });

  test('a falha de um não segura os outros', async () => {
    const ruim = await gravar('agendamento_criado', { falhar: true });
    const bom = await gravar('agendamento_criado', { falhar: false });
    const sns = snsFalso({ falharEm: (e) => JSON.parse(e.Message).falhar });

    const r = await criarPublicador({ pool, topicos: TOPICOS, cliente: sns }).publicarPendentes();

    assert.deepEqual(r.publicados, [bom]);
    assert.deepEqual(r.falhas.map((f) => f.id), [ruim]);
  });

  test('evento sem tópico fica pendente e é reportado, não publicado no lugar errado', async () => {
    const id = await gravar('evento_que_ninguem_declarou');
    const sns = snsFalso();

    const r = await criarPublicador({ pool, topicos: TOPICOS, cliente: sns }).publicarPendentes();

    assert.equal(sns.enviados.length, 0);
    assert.match(r.falhas[0].motivo, /sem tópico/);
    assert.deepEqual((await pendentes()).map((p) => p.id), [id]);
  });

  test('o lote limita quantos saem por rodada', async () => {
    for (let i = 0; i < 5; i++) await gravar('agendamento_criado');
    const sns = snsFalso();

    const r = await criarPublicador({ pool, topicos: TOPICOS, cliente: sns, lote: 2 }).publicarPendentes();

    assert.equal(r.publicados.length, 2);
    assert.equal((await pendentes()).length, 3);
  });
});
