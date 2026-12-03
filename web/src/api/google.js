/**
 * Cliente HTTP para o Google Places.
 *
 * A API externa exigida pelo termo de aceite — não opcional. A barbearia
 * tem o campo `id_google_place`, e as avaliações públicas do Google são
 * mostradas junto com as nossas.
 *
 * `id_google_place` e a chave da API vêm por variável de ambiente
 * (VITE_GOOGLE_API_KEY): chave de API nunca vai para o commit.
 */

import axios from 'axios';

const CHAVE = import.meta.env.VITE_GOOGLE_API_KEY ?? '';
const cliente = axios.create({ baseURL: 'https://places.googleapis.com/v1' });

/**
 * Busca avaliações públicas do Google Places.
 *
 * GET /v1/places/{idPlace}?fields=rating,userRatingCount,reviews
 */
export async function buscarAvaliacoesGoogle(idGooglePlace) {
  if (!idGooglePlace) {
    return { media: null, total: 0, avaliacoes: [], erro: 'Barbearia sem vínculo com o Google' };
  }

  const { data } = await cliente.get(`/places/${idGooglePlace}`, {
    headers: {
      'X-Goog-Api-Key': CHAVE,
      'X-Goog-FieldMask': 'rating,userRatingCount,reviews.rating,reviews.text',
    },
  });

  const avaliacoes = (data.reviews ?? []).map((r) => ({
    nota: r.rating ?? 0,
    texto: r.text?.text ?? null,
  }));

  return {
    media: data.rating ?? null,
    total: data.userRatingCount ?? avaliacoes.length,
    avaliacoes,
  };
}
