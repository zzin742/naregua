/**
 * Catálogo: o que a barbearia vende e quem atende.
 *
 * Toda escrita passa por `exigirGestor`, que consulta a cópia local dos
 * membros (`membro_espelho`). Sem isso, qualquer pessoa logada editaria o
 * catálogo de qualquer barbearia sabendo o id.
 */

import { emTransacao, pool } from './db.js';
import { RecusaDeCatalogo } from './erros.js';
import { exigirGestor } from './membros.js';

/**
 * Preço em centavos, inteiro e não negativo.
 *
 * Conferido aqui, e não só pela coluna: o Postgres converte 4590.5 para
 * 4591 numa coluna INTEGER sem reclamar. O CHECK do banco pega o
 * negativo, mas não a fração — e a fração é a diferença no caixa do dono.
 */
function exigirPreco(preco) {
  if (!Number.isInteger(preco) || preco < 0) {
    throw new RecusaDeCatalogo('preco_invalido', 'O preço é em centavos, um número inteiro e não negativo');
  }
}

const COLUNAS_SERVICO = `s.id, s.id_barbearia, s.nome, s.descricao, s.preco_centavos,
  s.a_partir_de, s.duracao_min, s.foto_url, s.ordem, s.ativo,
  COALESCE(array_agg(i.etiqueta::text ORDER BY i.etiqueta) FILTER (WHERE i.etiqueta IS NOT NULL), '{}') AS inclui`;

async function lerServico(cx, idServico) {
  const { rows: [s] } = await cx.query(
    `SELECT ${COLUNAS_SERVICO}
       FROM servico s LEFT JOIN servico_inclui i ON i.id_servico = s.id
      WHERE s.id = $1 GROUP BY s.id`,
    [idServico],
  );
  return s;
}

async function gravarEtiquetas(cx, idServico, inclui) {
  await cx.query('DELETE FROM servico_inclui WHERE id_servico = $1', [idServico]);
  for (const etiqueta of new Set(inclui)) {
    await cx.query(
      'INSERT INTO servico_inclui (id_servico, etiqueta) VALUES ($1, $2)',
      [idServico, etiqueta],
    );
  }
}

/** Erros de CHECK viram recusa legível em vez de 500. */
function traduzirCheck(e) {
  if (e.code === '23514') {
    return new RecusaDeCatalogo('dados_fora_do_limite', 'Algum valor está fora do permitido (duração, preço ou comissão)');
  }
  if (e.code === '22P02') {
    return new RecusaDeCatalogo('etiqueta_invalida', 'Etiqueta de serviço desconhecida');
  }
  return e;
}

export async function criarServico(idConta, {
  idBarbearia, nome, descricao = null, precoCentavos, aPartirDe = false,
  duracaoMin, fotoUrl = null, ordem = 0, inclui = [],
}) {
  exigirPreco(precoCentavos);
  return emTransacao(async (cx) => {
    await exigirGestor(cx, idBarbearia, idConta);
    try {
      const { rows: [s] } = await cx.query(
        `INSERT INTO servico
           (id_barbearia, nome, descricao, preco_centavos, a_partir_de, duracao_min, foto_url, ordem)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8)
         RETURNING id`,
        [idBarbearia, nome, descricao, precoCentavos, aPartirDe, duracaoMin, fotoUrl, ordem],
      );
      await gravarEtiquetas(cx, s.id, inclui);
      return lerServico(cx, s.id);
    } catch (e) {
      throw traduzirCheck(e);
    }
  });
}

/**
 * Edita o serviço. Desativar é `ativo: false` — nunca DELETE: o
 * agendamento antigo no AGD guarda o `id_servico`, e o relatório do dono
 * precisa continuar achando o nome e o preço daquele corte.
 */
