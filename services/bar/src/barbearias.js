/**
 * Barbearia: perfil público, funcionamento e quem trabalha nela.
 *
 * As duas regras que não podem falhar moram no banco
 * (`db/migrations/bar/002`): um dono só por barbearia e apelido de URL
 * único sem diferenciar maiúsculas. Este módulo não confere nenhuma das
 * duas antes de gravar — conferir antes teria a mesma janela entre ler e
 * gravar que a ADR-002 descreve. Ele grava, e traduz a recusa do Postgres
 * em recusa de negócio com código próprio, para nunca vazar um 500.
 *
 * O `membro_aceito` sai na outbox, na mesma transação do aceite: é dele
 * que o CAT monta a própria cópia de quem pode editar o catálogo, já que
 * não pode ler esta tabela (ADR-003).
 */

import { emTransacao, pool } from './db.js';

export class RecusaDeBarbearia extends Error {
  constructor(codigo, mensagem) {
    super(mensagem);
    this.codigo = codigo;
  }
}

/** Papéis que decidem pela casa. Funcionário atende, mas não administra. */
const GESTORES = ['dono', 'socio'];

/**
 * Confere se a conta é membro ACEITO da barbearia, com um dos papéis.
 *
 * `aceito_em IS NOT NULL` é a regra inteira do convite: pendente ainda
 * não trabalha ali, e não pode, por exemplo, convidar outra pessoa.
 */
async function exigirPapel(cx, idBarbearia, idConta, papeis) {
  const { rows: [m] } = await cx.query(
    `SELECT papel FROM membro
      WHERE id_barbearia = $1 AND id_conta = $2
        AND aceito_em IS NOT NULL AND papel = ANY($3::papel_membro[])`,
    [idBarbearia, idConta, papeis],
  );
  if (!m) {
    throw new RecusaDeBarbearia('sem_permissao', 'Você não tem permissão nesta barbearia');
  }
  return m.papel;
}

/** Grava `membro_aceito` na outbox. Chamado sempre dentro da transação. */
async function publicarMembroAceito(cx, membro) {
  await cx.query(
    `INSERT INTO outbox (agregado, id_agregado, tipo_evento, payload)
     VALUES ('membro', $1, 'membro_aceito', $2)`,
    [membro.id, JSON.stringify({
      id_membro: membro.id,
      id_barbearia: membro.id_barbearia,
      id_conta: membro.id_conta,
      papel: membro.papel,
      aceito_em: membro.aceito_em,
    })],
  );
}

/**
 * Cria a barbearia; quem cria vira dono, já aceito.
 *
 * O dono também gera `membro_aceito`. Sem isso o CAT nunca saberia que o
 * criador pode editar o catálogo da própria casa.
 */
export async function criarBarbearia({
  idConta, nome, apelidoUrl, endereco = null, whatsapp = null, idCidade = null,
}) {
  return emTransacao(async (cx) => {
    let barbearia;
    try {
      const r = await cx.query(
        `INSERT INTO barbearia (id_dono, nome, apelido_url, endereco, whatsapp, id_cidade)
         VALUES ($1, $2, $3, $4, $5, $6)
         RETURNING *`,
        [idConta, nome, apelidoUrl, endereco, whatsapp, idCidade],
      );
      barbearia = r.rows[0];
    } catch (e) {
      if (e.code === '23505' && e.constraint === 'barbearia_apelido_unico') {
        throw new RecusaDeBarbearia('apelido_em_uso', 'Esse endereço já está em uso por outra barbearia');
      }
      throw e;
    }

    const { rows: [dono] } = await cx.query(
      `INSERT INTO membro (id_barbearia, id_conta, papel, aceito_em)
       VALUES ($1, $2, 'dono', now())
       RETURNING *`,
      [barbearia.id, idConta],
    );
    await publicarMembroAceito(cx, dono);

    return barbearia;
  });
}

/**
 * Perfil para a vitrine, sem sessão.
 *
 * Sem `id_dono`: o perfil é público, e quem é dono de qual casa é dado
 * interno da plataforma, não informação de vitrine.
 */
export async function perfilPublico(apelido) {
  const { rows: [b] } = await pool.query(
    `SELECT id, nome, apelido_url, id_cidade, endereco, whatsapp,
            id_google_place, latitude, longitude
       FROM barbearia
      WHERE lower(apelido_url) = lower($1) AND ativa`,
    [apelido],
  );
  if (!b) {
    throw new RecusaDeBarbearia('nao_encontrada', 'Barbearia não encontrada');
  }

  const { rows: horarios } = await pool.query(
    `SELECT dia_da_semana, abre_em, fecha_em FROM horario_barbearia
      WHERE id_barbearia = $1 ORDER BY dia_da_semana, abre_em`,
    [b.id],
  );
  // Só os que ainda vão acontecer: feriado do ano passado não informa
  // nada a quem está escolhendo onde cortar.
  const { rows: fechamentos } = await pool.query(
    `SELECT to_char(dia, 'YYYY-MM-DD') AS dia, motivo FROM fechamento
      WHERE id_barbearia = $1
        AND dia >= (clock_timestamp() AT TIME ZONE 'America/Sao_Paulo')::date
      ORDER BY dia`,
    [b.id],
  );

  return { ...b, horarios, fechamentos };
}

