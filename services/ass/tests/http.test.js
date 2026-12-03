/**
 * Camada HTTP das assinaturas.
 *
 * O que este arquivo prova, e `assinaturas.test.js` não pode provar: que
 * cada recusa da regra chega com o status que a tela sabe interpretar.
 *
 * São três faixas distintas e fáceis de confundir:
 *
 *   401  não sei quem é você          (sem token)
 *   404  não existe                   (plano ou assinatura)
 *   409  existe, mas o estado recusa  (já assina, plano inativo, encerrada)
 *
 * Um `ja_tem_assinatura` devolvido como 400 faria a tela dizer "dados
 * inválidos" para quem preencheu tudo certo.
 */

import { test, before, beforeEach, after, describe } from 'node:test';
import assert from 'node:assert/strict';

import { AUDIENCIA_SESSAO, assinar as assinarToken } from '@naregua/shared';
import { subir } from '../../../testes/servidor.js';
import { app } from '../src/index.js';
import { pool } from '../src/db.js';

const SEGREDO = process.env.JWT_SEGREDO ?? 'segredo-de-desenvolvimento';
const BARBEARIA = 'cccccccc-0000-0000-0000-000000000001';
const DONO = 'aaaaaaaa-0000-0000-0000-000000000001';
const CLIENTE = 'bbbbbbbb-0000-0000-0000-000000000001';
const OUTRO_CLIENTE = 'bbbbbbbb-0000-0000-0000-000000000002';
const SERVICO = 'dddddddd-0000-0000-0000-000000000001';
const INEXISTENTE = 'ffffffff-0000-0000-0000-00000000ffff';

const token = (sub) => assinarToken({ sub }, SEGREDO, { audiencia: AUDIENCIA_SESSAO, expiraEm: '1h' });
const doDono = { token: token(DONO) };
const doCliente = { token: token(CLIENTE) };

const hoje = new Date();
const emDias = (n) => new Date(hoje.getTime() + n * 86400000).toISOString().slice(0, 10);

let s;

before(async () => { await pool.query('SELECT 1'); s = await subir(app); });

beforeEach(async () => {
  await pool.query('TRUNCATE plano, plano_servico, assinatura, uso_assinatura, outbox CASCADE');
});

after(async () => { await s.fechar(); await pool.end(); });

const novoPlano = (corpo = {}, opcoes = doDono) => s.post('/planos', {
  ...opcoes,
  corpo: {
    idBarbearia: BARBEARIA,
    nome: 'Corte à vontade',
    precoCentavos: 9900,
    servicos: [{ idServico: SERVICO, limitePorCiclo: 4 }],
    ...corpo,
  },
});

async function planoCriado(corpo = {}) {
  const r = await novoPlano(corpo);
  assert.equal(r.status, 201, `plano não criado: ${JSON.stringify(r.json)}`);
  return r.json;
}

const novaAssinatura = (idPlano, opcoes = doCliente) => s.post('/assinaturas', {
  ...opcoes,
  corpo: { idPlano, comecaEm: emDias(0), terminaEm: emDias(30) },
});

describe('saúde e borda', () => {
  test('responde, também sob o prefixo do ALB', async () => {
    assert.deepEqual((await s.get('/saude')).json, { servico: 'ass', ok: true });
    assert.equal((await s.get('/api/ass/saude')).status, 200);
  });

  test('métricas no formato do Prometheus', async () => {
    assert.match((await s.get('/metricas')).texto, /http_/);
  });
});

describe('POST /planos', () => {
  test('cria com 201', async () => {
    const r = await novoPlano();
    assert.equal(r.status, 201);
    assert.ok(r.json.id);
  });

  test('sem token é 401', async () => {
    assert.equal((await novoPlano({}, {})).status, 401);
  });

  test('plano sem nenhum serviço é 400', async () => {
    // Plano que não dá direito a nada não é plano. A lista é `.min(1)`
    // justamente para a recusa vir na borda, e não virar uma assinatura
    // que nunca cobre um corte.
    const r = await novoPlano({ servicos: [] });
    assert.equal(r.status, 400);
    assert.ok(r.json.detalhes.some((d) => d.path.includes('servicos')));
  });

  test('desconto acima de 100% é 400', async () => {
    assert.equal((await novoPlano({ descontoPct: 150 })).status, 400);
  });

  test('modo de cobrança desconhecido é 400', async () => {
    assert.equal((await novoPlano({ modoCobranca: 'pix-na-mao' })).status, 400);
  });

  test('preço zero é aceito: plano de cortesia existe', async () => {
    // `min(0)`, e não `positive()`. A barbearia pode oferecer plano
    // gratuito para o primeiro mês, e recusar isso seria regra inventada.
    assert.equal((await novoPlano({ precoCentavos: 0 })).status, 201);
  });
});

describe('GET /barbearias/:id/planos', () => {
  test('vitrine abre sem sessão', async () => {
    await planoCriado();
    const r = await s.get(`/barbearias/${BARBEARIA}/planos`);
    assert.equal(r.status, 200);
    assert.equal(r.json.length, 1);
  });

  test('barbearia sem plano devolve lista vazia, não 404', async () => {
    const r = await s.get(`/barbearias/${INEXISTENTE}/planos`);
    assert.equal(r.status, 200);
    assert.deepEqual(r.json, []);
  });
});

