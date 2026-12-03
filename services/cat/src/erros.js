/** Recusa de negócio do catálogo: tem código próprio e vira 4xx, nunca 500. */
export class RecusaDeCatalogo extends Error {
  constructor(codigo, mensagem) {
    super(mensagem);
    this.codigo = codigo;
  }
}
