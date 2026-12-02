/**
 * Cliente do AUTH.
 *
 * O token de sessão fica no `localStorage` para a tela sobreviver a um
 * F5 na frente da banca. Não é onde se guardaria token num produto —
 * `localStorage` é alcançável por qualquer script da página, e o certo
 * seria cookie `HttpOnly` — mas isso exige o mesmo domínio para a API e
 * para a tela, o que no ambiente local são portas diferentes. A escolha
 * está registrada aqui para ser dita em voz alta, não escondida.
 */

const CHAVE = 'naregua.sessao';

async function pedir(caminho, { metodo = 'GET', corpo, token } = {}) {
  const r = await fetch(`/api/auth${caminho}`, {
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
    throw e;
  }
  return dados;
}

export const criarConta = (dados) => pedir('/contas', { metodo: 'POST', corpo: dados });

export async function entrar({ email, senha }) {
  const sessao = await pedir('/sessoes', { metodo: 'POST', corpo: { email, senha } });
  guardarSessao(sessao);
  return sessao;
}

/** Confere se o token guardado ainda vale. Devolve a conta ou `null`. */
export async function sessaoAtual() {
  const sessao = sessaoGuardada();
  if (!sessao?.token) return null;

  try {
    const conta = await pedir('/eu', { token: sessao.token });
    return { token: sessao.token, conta };
  } catch (e) {
    if (e.status === 401) {
      esquecerSessao();
      return null;
    }
    throw e;        // AUTH fora do ar é outra coisa: não apaga a sessão
  }
}

export function guardarSessao(sessao) {
  try {
    localStorage.setItem(CHAVE, JSON.stringify({ token: sessao.token, conta: sessao.conta }));
  } catch {
    // navegação privada pode recusar: a tela continua funcionando nesta aba
  }
}

export function sessaoGuardada() {
  try {
    return JSON.parse(localStorage.getItem(CHAVE) ?? 'null');
  } catch {
    return null;
  }
}

export function esquecerSessao() {
  try { localStorage.removeItem(CHAVE); } catch { /* idem */ }
}