describe('POST /assinaturas', () => {
  test('assina com 201', async () => {
    const plano = await planoCriado();
    const r = await novaAssinatura(plano.id);
    assert.equal(r.status, 201);
  });

  test('sem token é 401', async () => {
    const plano = await planoCriado();
    assert.equal((await novaAssinatura(plano.id, {})).status, 401);
  });

  test('plano que não existe é 404', async () => {
    const r = await novaAssinatura(INEXISTENTE);
    assert.equal(r.status, 404);
    assert.equal(r.json.codigo, 'plano_nao_encontrado');
  });

  test('assinar duas vezes é 409, não 400', async () => {
    const plano = await planoCriado();
    assert.equal((await novaAssinatura(plano.id)).status, 201);
    const r = await novaAssinatura(plano.id);
    assert.equal(r.status, 409, 'o estado recusa; os dados estavam certos');
    assert.equal(r.json.codigo, 'ja_tem_assinatura');
  });

  test('outro cliente assina o mesmo plano sem conflito', async () => {
    const plano = await planoCriado();
    await novaAssinatura(plano.id);
    const r = await novaAssinatura(plano.id, { token: token(OUTRO_CLIENTE) });
    assert.equal(r.status, 201, 'o impedimento é por cliente, não por plano');
  });

  test('data fora de AAAA-MM-DD é 400 com a mensagem do formato', async () => {
    const plano = await planoCriado();
    const r = await s.post('/assinaturas', {
      ...doCliente,
      corpo: { idPlano: plano.id, comecaEm: '01/01/2027', terminaEm: emDias(30) },
    });
    assert.equal(r.status, 400);
    assert.ok(r.json.detalhes.some((d) => /AAAA-MM-DD/.test(d.message)));
  });
});

describe('ciclo de vida da assinatura', () => {
  test('confirmar pagamento de assinatura inexistente é 404', async () => {
    const r = await s.post(`/assinaturas/${INEXISTENTE}/confirmar-pagamento`, doCliente);
    assert.equal(r.status, 404);
  });

  test('cancelar é idempotente: duas vezes, 200 nas duas', async () => {
    // Cancelamento é pedido para chegar a um estado, não operação que
    // precise acontecer uma vez só. Quem clicou duas vezes não merece
    // erro — e a segunda chamada devolve a mesma linha.
    const plano = await planoCriado();
    const a = (await novaAssinatura(plano.id)).json;
    const primeira = await s.post(`/assinaturas/${a.id}/cancelar`, doCliente);
    assert.equal(primeira.status, 200);
    assert.equal(primeira.json.status, 'cancelada');

    const segunda = await s.post(`/assinaturas/${a.id}/cancelar`, doCliente);
    assert.equal(segunda.status, 200);
    assert.equal(segunda.json.status, 'cancelada');
  });

  test('cancelar publica assinatura_encerrada UMA vez', async () => {
    // O tópico `assinatura_encerrada` existe na infraestrutura e o
    // publicador está ligado nele; antes desta correção nada no código
    // gravava o evento. O segundo clique não pode gerar um segundo
    // aviso.
    const plano = await planoCriado();
    const a = (await novaAssinatura(plano.id)).json;
    await s.post(`/assinaturas/${a.id}/cancelar`, doCliente);
    await s.post(`/assinaturas/${a.id}/cancelar`, doCliente);

    const { rows } = await pool.query(
      "SELECT payload FROM outbox WHERE tipo_evento = 'assinatura_encerrada' AND id_agregado = $1",
      [a.id],
    );
    assert.equal(rows.length, 1, 'cancelar de novo não pode notificar de novo');
    assert.equal(rows[0].payload.id_assinatura, a.id);
  });

  test('cancelar o que não existe é 404', async () => {
    const r = await s.post(`/assinaturas/${INEXISTENTE}/cancelar`, doCliente);
    assert.equal(r.status, 404);
    assert.equal(r.json.codigo, 'nao_encontrada');
  });

  test('cancelar sem token é 401', async () => {
    const plano = await planoCriado();
    const a = (await novaAssinatura(plano.id)).json;
    assert.equal((await s.post(`/assinaturas/${a.id}/cancelar`, {})).status, 401);
  });
});

describe('GET /barbearias/:id/minha-assinatura', () => {
  test('exige sessão', async () => {
    assert.equal((await s.get(`/barbearias/${BARBEARIA}/minha-assinatura`)).status, 401);
  });

  test('sem assinatura é 404 com código próprio', async () => {
    const r = await s.get(`/barbearias/${BARBEARIA}/minha-assinatura`, doCliente);
    assert.equal(r.status, 404);
    assert.equal(r.json.codigo, 'sem_assinatura');
  });

  test('com assinatura devolve ela e o uso do ciclo', async () => {
    const plano = await planoCriado();
    await novaAssinatura(plano.id);
    const r = await s.get(`/barbearias/${BARBEARIA}/minha-assinatura`, doCliente);
    assert.equal(r.status, 200);
    assert.ok(r.json.assinatura.id);
    assert.ok(r.json.uso !== undefined, 'a tela mostra quantos cortes restam no ciclo');
  });
});