/** Substitui o horário de funcionamento inteiro. */
export async function definirHorarios(idBarbearia, idConta, horarios) {
  return emTransacao(async (cx) => {
    await exigirPapel(cx, idBarbearia, idConta, GESTORES);

    // Substituir, e não mesclar: a tela manda a semana inteira, e mesclar
    // deixaria viva uma faixa que o dono apagou.
    await cx.query('DELETE FROM horario_barbearia WHERE id_barbearia = $1', [idBarbearia]);
    for (const h of horarios) {
      try {
        await cx.query(
          `INSERT INTO horario_barbearia (id_barbearia, dia_da_semana, abre_em, fecha_em)
           VALUES ($1, $2, $3, $4)`,
          [idBarbearia, h.diaDaSemana, h.abreEm, h.fechaEm],
        );
      } catch (e) {
        if (e.code === '23514') {
          throw new RecusaDeBarbearia('horario_invalido', 'O horário de fechar tem de ser depois do de abrir');
        }
        if (e.code === '23505') {
          throw new RecusaDeBarbearia('horario_repetido', 'Duas faixas começam no mesmo horário do mesmo dia');
        }
        throw e;
      }
    }

    const { rows } = await cx.query(
      `SELECT dia_da_semana, abre_em, fecha_em FROM horario_barbearia
        WHERE id_barbearia = $1 ORDER BY dia_da_semana, abre_em`,
      [idBarbearia],
    );
    return rows;
  });
}

/** Feriado, férias, reforma: um dia em que a casa não abre. */
export async function adicionarFechamento(idBarbearia, idConta, { dia, motivo = null }) {
  return emTransacao(async (cx) => {
    await exigirPapel(cx, idBarbearia, idConta, GESTORES);
    try {
      const { rows: [f] } = await cx.query(
        `INSERT INTO fechamento (id_barbearia, dia, motivo) VALUES ($1, $2, $3)
         RETURNING id, id_barbearia, to_char(dia, 'YYYY-MM-DD') AS dia, motivo`,
        [idBarbearia, dia, motivo],
      );
      return f;
    } catch (e) {
      if (e.code === '23505') {
        throw new RecusaDeBarbearia('fechamento_repetido', 'Esse dia já está marcado como fechado');
      }
      throw e;
    }
  });
}

/**
 * Convida alguém. O convite nasce pendente (`aceito_em` nulo).
 *
 * Convidar como `dono` é aceito pela rota de propósito: quem decide se
 * cabe é o índice `barbearia_um_dono`. Uma conferência aqui antes do
 * INSERT teria janela — duas transferências de posse simultâneas
 * passariam as duas.
 */
export async function convidarMembro(idBarbearia, idQuemConvida, { idConta, papel }) {
  return emTransacao(async (cx) => {
    await exigirPapel(cx, idBarbearia, idQuemConvida, GESTORES);
    try {
      const { rows: [m] } = await cx.query(
        `INSERT INTO membro (id_barbearia, id_conta, papel)
         VALUES ($1, $2, $3)
         RETURNING id, id_barbearia, id_conta, papel, aceito_em, criado_em`,
        [idBarbearia, idConta, papel],
      );
      return m;
    } catch (e) {
      // As duas recusas chegam como 23505; o nome da constraint é o que
      // separa "já tem dono" de "essa pessoa já foi convidada".
      if (e.code === '23505' && e.constraint === 'barbearia_um_dono') {
        throw new RecusaDeBarbearia('dono_ja_existe', 'Esta barbearia já tem dono');
      }
      if (e.code === '23505') {
        throw new RecusaDeBarbearia('convite_repetido', 'Essa pessoa já faz parte ou já foi convidada');
      }
      throw e;
    }
  });
}

/**
 * Aceita o convite. Só o convidado aceita, e aceitar duas vezes não
 * publica dois eventos.
 */
export async function aceitarConvite(idMembro, idConta) {
  return emTransacao(async (cx) => {
    const { rows: [atual] } = await cx.query(
      'SELECT * FROM membro WHERE id = $1 FOR UPDATE',
      [idMembro],
    );
    if (!atual) {
      throw new RecusaDeBarbearia('nao_encontrado', 'Convite não encontrado');
    }
    // Sem isto, qualquer sessão que soubesse o id entraria na equipe
    // de outra pessoa.
    if (atual.id_conta !== idConta) {
      throw new RecusaDeBarbearia('nao_e_seu', 'Este convite não é seu');
    }
    if (atual.aceito_em) {
      return { aceito: false, motivo: 'ja_aceito', membro: atual };
    }

    const { rows: [m] } = await cx.query(
      'UPDATE membro SET aceito_em = now() WHERE id = $1 RETURNING *',
      [idMembro],
    );
    await publicarMembroAceito(cx, m);
    return { aceito: true, membro: m };
  });
}

/** Quem trabalha aqui: só os aceitos. Visível a quem é da casa. */
export async function listarMembros(idBarbearia, idConta) {
  await exigirPapel(pool, idBarbearia, idConta, ['dono', 'socio', 'funcionario']);
  const { rows } = await pool.query(
    `SELECT id, id_conta, papel, aceito_em FROM membro
      WHERE id_barbearia = $1 AND aceito_em IS NOT NULL
      ORDER BY aceito_em, id_conta`,
    [idBarbearia],
  );
  return rows;
}
