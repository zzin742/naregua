/**
 * Expediente, bloqueios e o evento `expediente_mudou`.
 *
 * É deste evento que o AGD alimenta `expediente_espelho` e
 * `bloqueio_espelho` (ADR-005). Três propriedades decidem se o espelho
 * fica certo:
 *
 *   1. o evento sai NA MESMA transação da mudança — mudança recusada não
 *      publica, mudança aceita sempre publica;
 *   2. o payload leva o ESTADO INTEIRO do barbeiro, não a diferença —
 *      assim o evento repetido é inofensivo e o perdido é corrigido pelo
 *      próximo;
 *   3. cada evento leva `gerado_em`, crescente na ordem dos commits —
 *      assim o consumidor descarta o que chegar fora de ordem.
 */

import { test, before, beforeEach, after, describe } from 'node:test';
import assert from 'node:assert/strict';

import { pool } from '../src/db.js';
import { tratarMembroAceito } from '../src/membros.js';
import { criarBarbeiro } from '../src/catalogo.js';
import { definirExpediente, bloquear, desbloquear } from '../src/expediente.js';
import { RecusaDeCatalogo } from '../src/erros.js';

const BARBEARIA = '11111111-1111-1111-1111-111111111111';
const DONO = 'aaaaaaaa-1111-1111-1111-111111111111';
const CONTA_DO_ZECA = 'aaaaaaaa-4444-4444-4444-444444444444';
const CONTA_DO_TIAO = 'aaaaaaaa-5555-5555-5555-555555555555';
const ESTRANHO = 'aaaaaaaa-9999-9999-9999-999999999999';

let zeca;
let tiao;

before(async () => { await pool.query('SELECT 1'); });

beforeEach(async () => {
  await pool.query('TRUNCATE servico, barbeiro, membro_espelho, outbox CASCADE');
  await tratarMembroAceito({
    idEvento: null,
    corpo: {
      id_membro: 'ffffffff-0000-0000-0000-000000000001', id_barbearia: BARBEARIA,
      id_conta: DONO, papel: 'dono', aceito_em: new Date().toISOString(),
    },
  });
  zeca = await criarBarbeiro(DONO, { idBarbearia: BARBEARIA, nome: 'Zeca', idConta: CONTA_DO_ZECA });
  tiao = await criarBarbeiro(DONO, { idBarbearia: BARBEARIA, nome: 'Tião', idConta: CONTA_DO_TIAO });
});

after(async () => { await pool.end(); });

const SEMANA = [
  { diaDaSemana: 2, comecaEm: '09:00', terminaEm: '12:00' },
  { diaDaSemana: 2, comecaEm: '13:00', terminaEm: '18:00' },
];

/** Bloqueio bem no futuro, para o teste não vencer com o tempo. */
const periodo = (de, ate, motivo = 'almoço') => ({
  comecaEm: `2027-03-09T${de}:00-03:00`, terminaEm: `2027-03-09T${ate}:00-03:00`, motivo,
});

const eventos = async (idBarbeiro) => (await pool.query(
  `SELECT payload FROM outbox
    WHERE tipo_evento = 'expediente_mudou' AND id_agregado = $1
    ORDER BY criado_em`,
  [idBarbeiro],
)).rows.map((r) => r.payload);

async function recusa(promessa, codigo) {
  await assert.rejects(promessa, (e) => {
    assert.ok(e instanceof RecusaDeCatalogo, `recusa inesperada: ${e.code ?? ''} ${e.message}`);
    assert.equal(e.codigo, codigo);
    return true;
  });
}

describe('expediente', () => {
  test('definir publica expediente_mudou com a semana inteira', async () => {
    await definirExpediente(DONO, zeca.id, SEMANA);
    const [ev] = await eventos(zeca.id);
    assert.equal(ev.id_barbeiro, zeca.id);
    assert.equal(ev.id_barbearia, BARBEARIA);
    assert.deepEqual(ev.expediente, [
      { dia_da_semana: 2, comeca_em: '09:00:00', termina_em: '12:00:00' },
      { dia_da_semana: 2, comeca_em: '13:00:00', termina_em: '18:00:00' },
    ]);
    assert.deepEqual(ev.bloqueios, []);
    assert.ok(!Number.isNaN(Date.parse(ev.gerado_em)), 'gerado_em ausente ou ilegível');
  });

  test('substitui, não acumula: a faixa apagada some do evento', async () => {
    await definirExpediente(DONO, zeca.id, SEMANA);
    await definirExpediente(DONO, zeca.id, [{ diaDaSemana: 3, comecaEm: '10:00', terminaEm: '16:00' }]);
    const evs = await eventos(zeca.id);
    assert.equal(evs.length, 2);
    assert.deepEqual(evs[1].expediente.map((e) => e.dia_da_semana), [3]);
  });

  test('faixas sobrepostas no mesmo dia são recusadas, e nada é publicado', async () => {
    await recusa(definirExpediente(DONO, zeca.id, [
      { diaDaSemana: 2, comecaEm: '09:00', terminaEm: '13:00' },
      { diaDaSemana: 2, comecaEm: '12:00', terminaEm: '18:00' },
    ]), 'faixas_sobrepostas');
    assert.equal((await eventos(zeca.id)).length, 0);
  });

  test('terminar antes de começar é recusado, e nada é publicado', async () => {
    await recusa(definirExpediente(DONO, zeca.id, [
      { diaDaSemana: 2, comecaEm: '18:00', terminaEm: '09:00' },
    ]), 'faixa_invalida');
    assert.equal((await eventos(zeca.id)).length, 0);
  });

  test('o próprio barbeiro define o seu expediente', async () => {
    await definirExpediente(CONTA_DO_ZECA, zeca.id, SEMANA);
    assert.equal((await eventos(zeca.id)).length, 1);
  });

  test('um barbeiro não mexe no expediente do outro', async () => {
    await recusa(definirExpediente(CONTA_DO_TIAO, zeca.id, SEMANA), 'sem_permissao');
  });

  test('estranho não mexe', async () => {
    await recusa(definirExpediente(ESTRANHO, zeca.id, SEMANA), 'sem_permissao');
  });

  test('barbeiro que não existe é nao_encontrado', async () => {
    await recusa(definirExpediente(DONO, 'bbbbbbbb-0000-0000-0000-000000000000', SEMANA), 'nao_encontrado');
  });
});