export async function editarServico(idConta, idServico, campos) {
  if (campos.precoCentavos !== undefined) exigirPreco(campos.precoCentavos);

  return emTransacao(async (cx) => {
    const { rows: [atual] } = await cx.query(
      'SELECT id_barbearia FROM servico WHERE id = $1 FOR UPDATE',
      [idServico],
    );
    if (!atual) throw new RecusaDeCatalogo('nao_encontrado', 'Serviço não encontrado');
    await exigirGestor(cx, atual.id_barbearia, idConta);

    const mapa = {
      nome: 'nome', descricao: 'descricao', precoCentavos: 'preco_centavos',
      aPartirDe: 'a_partir_de', duracaoMin: 'duracao_min', fotoUrl: 'foto_url',
      ordem: 'ordem', ativo: 'ativo',
    };
    const sets = [];
    const valores = [idServico];
    for (const [campo, coluna] of Object.entries(mapa)) {
      if (campos[campo] === undefined) continue;
      valores.push(campos[campo]);
      sets.push(`${coluna} = $${valores.length}`);
    }

    try {
      if (sets.length > 0) {
        await cx.query(`UPDATE servico SET ${sets.join(', ')} WHERE id = $1`, valores);
      }
      if (campos.inclui !== undefined) await gravarEtiquetas(cx, idServico, campos.inclui);
    } catch (e) {
      throw traduzirCheck(e);
    }
    return lerServico(cx, idServico);
  });
}

/** Vitrine pública: só o que está ativo, na ordem que o dono escolheu. */
export async function vitrine(idBarbearia) {
  const { rows } = await pool.query(
    `SELECT ${COLUNAS_SERVICO}
       FROM servico s LEFT JOIN servico_inclui i ON i.id_servico = s.id
      WHERE s.id_barbearia = $1 AND s.ativo
      GROUP BY s.id
      ORDER BY s.ordem, s.nome`,
    [idBarbearia],
  );
  return rows;
}

/**
 * Cadastra o barbeiro.
 *
 * Com `fazTodos` (o padrão, e o caso comum) `barbeiro_servico` fica
 * vazio: ele atende o que a casa vender, inclusive o serviço criado
 * amanhã. Sem `fazTodos`, os serviços escolhidos têm de ser da mesma
 * barbearia — não há FK para isso, porque `servico` não sabe de qual
 * barbearia é o barbeiro.
 */
export async function criarBarbeiro(idQuemCadastra, {
  idBarbearia, nome, idConta = null, fotoUrl = null,
  comissaoPct = 50, fazTodos = true, servicos = [],
}) {
  return emTransacao(async (cx) => {
    await exigirGestor(cx, idBarbearia, idQuemCadastra);

    let barbeiro;
    try {
      const r = await cx.query(
        `INSERT INTO barbeiro (id_barbearia, id_conta, nome, foto_url, comissao_pct, faz_todos)
         VALUES ($1, $2, $3, $4, $5, $6)
         RETURNING *`,
        [idBarbearia, idConta, nome, fotoUrl, comissaoPct, fazTodos],
      );
      barbeiro = r.rows[0];
    } catch (e) {
      throw traduzirCheck(e);
    }

    if (!fazTodos && servicos.length > 0) {
      const { rows } = await cx.query(
        'SELECT id FROM servico WHERE id = ANY($1::uuid[]) AND id_barbearia = $2',
        [servicos, idBarbearia],
      );
      if (rows.length !== new Set(servicos).size) {
        throw new RecusaDeCatalogo('servico_de_outra_barbearia', 'Algum serviço escolhido não é desta barbearia');
      }
      for (const idServico of new Set(servicos)) {
        await cx.query(
          'INSERT INTO barbeiro_servico (id_barbeiro, id_servico) VALUES ($1, $2)',
          [barbeiro.id, idServico],
        );
      }
    }
    return barbeiro;
  });
}

/**
 * Equipe pública, com os serviços que cada um atende.
 *
 * Para quem tem `faz_todos`, a lista é calculada a partir dos serviços
 * ativos da casa. A tela recebe sempre o mesmo formato e não precisa
 * conhecer o atalho.
 */
export async function equipe(idBarbearia) {
  const { rows } = await pool.query(
    `SELECT b.id, b.nome, b.foto_url, b.faz_todos,
            COALESCE(
              CASE WHEN b.faz_todos
                THEN (SELECT array_agg(s.id ORDER BY s.ordem, s.nome) FROM servico s
                       WHERE s.id_barbearia = b.id_barbearia AND s.ativo)
                ELSE (SELECT array_agg(s.id ORDER BY s.ordem, s.nome)
                        FROM barbeiro_servico bs JOIN servico s ON s.id = bs.id_servico
                       WHERE bs.id_barbeiro = b.id AND s.ativo)
              END, '{}') AS servicos
       FROM barbeiro b
      WHERE b.id_barbearia = $1 AND b.ativo
      ORDER BY b.nome`,
    [idBarbearia],
  );
  return rows;
}
