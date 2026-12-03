/**
 * Página da barbearia: avaliações do Na Régua + Google Places.
 *
 * O design e as imagens do projeto antigo (apps/cliente) são
 * reaproveitados: o que muda é de onde vêm os dados — antes Supabase,
 * agora os nossos serviços por HTTP.
 */

import { buscarAvaliacoes } from './api/ava.js';
import { buscarAvaliacoesGoogle } from './api/google.js';

export async function montarBarbearia(idBarbearia) {
  const app = document.querySelector('#app');
  app.innerHTML = '<h1>Carregando avaliações…</h1>';

  const [nossas, google] = await Promise.allSettled([
    buscarAvaliacoes(idBarbearia),
    buscarAvaliacoesGoogle(idBarbearia),
  ]);

  const avaliacoesNossas = nossas.status === 'fulfilled'
    ? nossas.value
    : { media: null, total: 0, avaliacoes: [], erro: 'Não foi possível carregar' };

  const avaliacoesGoogle = google.status === 'fulfilled'
    ? google.value
    : { media: null, total: 0, avaliacoes: [], erro: 'Avaliações do Google indisponíveis' };

  app.innerHTML = `
    <h1>Barbearia</h1>

    <section>
      <h2>Avaliações no Na Régua</h2>
      ${avaliacoesNossas.erro ? `<p>${avaliacoesNossas.erro}</p>` : `
        <p><strong>${avaliacoesNossas.media ?? '—'}</strong> · ${avaliacoesNossas.total} avaliações</p>
        <ul>
          ${avaliacoesNossas.avaliacoes.map((a) => `
            <li>
              <span>${'★'.repeat(a.nota)}${'☆'.repeat(5 - a.nota)}</span>
              <p>${a.texto ?? ''}</p>
            </li>
          `).join('')}
        </ul>
      `}
    </section>

    <section>
      <h2>Avaliações no Google</h2>
      ${avaliacoesGoogle.erro ? `<p>${avaliacoesGoogle.erro}</p>` : `
        <p><strong>${avaliacoesGoogle.media ?? '—'}</strong> · ${avaliacoesGoogle.total} avaliações</p>
        <ul>
          ${avaliacoesGoogle.avaliacoes.map((a) => `
            <li>
              <span>${'★'.repeat(a.nota)}${'☆'.repeat(5 - a.nota)}</span>
              <p>${a.texto ?? ''}</p>
            </li>
          `).join('')}
        </ul>
      `}
    </section>
  `;
}
