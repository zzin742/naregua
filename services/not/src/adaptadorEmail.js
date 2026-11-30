/**
 * Adaptador de envio de e-mail.
 *
 * Por enquanto grava em log — a interface é o contrato. Trocar por
 * SES, SendGrid ou qualquer outro provedor real é substituir só este
 * arquivo: o restante do NOT não precisa mudar.
 *
 * @param {{ para: string, assunto: string, corpo: string }} mensagem
 */
export async function enviarEmail({ para, assunto, corpo }) {
  // Em produção: await ses.send(new SendEmailCommand({ ... }))
  console.log(`[not] e-mail → ${para} | ${assunto} | ${corpo}`);
}
