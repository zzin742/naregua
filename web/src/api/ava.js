/**
 * Cliente HTTP para o serviço AVA.
 * Todas as chamadas passam pelo proxy do Vite (porta 5173 → 3000).
 */

import axios from 'axios';

const cliente = axios.create({ baseURL: '/ava' });

/**
 * Avaliações públicas de uma barbearia.
 * GET /ava/barbearias/:id/avaliacoes
 */
export async function buscarAvaliacoes(idBarbearia, limite = 20) {
  const { data } = await cliente.get(`/barbearias/${idBarbearia}/avaliacoes`, {
    params: { limite },
  });
  return data;
}

/**
 * Registra uma avaliação.
 * POST /ava/avaliacoes
 * Exige token no header Authorization.
 */
export async function registrarAvaliacao({ idAgendamento, nota, texto, token }) {
  const { data } = await cliente.post(
    '/avaliacoes',
    { idAgendamento, nota, texto },
    { headers: { Authorization: `Bearer ${token}` } },
  );
  return data;
}
