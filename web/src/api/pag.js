/**
 * Cliente HTTP para o serviço PAG.
 */

import axios from 'axios';

const cliente = axios.create({ baseURL: '/pag' });

/**
 * Histórico de pagamentos de uma barbearia.
 * GET /pag/barbearias/:id/pagamentos
 */
export async function buscarPagamentos(idBarbearia, token, limite = 50) {
  const { data } = await cliente.get(`/barbearias/${idBarbearia}/pagamentos`, {
    params: { limite },
    headers: { Authorization: `Bearer ${token}` },
  });
  return data;
}
