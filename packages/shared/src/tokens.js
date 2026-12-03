/**
 * Tokens do sistema: um tipo hoje, e por que o `aud` é conferido mesmo assim.
 *
 * O AUTH emite o token de **sessão** (quem é você). É o único tipo que
 * existe por enquanto; o segundo vem com o painel do barbeiro, quando o
 * BAR souber dizer quem é dono de qual barbearia.
 *
 * Ainda assim todo verificador exige a audiência, e isso não é cerimônia.
 * O grupo já viu a falha num projeto anterior (ver ADR-007): dois tipos de
 * token, assinados com o mesmo segredo e ambos carregando o id em `sub`,
 * ficam intercambiáveis. Um token emitido para um propósito passava no
 * verificador do outro e a operação era aceita com HTTP 201. Exigir a
 * audiência desde o primeiro tipo é o que evita repetir isso: quando o
 * segundo nascer, o verificador já recusa o token do vizinho, em vez de
 * alguém ter de lembrar de endurecer os dois.
 *
 * O que separa os tipos é o `aud`, campo padrão do JWT para exatamente
 * isto: dizer **para quem** o token serve. O `jsonwebtoken` recusa o que
 * não bate.
 *
 * Por que `aud` e não dois segredos: dois segredos protegem mais (o
 * vazamento de um não vale pelo outro), mas obrigam a distribuir e girar
 * duas chaves em todos os serviços. O `aud` resolve a confusão de
 * propósito, que era a falha. A separação de chaves fica anotada como
 * melhoria, não como feito.
 */

import jwt from 'jsonwebtoken';

export const AUDIENCIA_SESSAO = 'naregua:sessao';

export function assinar(conteudo, segredo, { audiencia, expiraEm }) {
  return jwt.sign(conteudo, segredo, { audience: audiencia, expiresIn: expiraEm });
}

/**
 * Confere assinatura **e** audiência.
 *
 * Lança, como o `jwt.verify` lançaria: quem chama já tem um `catch`
 * para token vencido, e token com audiência errada é a mesma classe de
 * problema — esta credencial não serve aqui.
 */
export function verificar(token, segredo, audiencia) {
  return jwt.verify(token, segredo, { audience: audiencia });
}
