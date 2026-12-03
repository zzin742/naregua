/**
 * Camada HTTP dos pagamentos da plataforma.
 *
 * O caso que justifica este arquivo é o webhook. Ali o certo e o
 * intuitivo são opostos: pagamento repetido responde **200**, e não 409.
 *
 * O motivo é o provedor, não a nossa preferência. Ele reenvia o evento
 * enquanto não receber 2xx. Responder 409 no repetido faria o provedor
 * tentar para sempre — e cada tentativa custa uma consulta ao banco,
 * sem nunca terminar. O UNIQUE em `id_evento_externo` já impede o
 * lançamento dobrado; a resposta 200 só confirma ao provedor que pode
 * parar.
 *
 * Isso é exatamente o tipo de decisão que um teste de regra de negócio
 * não pega, porque ela mora no status HTTP.
 */

import { test, before, beforeEach, after, describe } from 'node:test';
import assert from 'node:assert/strict';

import { AUDIENCIA_SESSAO, assinar } from '@naregua/shared';
import { subir } from '../../../testes/servidor.js';
import { app } from '../src/index.js';
import { pool } from '../src/db.js';

const SEGREDO = process.env.JWT_SEGREDO ?? 'segredo-de-desenvolvimento';
const BARBEARIA = 'cccccccc-0000-0000-0000-000000000001';
const OPERADOR = 'aaaaaaaa-0000-0000-0000-000000000001';

const token = (sub) => assinar({ sub }, SEGREDO, { audiencia: AUDIENCIA_SESSAO, expiraEm: '1h' });
const doOperador = { token: token(OPERADOR) };
const hoje = () => new Date().toISOString().slice(0, 10);

let s;

before(async () => { await pool.query('SELECT 1'); s = await subir(app); });
beforeEach(async () => { await pool.query('TRUNCATE pagamento_plataforma CASCADE'); });
after(async () => { await s.fechar(); await pool.end(); });

const manual = (corpo = {}, opcoes = doOperador) => s.post('/pagamentos', {
  ...opcoes,
  corpo: { idBarbearia: BARBEARIA, pagoEm: hoje(), valorCentavos: 9900, ...corpo },
});

const webhook = (corpo = {}, provedor = 'mercadopago') => s.post(`/webhooks/${provedor}`, {
  corpo: {
    idBarbearia: BARBEARIA, pagoEm: hoje(), valorCentavos: 9900,
    idEventoExterno: 'evt-001', ...corpo,
  },
});

describe('saúde e borda', () => {
  test('responde, também sob o prefixo do ALB', async () => {
    assert.deepEqual((await s.get('/saude')).json, { servico: 'pag', ok: true });
    assert.equal((await s.get('/api/pag/saude')).status, 200);
  });

  test('métricas no formato do Prometheus', async () => {
    assert.match((await s.get('/metricas')).texto, /http_/);
  });
});

describe('POST /pagamentos (registro manual)', () => {
  test('cria com 201', async () => {
    const r = await manual();
    assert.equal(r.status, 201);
    assert.equal(Number(r.json.valor_centavos ?? r.json.valorCentavos), 9900);
  });

  test('sem token é 401', async () => {
    const r = await manual({}, {});
    assert.equal(r.status, 401);
    assert.equal(r.json.codigo, 'nao_autenticado');
  });

  test('valor zero é 400: dinheiro não é opcional', async () => {
    const r = await manual({ valorCentavos: 0 });
    assert.equal(r.status, 400);
    assert.ok(r.json.detalhes.some((d) => d.path.includes('valorCentavos')));
  });

  test('valor negativo é 400', async () => {
    assert.equal((await manual({ valorCentavos: -100 })).status, 400);
  });

  test('centavos com vírgula é 400: a coluna é inteira', async () => {
    // 99.9 "centavos" não existe. Aceitar isso aqui empurraria o
    // arredondamento para o banco, onde ninguém procuraria depois.
    assert.equal((await manual({ valorCentavos: 99.9 })).status, 400);
  });

  test('data fora de AAAA-MM-DD é 400 com a mensagem do formato', async () => {
    const r = await manual({ pagoEm: '03/12/2026' });
    assert.equal(r.status, 400);
    assert.ok(r.json.detalhes.some((d) => /AAAA-MM-DD/.test(d.message)));
  });
});

describe('POST /webhooks/:provedor', () => {
  test('não exige sessão: o provedor não tem conta aqui', async () => {
    const r = await webhook();
    assert.equal(r.status, 200);
    assert.equal(r.json.jaProcessado, false);
  });

  test('o MESMO evento duas vezes responde 200, e não 409', async () => {
    const primeira = await webhook();
    assert.equal(primeira.status, 200);
    assert.equal(primeira.json.jaProcessado, false);

    const segunda = await webhook();
    assert.equal(segunda.status, 200,
      'erro no repetido faria o provedor reenviar para sempre');
    assert.equal(segunda.json.jaProcessado, true);
  });

  test('e o repetido NÃO lança o pagamento de novo', async () => {
    await webhook();
    await webhook();
    const { rows } = await pool.query('SELECT count(*)::int AS n FROM pagamento_plataforma');
    assert.equal(rows[0].n, 1, 'o UNIQUE em id_evento_externo é o que segura isto');
  });

  test('evento diferente do mesmo provedor lança outro pagamento', async () => {
    await webhook({ idEventoExterno: 'evt-001' });
    const r = await webhook({ idEventoExterno: 'evt-002' });
    assert.equal(r.json.jaProcessado, false);
    const { rows } = await pool.query('SELECT count(*)::int AS n FROM pagamento_plataforma');
    assert.equal(rows[0].n, 2);
  });

  test('corpo malformado é 400: aqui, sim, o provedor deve corrigir', async () => {
    // A tolerância do 200 é para evento REPETIDO, não para evento
    // inválido. Aceitar lixo com 200 esconderia integração quebrada.
    const r = await webhook({ valorCentavos: 'muito' });
    assert.equal(r.status, 400);
    assert.equal(r.json.codigo, 'dados_invalidos');
  });

  test('sem idEventoExterno é 400: sem ele não há como deduplicar', async () => {
    const r = await s.post('/webhooks/mercadopago', {
      corpo: { idBarbearia: BARBEARIA, pagoEm: hoje(), valorCentavos: 9900 },
    });
    assert.equal(r.status, 400);
    assert.ok(r.json.detalhes.some((d) => d.path.includes('idEventoExterno')));
  });
});

describe('GET /barbearias/:id/pagamentos', () => {
  test('exige sessão: dado financeiro não é público', async () => {
    const r = await s.get(`/barbearias/${BARBEARIA}/pagamentos`);
    assert.equal(r.status, 401);
  });

  test('com sessão, lista o que foi lançado', async () => {
    await manual();
    await webhook({ idEventoExterno: 'evt-xyz' });
    const r = await s.get(`/barbearias/${BARBEARIA}/pagamentos`, doOperador);
    assert.equal(r.status, 200);
    assert.equal(r.json.length, 2);
  });
});
