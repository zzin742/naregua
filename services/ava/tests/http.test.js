/**
 * Camada HTTP das avaliações.
 *
 * O arquivo `avaliacoes.test.js` prova as regras chamando as funções
 * direto. Aqui o que se prova é a TRADUÇÃO: que cada recusa daquelas
 * chega ao cliente com o status certo, e que a rota pública abre sem
 * sessão.
 *
 * A diferença importa porque a tela decide o que dizer pelo status. Um
 * `ja_avaliado` que chegasse como 500 viraria "erro inesperado" na tela,
 * quando a resposta certa é "você já avaliou este atendimento".
 */

import { test, before, beforeEach, after, describe } from 'node:test';
import assert from 'node:assert/strict';

import { AUDIENCIA_SESSAO, assinar } from '@naregua/shared';
import { subir } from '../../../testes/servidor.js';
import { app } from '../src/index.js';
import { pool } from '../src/db.js';
import { tratarAtendimentoConcluido } from '../src/avaliacoes.js';

const SEGREDO = process.env.JWT_SEGREDO ?? 'segredo-de-desenvolvimento';
const AGENDAMENTO = 'aaaaaaaa-0000-0000-0000-000000000001';
const CLIENTE = 'bbbbbbbb-0000-0000-0000-000000000001';
const BARBEARIA = 'cccccccc-0000-0000-0000-000000000001';
const BARBEIRO = 'dddddddd-0000-0000-0000-000000000001';
const OUTRO = 'eeeeeeee-0000-0000-0000-000000000001';

const token = (sub) => assinar({ sub }, SEGREDO, { audiencia: AUDIENCIA_SESSAO, expiraEm: '1h' });
const doCliente = { token: token(CLIENTE) };

let s;

before(async () => { await pool.query('SELECT 1'); s = await subir(app); });

beforeEach(async () => {
  await pool.query('TRUNCATE avaliacao, atendimento_espelho CASCADE');
  // A avaliação só existe depois do atendimento. O espelho é alimentado
  // por evento do AGD; aqui o evento é entregue na mão.
  await tratarAtendimentoConcluido({
    idEvento: null,
    corpo: {
      id_agendamento: AGENDAMENTO,
      id_cliente: CLIENTE,
      id_barbearia: BARBEARIA,
      id_barbeiro: BARBEIRO,
      concluido_em: new Date().toISOString(),
    },
  });
});

after(async () => { await s.fechar(); await pool.end(); });

const avaliar = (corpo = {}, opcoes = doCliente) => s.post('/avaliacoes', {
  ...opcoes,
  corpo: { idAgendamento: AGENDAMENTO, nota: 5, texto: 'Corte impecável', ...corpo },
});

describe('saúde e borda', () => {
  test('responde, também sob o prefixo do ALB', async () => {
    assert.deepEqual((await s.get('/saude')).json, { servico: 'ava', ok: true });
    // O ALB encaminha SEM remover o prefixo; quem remove é tirarPrefixo().
    assert.equal((await s.get('/api/ava/saude')).status, 200);
  });

  test('métricas no formato do Prometheus', async () => {
    assert.match((await s.get('/metricas')).texto, /http_/);
  });

  test('pré-voo do CORS responde 204', async () => {
    assert.equal((await s.options('/avaliacoes')).status, 204);
  });
});

describe('POST /avaliacoes', () => {
  test('cria com 201 e devolve a avaliação', async () => {
    const r = await avaliar();
    assert.equal(r.status, 201);
    assert.equal(r.json.nota, 5);
    assert.equal(r.json.id_agendamento ?? r.json.idAgendamento, AGENDAMENTO);
  });

  test('sem token é 401, e não 403', async () => {
    const r = await avaliar({}, {});
    assert.equal(r.status, 401);
    assert.equal(r.json.codigo, 'nao_autenticado');
  });

  test('token de outra pessoa é 403: o avaliador sai do token', async () => {
    // O corpo nem tem campo de avaliador. Mandar o id de outro no corpo
    // não adiantaria — é o `sub` do token que vale.
    const r = await avaliar({}, { token: token(OUTRO) });
    assert.equal(r.status, 403);
    assert.equal(r.json.codigo, 'nao_e_seu');
  });

  test('atendimento que não existe é 404', async () => {
    const r = await avaliar({ idAgendamento: 'ffffffff-0000-0000-0000-00000000ffff' });
    assert.equal(r.status, 404);
    assert.equal(r.json.codigo, 'atendimento_nao_encontrado');
  });

  test('avaliar duas vezes é 409, não 500', async () => {
    assert.equal((await avaliar()).status, 201);
    const r = await avaliar({ nota: 1 });
    assert.equal(r.status, 409, 'o UNIQUE do banco precisa virar 409 na borda');
    assert.equal(r.json.codigo, 'ja_avaliado');
  });

  test('nota fora de 1..5 é 400 com o campo apontado', async () => {
    const r = await avaliar({ nota: 9 });
    assert.equal(r.status, 400);
    assert.equal(r.json.codigo, 'dados_invalidos');
    assert.ok(r.json.detalhes.some((d) => d.path.includes('nota')));
  });

  test('nota com vírgula é 400: SMALLINT não guarda 4.5', async () => {
    const r = await avaliar({ nota: 4.5 });
    assert.equal(r.status, 400);
  });

  test('id que não é UUID é 400, e não 404', async () => {
    // Importa separar: 400 diz "você mandou errado", 404 diria "não
    // achei", e aí o cliente ficaria procurando um atendimento que
    // nunca poderia existir.
    const r = await avaliar({ idAgendamento: 'nao-e-uuid' });
    assert.equal(r.status, 400);
  });
});

describe('GET /barbearias/:id/avaliacoes', () => {
  test('abre sem sessão: o cliente lê antes de criar conta', async () => {
    await avaliar();
    const r = await s.get(`/barbearias/${BARBEARIA}/avaliacoes`);
    assert.equal(r.status, 200);
    // A rota devolve o resumo junto com a lista: a tela mostra a média
    // no topo sem precisar somar as notas no navegador.
    assert.equal(r.json.total, 1);
    assert.equal(r.json.media, 5);
    assert.equal(r.json.avaliacoes.length, 1);
  });

  test('barbearia sem avaliação devolve lista vazia, não 404', async () => {
    const r = await s.get('/barbearias/cccccccc-9999-9999-9999-999999999999/avaliacoes');
    assert.equal(r.status, 200);
    assert.deepEqual(r.json, { media: null, total: 0, avaliacoes: [] });
  });
});
