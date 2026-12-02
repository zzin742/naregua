/**
 * Cliente do AGD — o serviço do núcleo.
 *
 * As recusas deste serviço têm código próprio, e a tela mostra o motivo
 * em português em vez de "erro 409". `horario_ocupado` é recusa de
 * negócio e é definitiva; `servico_ocupado` é 503 e significa
 * congestionamento — aí tentar de novo adianta, e é o que a mensagem
 * diz ao cliente.
 */

const MOTIVO = {
  horario_ocupado: 'Esse horário acabou de ser pego por outra pessoa',
  fora_do_expediente: 'O barbeiro não atende nesse horário',
  barbeiro_bloqueado: 'O barbeiro tem um compromisso nesse horário',
  no_passado: 'Esse horário já passou',
  servico_ocupado: 'Muita gente disputando agora. Tente outra vez em instantes',
  nao_e_seu: 'Esse agendamento não é seu',
  nao_encontrado: 'Agendamento não encontrado',
  nao_autenticado: 'Entre na sua conta para continuar',
};

/** Traduz a recusa do serviço. Mantém a mensagem do servidor como reserva. */
export function motivoLegivel(erro) {
  return MOTIVO[erro.codigo] ?? erro.message ?? 'Não deu para concluir';
}

async function pedir(caminho, { metodo = 'GET', corpo, token } = {}) {
  const r = await fetch(`/api/agd${caminho}`, {
    method: metodo,
    headers: {
      'Content-Type': 'application/json',
      ...(token ? { Authorization: `Bearer ${token}` } : {}),
    },
    body: corpo ? JSON.stringify(corpo) : undefined,
  });

  const dados = await r.json().catch(() => ({}));
  if (!r.ok) {
    const e = new Error(dados.mensagem ?? `falha ${r.status}`);
    e.codigo = dados.codigo;
    e.status = r.status;
    e.detalhes = dados.detalhes;
    throw e;
  }
  return dados;
}

/** Horários em que o serviço cabe. Rota pública: não exige sessão. */
export const horariosLivres = (idBarbeiro, dia, duracaoMin) =>
  pedir(`/barbeiros/${idBarbeiro}/livres?dia=${dia}&duracaoMin=${duracaoMin}`);

export const agendar = (pedido, token) =>
  pedir('/agendamentos', { metodo: 'POST', corpo: pedido, token });

export const meusAgendamentos = (token) =>
  pedir('/meus-agendamentos', { token });

export const cancelar = (id, token) =>
  pedir(`/agendamentos/${id}/cancelar`, { metodo: 'POST', corpo: { por: 'cliente' }, token });

export const saude = () => pedir('/saude');
