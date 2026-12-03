/**
 * Camada HTTP do catálogo.
 *
 * Prova a tradução: a sobreposição de bloqueio (23P01) chega como 409 com
 * motivo legível, a falta de permissão como 403, e a vitrine e a equipe
 * abrem sem sessão — o cliente escolhe o corte antes de criar conta.
 */

import { test, before, beforeEach, after, describe } from 'node:test';
import assert from 'node:assert/strict';

import { AUDIENCIA_SESSAO, assinar } from '@naregua/shared';
import { subir } from '../../../testes/servidor.js';
import { app } from '../src/index.js';
import { pool } from '../src/db.js';
import { tratarMembroAceito } from '../src/membros.js';

const SEGREDO = process.env.JWT_SEGREDO ?? 'segredo-de-desenvolvimento';
const BARBEARIA = '11111111-1111-1111-1111-111111111111';
const DONO = 'aaaaaaaa-1111-1111-1111-111111111111';
const ESTRANHO = 'aaaaaaaa-9999-9999-9999-999999999999';

const token = (sub) => assinar({ sub }, SEGREDO, { audiencia: AUDIENCIA_SESSAO, expiraEm: '1h' });
const doDono = { token: token(DONO) };

let s;

before(async () => { await pool.query('SELECT 1'); s = await subir(app); });

beforeEach(async () => {
  await pool.query('TRUNCATE servico, barbeiro, membro_espelho, outbox CASCADE');
  await tratarMembroAceito({
    idEvento: null,
    corpo: {
      id_membro: 'ffffffff-0000-0000-0000-000000000001', id_barbearia: BARBEARIA,
      id_conta: DONO, papel: 'dono', aceito_em: new Date().toISOString(),
    },
  });
});

after(async () => { await s.fechar(); await pool.end(); });

const novoServico = (extra = {}, opcoes = doDono) => s.post('/servicos', {
  ...opcoes,
  corpo: { idBarbearia: BARBEARIA, nome: 'Corte', precoCentavos: 4500, duracaoMin: 40, ...extra },
});

const novoBarbeiro = () => s.post('/barbeiros', {
  ...doDono, corpo: { idBarbearia: BARBEARIA, nome: 'Zeca' },
});

describe('saúde', () => {
  test('responde, também sob o prefixo do ALB', async () => {
    assert.deepEqual((await s.get('/saude')).json, { servico: 'cat', ok: true });
    assert.equal((await s.get('/api/cat/saude')).status, 200);
  });

  test('métricas no formato do Prometheus', async () => {
    assert.match((await s.get('/metricas')).texto, /http_/);
  });

  test('pré-voo do CORS libera PUT e DELETE', async () => {
    const r = await s.options('/bloqueios/x');
    assert.equal(r.status, 204);
    assert.match(r.cabecalhos.get('access-control-allow-methods'), /DELETE/);
  });
});

describe('serviços', () => {
  test('cria com 201 e aparece na vitrine sem sessão', async () => {
    assert.equal((await novoServico()).status, 201);
    const v = await s.get(`/barbearias/${BARBEARIA}/servicos`);
    assert.equal(v.status, 200);
    assert.equal(v.json.length, 1);
  });

  test('preço fracionado é 400 já na borda', async () => {
    const r = await novoServico({ precoCentavos: 45.9 });
    assert.equal(r.status, 400);
    assert.equal(r.json.codigo, 'dados_invalidos');
  });

  test('sem sessão é 401', async () => {
    const r = await novoServico({}, {});
    assert.equal(r.status, 401);
  });

  test('quem não é da casa recebe 403', async () => {
    const r = await novoServico({}, { token: token(ESTRANHO) });
    assert.equal(r.status, 403);
    assert.equal(r.json.codigo, 'sem_permissao');
  });

  test('PUT desativa e o serviço sai da vitrine', async () => {
    const { json: sv } = await novoServico();
    const r = await s.put(`/servicos/${sv.id}`, { ...doDono, corpo: { ativo: false } });
    assert.equal(r.status, 200);
    assert.equal((await s.get(`/barbearias/${BARBEARIA}/servicos`)).json.length, 0);
  });

  test('PUT em serviço inexistente é 404', async () => {
    const r = await s.put('/servicos/cccccccc-0000-0000-0000-000000000000', { ...doDono, corpo: { nome: 'Corte' } });
    assert.equal(r.status, 404);
  });
});

