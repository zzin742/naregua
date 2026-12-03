import { SNSClient, PublishCommand } from '@aws-sdk/client-sns';
import { configuracaoAws } from './aws.js';

/**
 * Publicador da outbox, reusado por AUTH, BAR, CAT, AGD e ASS.
 *
 * O que ele garante — e o que **não** garante:
 *
 * - **RNF-005, do commit até a publicação:** o evento foi gravado na mesma
 *   transação do dado de domínio. Se o processo cair antes de publicar, a
 *   linha continua com `publicado_em` nulo e sai na próxima rodada.
 * - **Entrega ao menos uma vez, nunca exatamente uma.** Se a publicação
 *   funcionar e a marcação falhar, o evento sai de novo. O consumidor
 *   precisa deduplicar pelo `id_evento`, que é a PK da outbox.
 * - **RNF-006, da publicação até o consumo, não é problema daqui.** Depois
 *   que o SNS confirma, este código considera entregue. Quem segura dali em
 *   diante é a fila na camada persistente (ADR-010).
 */
export function criarPublicador({ pool, topicos, cliente, lote = 50 }) {
  // Sem AWS_ENDPOINT o SDK resolve endpoint e credencial sozinho — no
  // ECS, pelo papel da tarefa. Ver `configuracaoAws` para o porquê.
  const sns = cliente ?? new SNSClient(configuracaoAws());

  /** Publica os pendentes. Devolve o que saiu e o que falhou. */
  async function publicarPendentes() {
    const { rows: pendentes } = await pool.query(
      `SELECT id, agregado, id_agregado, tipo_evento, payload, pendente_desde
         FROM outbox
        WHERE publicado_em IS NULL
        ORDER BY criado_em
        LIMIT $1`,
      [lote],
    );

    const publicados = [];
    const falhas = [];

    for (const evento of pendentes) {
      const arn = topicos[evento.tipo_evento];
      if (!arn) {
        // tipo de evento sem tópico é erro de configuração, não de dado:
        // falhar alto é melhor que publicar no lugar errado em silêncio
        falhas.push({ id: evento.id, motivo: `sem tópico para "${evento.tipo_evento}"` });
        continue;
      }

      try {
        await sns.send(new PublishCommand({
          TopicArn: arn,
          Message: JSON.stringify(evento.payload),
          MessageAttributes: {
            // o consumidor deduplica por este id; é a PK da outbox
            id_evento: { DataType: 'String', StringValue: evento.id },
            tipo_evento: { DataType: 'String', StringValue: evento.tipo_evento },
            // marca o início da pendência, para o painel medir a idade real
            // em vez da métrica da DLQ, que conta da transferência
            pendente_desde: { DataType: 'String', StringValue: evento.pendente_desde.toISOString() },
          },
        }));
      } catch (e) {
        falhas.push({ id: evento.id, motivo: e.message });
        continue;    // fica pendente e sai na próxima rodada
      }

      // Se cair ENTRE o publish e este UPDATE, o evento sai de novo na
      // próxima rodada. É o lado "ao menos uma vez" do contrato, e é por
      // isso que o consumidor tem de ser idempotente.
      await pool.query('UPDATE outbox SET publicado_em = now() WHERE id = $1', [evento.id]);
      publicados.push(evento.id);
    }

    return { publicados, falhas, pendentesLidos: pendentes.length };
  }

  let timer = null;
  return {
    publicarPendentes,
    iniciar(intervaloMs = 1000) {
      if (timer) return;
      timer = setInterval(() => {
        publicarPendentes().catch((e) => console.error('publicador da outbox:', e.message));
      }, intervaloMs);
      timer.unref?.();
    },
    parar() { clearInterval(timer); timer = null; },
  };
}

/**
 * Idade da pendência mais antiga, em segundos.
 *
 * Alimenta o painel do RNF-018: a idade é medida de `pendente_desde`, que
 * o evento carrega desde a outbox, e não da métrica da DLQ — lá o relógio
 * reinicia na transferência (arquitetura, §3.4).
 */
export async function idadeDaPendenciaMaisAntiga(pool) {
  const { rows } = await pool.query(
    `SELECT EXTRACT(EPOCH FROM (now() - MIN(pendente_desde)))::int AS segundos
       FROM outbox WHERE publicado_em IS NULL`,
  );
  return rows[0].segundos ?? 0;
}

/**
 * Liga o publicador da outbox a partir do ambiente.
 *
 * Cada serviço que grava na outbox precisa de um processo tirando as
 * linhas de lá. Sem isto o padrão fica pela metade: o evento é gravado na
 * mesma transação, certinho, e **nada o publica** — a tabela cresce, o
 * painel do RNF-018 sobe para sempre e nenhum consumidor recebe nada.
 *
 * O ARN de cada tópico vem de `ARN_TOPICO_<TIPO_DO_EVENTO>`, em
 * maiúsculas. `conta_criada` lê `ARN_TOPICO_CONTA_CRIADA`. O nome é
 * derivado do tipo do evento, e não escolhido à mão em cada serviço, para
 * o Terraform e o código não divergirem sem ninguém notar — foi o que já
 * aconteceu com `FILA_*` contra `URL_FILA_*`.
 *
 * **Sem nenhuma variável, não liga, e avisa numa linha.** É o caso do
 * teste, da esteira e da demonstração local sem LocalStack: subir um
 * publicador que erra a cada segundo contra um endpoint inexistente
 * enche o log e esconde erro de verdade. Com ao menos uma presente,
 * qualquer uma que falte é erro de configuração e o publicador reclama
 * daquele evento ao encontrá-lo.
 *
 * @param servico nome do serviço, só para a mensagem de log
 * @param eventos tipos de evento que este serviço publica
 * @returns o publicador já iniciado, ou `null` se não havia ARN nenhum
 */
export function ligarPublicador({ servico, pool, eventos, intervaloMs = 1000, ambiente = process.env }) {
  const topicos = {};
  for (const evento of eventos) {
    const arn = ambiente[`ARN_TOPICO_${evento.toUpperCase()}`];
    if (arn) topicos[evento] = arn;
  }

  const faltando = eventos.filter((e) => !topicos[e]);

  if (Object.keys(topicos).length === 0) {
    console.log(`[${servico}] publicador da outbox parado: nenhum ARN_TOPICO_* no ambiente`);
    return null;
  }

  if (faltando.length > 0) {
    // Alto de propósito: metade dos eventos publicando e metade encalhada
    // é pior que nenhum, porque parece que está funcionando.
    console.error(
      `[${servico}] publicador da outbox SEM TÓPICO para: ${faltando.join(', ')} — esses eventos vão ficar pendentes`,
    );
  }

  const publicador = criarPublicador({ pool, topicos });
  publicador.iniciar(intervaloMs);
  console.log(`[${servico}] publicador da outbox ligado (${Object.keys(topicos).join(', ')})`);
  return publicador;
}