describe('bloqueios', () => {
  test('bloquear publica o estado inteiro: expediente junto com o bloqueio', async () => {
    await definirExpediente(DONO, zeca.id, SEMANA);
    const b = await bloquear(DONO, zeca.id, periodo('12:00', '13:00'));
    const evs = await eventos(zeca.id);
    const ultimo = evs.at(-1);
    assert.equal(ultimo.expediente.length, 2, 'o evento de bloqueio perdeu o expediente');
    assert.equal(ultimo.bloqueios.length, 1);
    assert.equal(ultimo.bloqueios[0].id, b.id);
    assert.equal(ultimo.bloqueios[0].motivo, 'almoço');
    assert.equal(Date.parse(ultimo.bloqueios[0].comeca_em), Date.parse('2027-03-09T15:00:00Z'));
  });

  test('bloqueios sobrepostos: 23P01 vira bloqueio_sobreposto com o motivo do outro', async () => {
    await bloquear(DONO, zeca.id, periodo('12:00', '13:00', 'almoço'));
    await assert.rejects(bloquear(DONO, zeca.id, periodo('12:30', '14:00', 'médico')), (e) => {
      assert.ok(e instanceof RecusaDeCatalogo, `recusa inesperada: ${e.code ?? ''} ${e.message}`);
      assert.equal(e.codigo, 'bloqueio_sobreposto');
      assert.match(e.message, /almoço/);
      return true;
    });
  });

  test('bloqueio recusado não publica evento', async () => {
    await bloquear(DONO, zeca.id, periodo('12:00', '13:00'));
    await bloquear(DONO, zeca.id, periodo('12:30', '14:00')).catch(() => {});
    assert.equal((await eventos(zeca.id)).length, 1);
  });

  test('bloqueio encostado é aceito: 13h começa onde o outro terminou', async () => {
    await bloquear(DONO, zeca.id, periodo('12:00', '13:00'));
    const b = await bloquear(DONO, zeca.id, periodo('13:00', '14:00'));
    assert.ok(b.id);
  });

  test('o mesmo período em outro barbeiro é aceito', async () => {
    await bloquear(DONO, zeca.id, periodo('12:00', '13:00'));
    const b = await bloquear(DONO, tiao.id, periodo('12:00', '13:00'));
    assert.ok(b.id);
  });

  test('desbloquear apaga e publica o estado sem ele', async () => {
    const b = await bloquear(DONO, zeca.id, periodo('12:00', '13:00'));
    await desbloquear(DONO, b.id);
    const evs = await eventos(zeca.id);
    assert.equal(evs.length, 2);
    assert.deepEqual(evs[1].bloqueios, []);
  });

  test('desbloquear o que não existe é nao_encontrado', async () => {
    await recusa(desbloquear(DONO, 'bbbbbbbb-0000-0000-0000-000000000000'), 'nao_encontrado');
  });

  test('um barbeiro não desbloqueia a agenda do outro', async () => {
    const b = await bloquear(DONO, zeca.id, periodo('12:00', '13:00'));
    await recusa(desbloquear(CONTA_DO_TIAO, b.id), 'sem_permissao');
  });
});

