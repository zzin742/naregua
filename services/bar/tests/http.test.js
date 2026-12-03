/**
 * Camada HTTP da barbearia.
 *
 * O que vale provar aqui é a tradução: a recusa do banco tem de chegar ao
 * navegador como 409 com código próprio, e nunca como 500. E o perfil
 * público tem de abrir sem sessão — o cliente vê a barbearia antes de
 * criar conta.
 */

import { test, before, beforeEach, after, describe } from 'node:test';
import assert from 'node:assert/strict';

import { AUDIENCIA_SESSAO, assinar } from '@naregua/shared';
import { subir } from '../../../testes/servidor.js';
import { app } from '../src/index.js';
import { pool } from '../src/db.js';

const SEGREDO = process.env.JWT_SEGREDO ?? 'segredo-de-desenvolvimento';
const DONO = 'aaaaaaaa-1111-1111-1111-111111111111';
const SOCIO = 'aaaaaaaa-2222-2222-2222-222222222222';
const ESTRANHO = 'aaaaaaaa-9999-9999-9999-999999999999';

const token = (sub) => assinar({ sub }, SEGREDO, { audiencia: AUDIENCIA_SESSAO, expiraEm: '1h' });

let s;

before(async () => { await pool.query('SELECT 1'); s = await subir(app); });

beforeEach(async () => {
  await pool.query('TRUNCATE barbearia, membro, horario_barbearia, fechamento, outbox CASCADE');
});

after(async () => { await s.fechar(); await pool.end(); });

const criar = (extra = {}, quem = DONO) => s.post('/barbearias', {
  token: token(quem),
  corpo: { nome: 'Navalha de Ouro', apelidoUrl: 'navalha-de-ouro', ...extra },
});

describe('saúde', () => {
  test('responde, também sob o prefixo do ALB', async () => {
    assert.deepEqual((await s.get('/saude')).json, { servico: 'bar', ok: true });
    assert.equal((await s.get('/api/bar/saude')).status, 200);
  });

  test('métricas no formato do Prometheus', async () => {
    const r = await s.get('/metricas');
    assert.equal(r.status, 200);
    assert.match(r.texto, /http_/);
  });

  test('pré-voo do CORS responde 204 com os métodos de escrita', async () => {
    const r = await s.options('/barbearias');
    assert.equal(r.status, 204);
    assert.match(r.cabecalhos.get('access-control-allow-methods'), /PUT/);
  });
});

describe('POST /barbearias', () => {
  test('cria com 201, e o dono sai do token', async () => {
    const r = await criar();
    assert.equal(r.status, 201);
    assert.equal(r.json.id_dono, DONO);
  });

  test('sem sessão é 401', async () => {
    const r = await s.post('/barbearias', { corpo: { nome: 'X', apelidoUrl: 'xx' } });
    assert.equal(r.status, 401);
    assert.equal(r.json.codigo, 'nao_autenticado');
  });

  test('apelido repetido é 409 apelido_em_uso, nunca 500', async () => {
    await criar();
    const r = await criar({ apelidoUrl: 'Navalha-De-Ouro' }, ESTRANHO);
    assert.equal(r.status, 409);
    assert.equal(r.json.codigo, 'apelido_em_uso');
  });

  test('apelido com espaço ou acento é 400: vira URL', async () => {
    const r = await criar({ apelidoUrl: 'navalha de ouro' });
    assert.equal(r.status, 400);
    assert.equal(r.json.codigo, 'dados_invalidos');
  });
});

describe('GET /barbearias/:apelido', () => {
  test('abre sem sessão', async () => {
    await criar();
    const r = await s.get('/barbearias/navalha-de-ouro');
    assert.equal(r.status, 200);
    assert.equal(r.json.nome, 'Navalha de Ouro');
  });

  test('apelido inexistente é 404', async () => {
    const r = await s.get('/barbearias/nao-existe');
    assert.equal(r.status, 404);
    assert.equal(r.json.codigo, 'nao_encontrada');
  });
});

describe('horários e fechamentos', () => {
  test('PUT horários devolve a semana gravada', async () => {
    const { json: b } = await criar();
    const r = await s.put(`/barbearias/${b.id}/horarios`, {
      token: token(DONO),
      corpo: { horarios: [{ diaDaSemana: 6, abreEm: '08:00', fechaEm: '14:00' }] },
    });
    assert.equal(r.status, 200);
    assert.equal(r.json[0].dia_da_semana, 6);
  });

  test('quem não é da casa recebe 403', async () => {
    const { json: b } = await criar();
    const r = await s.put(`/barbearias/${b.id}/horarios`, {
      token: token(ESTRANHO),
      corpo: { horarios: [] },
    });
    assert.equal(r.status, 403);
    assert.equal(r.json.codigo, 'sem_permissao');
  });

  test('fechar antes de abrir é 422', async () => {
    const { json: b } = await criar();
    const r = await s.put(`/barbearias/${b.id}/horarios`, {
      token: token(DONO),
      corpo: { horarios: [{ diaDaSemana: 1, abreEm: '18:00', fechaEm: '09:00' }] },
    });
    assert.equal(r.status, 422);
    assert.equal(r.json.codigo, 'horario_invalido');
  });

  test('fechamento repetido é 409', async () => {
    const { json: b } = await criar();
    const corpo = { dia: '2027-12-25', motivo: 'Natal' };
    assert.equal((await s.post(`/barbearias/${b.id}/fechamentos`, { token: token(DONO), corpo })).status, 201);
    const r = await s.post(`/barbearias/${b.id}/fechamentos`, { token: token(DONO), corpo });
    assert.equal(r.status, 409);
    assert.equal(r.json.codigo, 'fechamento_repetido');
  });
});

describe('membros', () => {
  test('segundo dono é 409 dono_ja_existe, nunca 500', async () => {
    const { json: b } = await criar();
    const r = await s.post(`/barbearias/${b.id}/membros`, {
      token: token(DONO), corpo: { idConta: SOCIO, papel: 'dono' },
    });
    assert.equal(r.status, 409);
    assert.equal(r.json.codigo, 'dono_ja_existe');
  });

  test('convida, aceita, e só então aparece na equipe', async () => {
    const { json: b } = await criar();
    const { json: convite, status } = await s.post(`/barbearias/${b.id}/membros`, {
      token: token(DONO), corpo: { idConta: SOCIO, papel: 'socio' },
    });
    assert.equal(status, 201);

    let equipe = await s.get(`/barbearias/${b.id}/membros`, { token: token(DONO) });
    assert.equal(equipe.json.length, 1);

    const r = await s.post(`/membros/${convite.id}/aceitar`, { token: token(SOCIO) });
    assert.equal(r.status, 200);
    assert.equal(r.json.aceito, true);

    equipe = await s.get(`/barbearias/${b.id}/membros`, { token: token(DONO) });
    assert.equal(equipe.json.length, 2);
  });

  test('aceitar convite alheio é 403', async () => {
    const { json: b } = await criar();
    const { json: convite } = await s.post(`/barbearias/${b.id}/membros`, {
      token: token(DONO), corpo: { idConta: SOCIO, papel: 'socio' },
    });
    const r = await s.post(`/membros/${convite.id}/aceitar`, { token: token(ESTRANHO) });
    assert.equal(r.status, 403);
    assert.equal(r.json.codigo, 'nao_e_seu');
  });

  test('id que não é UUID é 400, e não um 500 do Postgres', async () => {
    const r = await s.post('/membros/abc/aceitar', { token: token(SOCIO) });
    assert.equal(r.status, 400);
  });
});
