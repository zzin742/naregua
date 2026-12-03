/**
 * O ligador do publicador da outbox.
 *
 * Existe porque o padrão já ficou pela metade uma vez: `criarPublicador`
 * estava escrito e testado, e `grep criarPublicador services/` não achava
 * UMA chamada. Todo serviço gravava o evento na transação e nada tirava
 * da tabela. Nenhum teste de unidade acusa função pronta e não ligada.
 *
 * O que estes testes travam é o contrato do ambiente: o nome da variável
 * é derivado do tipo do evento, e não escolhido à mão em cada serviço.
 * Divergência entre Terraform e código já custou caro aqui (`FILA_*`
 * contra `URL_FILA_*`).
 */

import { test, describe } from 'node:test';
import assert from 'node:assert/strict';

import { ligarPublicador } from '../src/outbox.js';

/** Pool que não fala com banco nenhum: o ligador não deve consultar nada. */
const poolFalso = { query: async () => ({ rows: [] }) };

function capturando(fn) {
  const linhas = { log: [], error: [] };
  const original = { log: console.log, error: console.error };
  console.log = (...a) => linhas.log.push(a.join(' '));
  console.error = (...a) => linhas.error.push(a.join(' '));
  try { return { valor: fn(), linhas }; } finally { Object.assign(console, original); }
}

describe('ligarPublicador', () => {
  test('sem nenhum ARN no ambiente, NÃO liga', () => {
    // O caso do teste, da esteira e da demonstração local. Um publicador
    // errando a cada segundo contra endpoint inexistente enche o log e
    // esconde erro de verdade.
    const { valor, linhas } = capturando(() => ligarPublicador({
      servico: 'agd', pool: poolFalso, eventos: ['agendamento_criado'], ambiente: {},
    }));

    assert.equal(valor, null);
    assert.match(linhas.log.join('\n'), /parado: nenhum ARN_TOPICO/);
    assert.equal(linhas.error.length, 0, 'ausência total não é erro de configuração');
  });

  test('o nome da variável vem do tipo do evento, em maiúsculas', () => {
    const { valor, linhas } = capturando(() => ligarPublicador({
      servico: 'agd',
      pool: poolFalso,
      eventos: ['agendamento_criado'],
      ambiente: { ARN_TOPICO_AGENDAMENTO_CRIADO: 'arn:aws:sns:us-east-1:000000000000:agendamento-criado' },
    }));

    assert.ok(valor, 'tinha ARN: devia ter ligado');
    valor.parar();
    assert.match(linhas.log.join('\n'), /ligado \(agendamento_criado\)/);
  });

  test('ARN de alguns e não de todos reclama ALTO dos que faltam', () => {
    // Metade publicando e metade encalhada é pior que nada, porque parece
    // que está funcionando.
    const { valor, linhas } = capturando(() => ligarPublicador({
      servico: 'agd',
      pool: poolFalso,
      eventos: ['agendamento_criado', 'agendamento_cancelado', 'atendimento_concluido'],
      ambiente: { ARN_TOPICO_AGENDAMENTO_CRIADO: 'arn:aws:sns:us-east-1:000000000000:agendamento-criado' },
    }));

    assert.ok(valor);
    valor.parar();
    const erro = linhas.error.join('\n');
    assert.match(erro, /SEM TÓPICO/);
    assert.match(erro, /agendamento_cancelado/);
    assert.match(erro, /atendimento_concluido/);
    assert.doesNotMatch(erro, /agendamento_criado,/, 'o que tem ARN não entra na reclamação');
  });

  test('variável de outro evento não serve para este', () => {
    const { valor } = capturando(() => ligarPublicador({
      servico: 'ass',
      pool: poolFalso,
      eventos: ['assinatura_criada'],
      ambiente: { ARN_TOPICO_CONTA_CRIADA: 'arn:aws:sns:us-east-1:000000000000:conta-criada' },
    }));

    assert.equal(valor, null, 'ARN de outro evento não pode ligar o publicador');
  });
});
