/**
 * Notificação — núcleo do NOT.
 *
 * Este serviço NUNCA é chamado por HTTP por outro serviço.
 * Ele só consome evento. É o que garante que notificação jamais bloqueie
 * um agendamento: provedor de e-mail fora do ar, e o corte continua
 * marcado.
 *
 * ## Idempotência
 *
 * A entrega de eventos é "ao menos uma vez": o mesmo evento pode chegar
 * duas vezes. O cliente não pode receber o mesmo lembrete duas vezes.
 *
 * A tabela `notificacao` tem UNIQUE (id_evento). A segunda tentativa de
 * gravar com o mesmo id_evento falha com `unique_violation` (23505).
 * Tratamos isso como "já notifiquei" — não como erro.
 *
 * O fluxo é:
 *   1. Gravar `notificacao` com estado `pendente` (dentro da transação).
 *   2. Enviar pelo adaptador.
 *   3. Marcar como `enviado`.
 *
 * Se o processo cair entre 2 e 3, o evento volta da fila e tentamos de
 * novo. O INSERT falha com unique_violation → ignoramos → a mensagem
 * some da fila. O cliente não recebe duas vezes.
 */

import { pool, emTransacao } from './db.js';
import { enviarEmail } from './adaptadorEmail.js';
import { idEventoDerivado } from './idEvento.js';

/**
 * Notifica um destinatário a partir de um evento.
 *
 * `sufixo` distingue os destinatários do mesmo evento (cliente, 
 * barbearia, convite) — vira UUID derivado determinístico, então o
 * mesmo evento reentregado bate na mesma chave e não envia duas vezes.
 */
export async function notificar({ idEvento, sufixo, tipo, destinatario, referencia, assunto, corpo }) {
  const idEventoNotificacao = idEventoDerivado(idEvento, sufixo);

  // Tenta gravar com estado pendente. Se a constraint unique_violation
  // disparar, o evento já foi tratado — retorna sem fazer nada.
  let idNotificacao;
  try {
    const { rows: [row] } = await pool.query(
      `INSERT INTO notificacao (tipo, destinatario, referencia, id_evento, estado)
       VALUES ($1, $2, $3, $4, 'pendente')
       RETURNING id`,
      [tipo, destinatario, referencia, idEventoNotificacao],
    );
    idNotificacao = row.id;
  } catch (e) {
    // 23505 = unique_violation: o id_evento derivado já existe, já foi enviado.
    // Tratar como sucesso: a mensagem pode sair da fila sem repetir o envio.
    if (e.code === '23505') {
      console.log(`[not] já notificado para o evento ${idEvento} (${sufixo}) — ignorando`);
      return { jaEnviada: true };
    }
    throw e;
  }

  // Envia pelo adaptador (log por enquanto; troca por SES sem mudar aqui).
  await enviarEmail({ para: destinatario, assunto, corpo });

  // Marca como enviado. Se cair aqui, na próxima tentativa o INSERT falha
  // com unique_violation e o envio não se repete.
  await pool.query(
    `UPDATE notificacao SET estado = 'enviado', enviada_em = now()
     WHERE id = $1`,
    [idNotificacao],
  );

  return { jaEnviada: false };
}

/**
 * Trata agendamento_criado.
 *
 * Notifica o cliente (confirmação) e a barbearia (aviso de novo horário).
 * Dois destinatários, dois id_evento distintos (sufixo _cli e _bar)
 * para a constraint UNIQUE não barrar o segundo envio.
 */
export async function tratarAgendamentoCriado({ idEvento, corpo }) {
  const { id_agendamento, id_cliente, id_barbearia, dia, comeca_em } = corpo;
  const referencia = `agendamento:${id_agendamento}`;
  const quando = `${dia} às ${comeca_em}`;

  // Confirmação para o cliente.
  await notificar({
    idEvento,
    sufixo: 'cli',
    tipo: 'agendamento_criado_cliente',
    destinatario: id_cliente ?? 'cliente-desconhecido',
    referencia,
    assunto: 'Seu horário está confirmado!',
    corpo: `Olá! Seu atendimento foi marcado para ${quando}. Até lá!`,
  });

  // Aviso para a barbearia.
  await notificar({
    idEvento,
    sufixo: 'bar',
    tipo: 'agendamento_criado_barbearia',
    destinatario: id_barbearia,
    referencia,
    assunto: 'Novo agendamento recebido',
    corpo: `Novo atendimento marcado para ${quando}.`,
  });
}

/**
 * Trata agendamento_cancelado.
 *
 * Avisa o outro lado: se o cliente cancelou, avisa a barbearia; se a
 * barbearia cancelou, avisa o cliente.
 */
export async function tratarAgendamentoCancelado({ idEvento, corpo }) {
  const { id_agendamento, id_cliente, id_barbearia, por } = corpo;
  const referencia = `agendamento:${id_agendamento}`;

  if (por === 'cliente') {
    await notificar({
      idEvento,
      sufixo: 'bar',
      tipo: 'agendamento_cancelado_barbearia',
      destinatario: id_barbearia,
      referencia,
      assunto: 'Agendamento cancelado pelo cliente',
      corpo: 'Um cliente cancelou o atendimento.',
    });
    return;
  }

  // A barbearia cancelou — avisa o cliente.
  await notificar({
    idEvento,
    sufixo: 'cli',
    tipo: 'agendamento_cancelado_cliente',
    destinatario: id_cliente ?? 'cliente-desconhecido',
    referencia,
    assunto: 'Seu agendamento foi cancelado',
    corpo: 'Infelizmente a barbearia precisou cancelar seu horário.',
  });
}

/**
 * Trata atendimento_concluido.
 *
 * Convida o cliente a avaliar.
 */
export async function tratarAtendimentoConcluido({ idEvento, corpo }) {
  const { id_agendamento, id_cliente } = corpo;

  await notificar({
    idEvento,
    sufixo: 'ava',
    tipo: 'convite_avaliacao',
    destinatario: id_cliente ?? 'cliente-desconhecido',
    referencia: `agendamento:${id_agendamento}`,
    assunto: 'Como foi seu atendimento?',
    corpo: 'Seu atendimento foi concluído. Que tal deixar uma avaliação?',
  });
}
