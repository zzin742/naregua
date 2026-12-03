/**
 * O que estes testes travam.
 *
 * O defeito original não foi de lógica: era um default. `outbox.js` e
 * `consumidor.js` mandavam o cliente para `http://localhost:4566`
 * sempre que `AWS_ENDPOINT` faltasse. Em desenvolvimento isso acerta;
 * dentro do ECS, onde `AWS_ENDPOINT` não existe nem deve existir, o
 * serviço passou a falar com `127.0.0.1:4566` dentro do próprio
 * contêiner — `ECONNREFUSED` a cada dois segundos, com a fila de
 * verdade na variável de ambiente ao lado.
 *
 * Nenhum teste pegava isso porque todos passavam um cliente falso. O
 * caminho sem cliente injetado — o que roda em produção — não tinha
 * cobertura nenhuma.
 */

import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import { configuracaoAws } from '../src/aws.js';

describe('configuracaoAws', () => {
  test('sem AWS_ENDPOINT não inventa endpoint nem credencial', () => {
    const c = configuracaoAws({ AWS_REGION: 'us-east-1' });
    assert.equal(c.region, 'us-east-1');
    assert.equal(c.endpoint, undefined,
      'endpoint preenchido faria o SDK ignorar o endereço regional da AWS');
    assert.equal(c.credentials, undefined,
      'credencial preenchida impediria o SDK de usar o papel da tarefa no ECS');
  });

  test('com AWS_ENDPOINT usa o endereço pedido', () => {
    const c = configuracaoAws({ AWS_ENDPOINT: 'http://localhost:4566' });
    assert.equal(c.endpoint, 'http://localhost:4566');
    assert.equal(c.credentials.accessKeyId, 'test');
    assert.equal(c.credentials.secretAccessKey, 'test');
  });

  test('credencial de verdade no ambiente vence a do LocalStack', () => {
    const c = configuracaoAws({
      AWS_ENDPOINT: 'http://localstack:4566',
      AWS_ACCESS_KEY_ID: 'AKIAEXEMPLO',
      AWS_SECRET_ACCESS_KEY: 'segredo',
    });
    assert.equal(c.credentials.accessKeyId, 'AKIAEXEMPLO');
    assert.equal(c.credentials.secretAccessKey, 'segredo');
  });

  test('região padrão é us-east-1, que é onde o ambiente dev vive', () => {
    assert.equal(configuracaoAws({}).region, 'us-east-1');
    assert.equal(configuracaoAws({ AWS_REGION: 'sa-east-1' }).region, 'sa-east-1');
  });

  test('AWS_ENDPOINT vazio conta como ausente', () => {
    // Variável declarada sem valor numa task definition chega como "".
    // Tratar isso como "quero LocalStack" devolveria o bug original.
    const c = configuracaoAws({ AWS_ENDPOINT: '' });
    assert.equal(c.endpoint, undefined);
    assert.equal(c.credentials, undefined);
  });
});
