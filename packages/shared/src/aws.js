/**
 * Como os clientes da AWS são construídos.
 *
 * Existe porque o padrão anterior — espalhado em `outbox.js` e
 * `consumidor.js` — era apontar para o LocalStack sempre que
 * `AWS_ENDPOINT` não estivesse no ambiente:
 *
 *     endpoint: process.env.AWS_ENDPOINT ?? 'http://localhost:4566',
 *     credentials: { accessKeyId: 'test', secretAccessKey: 'test' },
 *
 * Na máquina do desenvolvedor isso acerta. Dentro do ECS, não: lá
 * `AWS_ENDPOINT` não existe (nem deve), e o serviço ficava tentando
 * falar com `127.0.0.1:4566` dentro do próprio contêiner. O sintoma foi
 * `consumidor: connect ECONNREFUSED 127.0.0.1:4566` repetido a cada dois
 * segundos, com o SQS de verdade na variável `URL_FILA_*` ao lado, sem
 * ninguém lendo dele. A barbearia era criada, o evento ia para a outbox,
 * e o espelho do outro serviço nunca enchia.
 *
 * A inversão é a correção: o endereço falso só aparece quando alguém
 * pede por ele. Sem `AWS_ENDPOINT`, o SDK resolve sozinho o endpoint
 * regional e a credencial — no ECS, a do papel da tarefa.
 */

/**
 * Configuração de cliente AWS para o ambiente em que o processo roda.
 *
 * @param {NodeJS.ProcessEnv} [ambiente]
 * @returns {{region: string, endpoint?: string, credentials?: object}}
 */
export function configuracaoAws(ambiente = process.env) {
  const regiao = ambiente.AWS_REGION ?? 'us-east-1';
  const endpoint = ambiente.AWS_ENDPOINT;

  if (!endpoint) return { region: regiao };

  // LocalStack aceita qualquer credencial, mas o SDK recusa assinar sem
  // uma. `test/test` é a convenção do próprio LocalStack.
  return {
    region: regiao,
    endpoint,
    credentials: {
      accessKeyId: ambiente.AWS_ACCESS_KEY_ID ?? 'test',
      secretAccessKey: ambiente.AWS_SECRET_ACCESS_KEY ?? 'test',
    },
  };
}