describe('ordem dos eventos', () => {
  test('gerado_em cresce a cada mudança, mesmo em sequência rápida', async () => {
    await definirExpediente(DONO, zeca.id, SEMANA);
    await bloquear(DONO, zeca.id, periodo('12:00', '13:00'));
    await bloquear(DONO, zeca.id, periodo('15:00', '16:00'));
    const g = (await eventos(zeca.id)).map((e) => Date.parse(e.gerado_em));
    assert.equal(g.length, 3);
    assert.ok(g[0] < g[1] && g[1] < g[2], `gerado_em fora de ordem: ${g}`);
  });

  test('gerado_em leva microssegundos: duas mudanças no mesmo milissegundo não empatam', async () => {
    // A trava enfileira as mudanças, e duas podem gravar no mesmo
    // milissegundo. Truncado em milissegundos (o que um Date do
    // JavaScript faz), o gerado_em empataria, e um consumidor que
    // descarta o "não mais novo" jogaria fora o evento mais recente.
    //
    // Não dá para exigir seis casas decimais no texto: o Postgres
    // imprime o timestamptz SEM os zeros à direita, então o microssegundo
    // 925470 sai como `.92547` e 925000 sai como `.925`. A primeira
    // versão deste teste exigia `\d{6}` e reprovava a CI uma vez a cada
    // dez execuções, por um valor perfeitamente correto.
    //
    // O que importa não é a forma do texto, é a precisão guardada. Então
    // pergunta ao banco: sobra alguma coisa depois do milissegundo?
    await definirExpediente(DONO, zeca.id, SEMANA);
    await bloquear(DONO, zeca.id, periodo('12:00', '13:00'));
    await bloquear(DONO, zeca.id, periodo('15:00', '16:00'));
    await bloquear(DONO, zeca.id, periodo('17:00', '18:00'));

    const evs = await eventos(zeca.id);
    assert.ok(evs.length >= 4, `esperava ao menos 4 eventos, vieram ${evs.length}`);

    // Nenhum empate: é a consequência que o consumidor depende.
    const textos = evs.map((e) => e.gerado_em);
    assert.equal(new Set(textos).size, textos.length, `gerado_em repetido: ${textos}`);

    // E ao menos um com resto abaixo do milissegundo, o que prova que a
    // precisão guardada é de microssegundo e não de milissegundo. Cair
    // num milissegundo exato é 1 em 1000; nos quatro ao mesmo tempo,
    // 1 em 10^12.
    // O `gerado_em` mora dentro do payload, não é coluna da outbox. O
    // cast devolve a precisão guardada sem depender de como o texto foi
    // impresso, que é justamente o que enganava a versão antiga.
    const { rows } = await pool.query(
      `SELECT count(*) FILTER (
         WHERE (payload->>'gerado_em')::timestamptz
             <> date_trunc('milliseconds', (payload->>'gerado_em')::timestamptz)
       ) AS com_resto
         FROM outbox
        WHERE tipo_evento = 'expediente_mudou'
          AND payload->>'id_barbeiro' = $1`,
      [zeca.id],
    );
    assert.ok(
      Number(rows[0].com_resto) > 0,
      'todo gerado_em caiu em milissegundo exato: a precisão guardada é de milissegundo',
    );
  });

  test('gerado_em é o instante em que o estado foi lido, e não o início da transação', async () => {
    // Uma outra transação segura a linha do barbeiro. O bloqueio começa,
    // fica esperando a trava, e só lê o estado depois que ela é solta.
    // Se o gerado_em viesse de `now()`, ele marcaria o início da espera —
    // ANTES de uma mudança que já foi gravada — e o consumidor
    // descartaria como velho o evento mais recente.
    const segurando = await pool.connect();
    let soltouEm;
    try {
      await segurando.query('BEGIN');
      await segurando.query('SELECT 1 FROM barbeiro WHERE id = $1 FOR UPDATE', [zeca.id]);
      const pendente = bloquear(DONO, zeca.id, periodo('12:00', '13:00'));
      await new Promise((r) => setTimeout(r, 300));
      ({ rows: [{ t: soltouEm }] } = await segurando.query('SELECT clock_timestamp() AS t'));
      await segurando.query('COMMIT');
      await pendente;
    } finally {
      segurando.release();
    }
    const [ev] = await eventos(zeca.id);
    assert.ok(Date.parse(ev.gerado_em) >= soltouEm.getTime(),
      `gerado_em ${ev.gerado_em} é anterior à liberação da trava ${soltouEm.toISOString()}`);
  });

  test('mudanças SIMULTÂNEAS no mesmo barbeiro: o último evento tem o estado final inteiro', async () => {
    // Sem a trava na linha do barbeiro, duas transações leriam cada uma o
    // estado sem a mudança da outra, e o evento com maior gerado_em
    // perderia um bloqueio — o espelho do AGD ficaria errado até a
    // próxima mudança.
    await Promise.all([
      bloquear(DONO, zeca.id, periodo('08:00', '09:00', 'a')),
      bloquear(DONO, zeca.id, periodo('10:00', '11:00', 'b')),
      bloquear(DONO, zeca.id, periodo('12:00', '13:00', 'c')),
      bloquear(DONO, zeca.id, periodo('14:00', '15:00', 'd')),
    ]);
    const evs = await eventos(zeca.id);
    const ultimo = evs.reduce((a, b) => (Date.parse(a.gerado_em) > Date.parse(b.gerado_em) ? a : b));
    assert.deepEqual(ultimo.bloqueios.map((b) => b.motivo).sort(), ['a', 'b', 'c', 'd']);
  });
});
