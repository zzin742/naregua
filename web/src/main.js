/**
 * Entrada da web do Na Régua.
 *
 * Página da barbearia: avaliações do Na Régua + avaliações do Google
 * (Places), lado a lado — o cliente decide com as duas fontes à frente.
 */

import { montarBarbearia } from './barbearia.js';

const id = new URLSearchParams(window.location.search).get('id');
if (!id) {
  document.querySelector('#app').innerHTML =
    '<p>Barbearia não informada. Use <code>?id=UUID</code>.</p>';
} else {
  montarBarbearia(id);
}