describe('barbeiros e agenda', () => {
  test('cria barbeiro e ele aparece na equipe sem sessão', async () => {
    assert.equal((await novoBarbeiro()).status, 201);
    const r = await s.get(`/barbearias/${BARBEARIA}/barbeiros`);
    assert.equal(r.status, 200);
    assert.equal(r.json[0].nome, 'Zeca');
  });

  test('PUT expediente devolve o estado publicado', async () => {
    const { json: b } = await novoBarbeiro();
    const r = await s.put(`/barbeiros/${b.id}/expediente`, {
      ...doDono,
      corpo: { faixas: [{ diaDaSemana: 2, comecaEm: '09:00', terminaEm: '18:00' }] },
    });
    assert.equal(r.status, 200);
    assert.equal(r.json.expediente.length, 1);
    assert.ok(r.json.gerado_em);
  });

  test('faixas sobrepostas são 422', async () => {
    const { json: b } = await novoBarbeiro();
    const r = await s.put(`/barbeiros/${b.id}/expediente`, {
      ...doDono,
      corpo: { faixas: [
        { diaDaSemana: 2, comecaEm: '09:00', terminaEm: '13:00' },
        { diaDaSemana: 2, comecaEm: '12:00', terminaEm: '18:00' },
      ] },
    });
    assert.equal(r.status, 422);
    assert.equal(r.json.codigo, 'faixas_sobrepostas');
  });

  test('bloqueio sobreposto é 409 com motivo legível, nunca 500', async () => {
    const { json: b } = await novoBarbeiro();
    const corpo = { comecaEm: '2027-03-09T12:00:00-03:00', terminaEm: '2027-03-09T13:00:00-03:00', motivo: 'almoço' };
    assert.equal((await s.post(`/barbeiros/${b.id}/bloqueios`, { ...doDono, corpo })).status, 201);
    const r = await s.post(`/barbeiros/${b.id}/bloqueios`, {
      ...doDono, corpo: { ...corpo, comecaEm: '2027-03-09T12:30:00-03:00', motivo: 'médico' },
    });
    assert.equal(r.status, 409);
    assert.equal(r.json.codigo, 'bloqueio_sobreposto');
    assert.match(r.json.mensagem, /almoço/);
  });

  test('horário sem fuso é 400: bloqueio é instante, e fuso implícito vira hora errada', async () => {
    const { json: b } = await novoBarbeiro();
    const r = await s.post(`/barbeiros/${b.id}/bloqueios`, {
      ...doDono, corpo: { comecaEm: '2027-03-09T12:00:00', terminaEm: '2027-03-09T13:00:00' },
    });
    assert.equal(r.status, 400);
  });

  test('DELETE desbloqueia', async () => {
    const { json: b } = await novoBarbeiro();
    const { json: bl } = await s.post(`/barbeiros/${b.id}/bloqueios`, {
      ...doDono, corpo: { comecaEm: '2027-03-09T12:00:00-03:00', terminaEm: '2027-03-09T13:00:00-03:00' },
    });
    const r = await s.delete(`/bloqueios/${bl.id}`, doDono);
    assert.equal(r.status, 200);
    assert.equal(r.json.desbloqueado, true);
  });

  test('id que não é UUID é 400, e não um 500 do Postgres', async () => {
    assert.equal((await s.delete('/bloqueios/abc', doDono)).status, 400);
  });
});
