/**
 * De onde a tela tira barbearia, barbeiros e serviços.
 *
 * São duas fontes, nesta ordem:
 *
 * 1. `public/catalogo-semeado.json`, escrito pelo semeador. É o único
 *    lugar que guarda QUAL barbearia demonstrar, a conta de teste e o
 *    dia sugerido — nada disso é descobrível por uma tela que acabou de
 *    abrir, porque não existe rota de "me dê uma barbearia qualquer".
 * 2. O CAT, para barbeiros e serviços. Quando responde, ele vence: é o
 *    dono desses dados, e o arquivo é um retrato do momento da
 *    semeadura. Editar um preço no CAT e ver a tela continuar mostrando
 *    o preço velho é o tipo de incoerência que a banca pega.
 *
 * O CAT fora do ar não derruba a tela: cai no retrato e diz isso na
 * interface, em vez de mostrar dado velho como se fosse atual.
 *
 * O CAT devolve linha de banco — `duracao_min`, `preco_centavos` — e
 * aceita camelCase na entrada. A assimetria é real e está registrada na
 * ADR; aqui ela é absorvida num ponto só, para não espalhar `??` pelas
 * telas.
 */

/** Linha do CAT vira o formato que as telas usam. */
const servicoDoCat = (s) => ({
  id: s.id,
  nome: s.nome,
  duracaoMin: s.duracao_min ?? s.duracaoMin,
  precoCentavos: s.preco_centavos ?? s.precoCentavos,
});

const barbeiroDoCat = (b) => ({
  id: b.id,
  nome: b.nome,
  cadeira: b.cadeira ?? '',
  fazTodos: b.faz_todos ?? b.fazTodos ?? true,
  servicos: b.servicos ?? [],
});

/** Busca que devolve `null` em vez de estourar, para o chamador decidir. */
async function tentar(url) {
  try {
    const r = await fetch(url);
    if (!r.ok) return null;
    const corpo = await r.json();
    return Array.isArray(corpo) && corpo.length > 0 ? corpo : null;
  } catch {
    return null;
  }
}

/**
 * @returns {Promise<null | {
 *   barbearia: object, diaSugerido: string, contaDeDemonstracao: object,
 *   servicos: object[], barbeiros: object[], fonte: 'cat' | 'retrato',
 * }>} `null` quando nem o retrato existe — aí não há o que mostrar.
 */
export async function carregarCatalogo() {
  let retrato = null;
  try {
    const r = await fetch('/catalogo-semeado.json', { cache: 'no-store' });
    if (r.ok) retrato = await r.json();
  } catch { /* o chamador trata o null */ }

  if (!retrato) return null;

  const id = retrato.barbearia.id;
  const [doCatServicos, doCatBarbeiros] = await Promise.all([
    tentar(`/api/cat/barbearias/${id}/servicos`),
    tentar(`/api/cat/barbearias/${id}/barbeiros`),
  ]);

  // Os dois juntos ou nenhum: metade do catálogo vindo de cada fonte
  // deixaria a tela mostrar um barbeiro antigo oferecendo um serviço
  // novo, e a recusa viria só no clique.
  const doCat = doCatServicos !== null && doCatBarbeiros !== null;

  return {
    barbearia: retrato.barbearia,
    diaSugerido: retrato.diaSugerido,
    contaDeDemonstracao: retrato.contaDeDemonstracao,
    servicos: doCat ? doCatServicos.map(servicoDoCat) : retrato.servicos,
    barbeiros: doCat ? doCatBarbeiros.map(barbeiroDoCat) : retrato.barbeiros,
    fonte: doCat ? 'cat' : 'retrato',
  };
}
