/**
 * Expediente semanal, bloqueios, e o evento `expediente_mudou`.
 *
 * O AGD decide se um horário pode ser agendado DENTRO da transação do
 * agendamento, e por isso não pergunta ao CAT: uma chamada HTTP ali
 * seguraria a transação pelo tempo da rede, e todo agendamento daquele
 * barbeiro faria fila atrás dela (ADR-005). Ele consulta um espelho
 * local, e este módulo é quem alimenta esse espelho.
 *
 * ## O contrato do evento
 *
 * Toda mudança grava `expediente_mudou` na outbox, na MESMA transação.
 * O payload é o ESTADO INTEIRO do barbeiro, não a diferença:
 *
 *   {
 *     id_barbeiro, id_barbearia,
 *     gerado_em,                  -- relógio do banco, crescente por barbeiro
 *     expediente: [{ dia_da_semana, comeca_em, termina_em }],
 *     bloqueios:  [{ id, comeca_em, termina_em, motivo }]
 *   }
 *
 * Estado inteiro porque a entrega é ao menos uma vez e sem ordem
 * garantida. Com diferença, o evento repetido aplicaria a mudança duas
 * vezes, e o perdido deixaria o espelho errado para sempre. Com estado
 * inteiro, o consumidor substitui tudo o que tem daquele barbeiro — e só
 * se o `gerado_em` recebido for mais novo que o último aplicado. Repetido
 * vira inofensivo, fora de ordem é descartado, e o perdido é corrigido
 * pela mudança seguinte.
 *
 * `bloqueios` leva só os que ainda não terminaram. Bloqueio passado não
 * muda decisão nenhuma do AGD (horário no passado já é recusado), e
 * mandá-los faria o payload crescer sem limite com o tempo.
 */

import { emTransacao } from './db.js';
import { RecusaDeCatalogo } from './erros.js';
import { eGestor } from './membros.js';

/**
 * Trava a linha do barbeiro e confere quem pode mexer na agenda dele.
 *
 * A trava é o que mantém o evento certo sob concorrência. Duas mudanças
 * simultâneas, sem ela, leriam cada uma o estado sem a mudança da outra,
 * e o evento com o maior `gerado_em` sairia sem um dos bloqueios. Com a
 * trava, a segunda espera o COMMIT da primeira, lê o estado já com ela e
 * gera um `gerado_em` maior.
 *
 * Pode mexer: dono ou sócio da casa, ou o próprio barbeiro.
 */
async function travarBarbeiro(cx, idBarbeiro, idConta) {
  const { rows: [b] } = await cx.query(
    'SELECT id, id_barbearia, id_conta FROM barbeiro WHERE id = $1 FOR UPDATE',
    [idBarbeiro],
  );
  if (!b) throw new RecusaDeCatalogo('nao_encontrado', 'Barbeiro não encontrado');

  const proprio = b.id_conta !== null && b.id_conta === idConta;
  if (!proprio && !(await eGestor(cx, b.id_barbearia, idConta))) {
    throw new RecusaDeCatalogo('sem_permissao', 'Só o próprio barbeiro, o dono ou um sócio mexe nesta agenda');
  }
  return b;
}

/** Grava `expediente_mudou` com o estado inteiro. Sempre dentro da transação. */
async function publicarEstado(cx, barbeiro) {
  const { rows: expediente } = await cx.query(
    `SELECT dia_da_semana, comeca_em, termina_em FROM expediente
      WHERE id_barbeiro = $1 ORDER BY dia_da_semana, comeca_em`,
    [barbeiro.id],
  );
  const { rows: bloqueios } = await cx.query(
    `SELECT id, comeca_em, termina_em, motivo FROM bloqueio
      WHERE id_barbeiro = $1 AND termina_em > clock_timestamp()
      ORDER BY comeca_em`,
    [barbeiro.id],
  );
  // `clock_timestamp()` e não `now()`: `now()` congela no início da
  // transação, e esta pode ter esperado na trava. Duas mudanças em fila
  // teriam então o `gerado_em` na ordem em que COMEÇARAM, não na ordem
  // em que gravaram — e o consumidor descartaria a mais recente.
  //
  // Como texto ISO vindo do próprio Postgres, e não como Date: o Date do
  // JavaScript trunca em milissegundos, e duas mudanças enfileiradas na
  // trava podem gravar no mesmo milissegundo — empatariam, e o "só aplica
  // se for mais novo" do consumidor descartaria a segunda.
  const { rows: [{ gerado_em: geradoEm }] } = await cx.query(
    "SELECT to_json(clock_timestamp()) #>> '{}' AS gerado_em",
  );

  await cx.query(
    `INSERT INTO outbox (agregado, id_agregado, tipo_evento, payload)
     VALUES ('barbeiro', $1, 'expediente_mudou', $2)`,
    [barbeiro.id, JSON.stringify({
      id_barbeiro: barbeiro.id,
      id_barbearia: barbeiro.id_barbearia,
      gerado_em: geradoEm,
      expediente,
      bloqueios,
    })],
  );
  return { expediente, bloqueios, gerado_em: geradoEm };
}

/**
 * Substitui o expediente semanal inteiro.
 *
 * As faixas sobrepostas são conferidas aqui porque a chave da tabela
 * (barbeiro, dia, início) só impede duas faixas com o MESMO início —
 * 9h–13h e 12h–18h passariam, e o cálculo de horário livre contaria a
 * hora em comum duas vezes.
 */
export async function definirExpediente(idConta, idBarbeiro, faixas) {
  for (const f of faixas) {
    if (f.terminaEm <= f.comecaEm) {
      throw new RecusaDeCatalogo('faixa_invalida', `A faixa de ${f.comecaEm} tem de terminar depois de começar`);
    }
  }
  const ordenadas = [...faixas].sort((a, b) => (a.diaDaSemana - b.diaDaSemana)
    || a.comecaEm.localeCompare(b.comecaEm));
  for (let i = 1; i < ordenadas.length; i++) {
    const [ant, atual] = [ordenadas[i - 1], ordenadas[i]];
    if (ant.diaDaSemana === atual.diaDaSemana && atual.comecaEm < ant.terminaEm) {
      throw new RecusaDeCatalogo('faixas_sobrepostas',
        `As faixas ${ant.comecaEm}–${ant.terminaEm} e ${atual.comecaEm}–${atual.terminaEm} se sobrepõem`);
    }
  }

  return emTransacao(async (cx) => {
    const barbeiro = await travarBarbeiro(cx, idBarbeiro, idConta);

    await cx.query('DELETE FROM expediente WHERE id_barbeiro = $1', [idBarbeiro]);
    for (const f of ordenadas) {
      try {
        await cx.query(
          `INSERT INTO expediente (id_barbeiro, dia_da_semana, comeca_em, termina_em)
           VALUES ($1, $2, $3, $4)`,
          [idBarbeiro, f.diaDaSemana, f.comecaEm, f.terminaEm],
        );
      } catch (e) {
        if (e.code === '23514') {
          throw new RecusaDeCatalogo('faixa_invalida', 'A faixa tem de terminar depois de começar');
        }
        throw e;
      }
    }
    return publicarEstado(cx, barbeiro);
  });
}

/**
 * Bloqueia um período na agenda do barbeiro.
 *
 * A sobreposição é recusada pela `EXCLUDE` do banco
 * (`bloqueio_sem_sobreposicao`), não por uma consulta antes: a consulta
 * teria a janela entre ler e gravar. Na recusa, o SAVEPOINT deixa a
 * transação viva o bastante para descobrir COM QUAL bloqueio bateu — é
 * o que transforma um 23P01 em "já existe um bloqueio (almoço) das 12h às
 * 13h", que o barbeiro entende.
 */
export async function bloquear(idConta, idBarbeiro, { comecaEm, terminaEm, motivo = null }) {
  return emTransacao(async (cx) => {
    const barbeiro = await travarBarbeiro(cx, idBarbeiro, idConta);

    let bloqueio;
    await cx.query('SAVEPOINT antes_do_bloqueio');
    try {
      const r = await cx.query(
        `INSERT INTO bloqueio (id_barbeiro, comeca_em, termina_em, motivo)
         VALUES ($1, $2, $3, $4)
         RETURNING *`,
        [idBarbeiro, comecaEm, terminaEm, motivo],
      );
      bloqueio = r.rows[0];
    } catch (e) {
      await cx.query('ROLLBACK TO SAVEPOINT antes_do_bloqueio');
      if (e.code === '23P01') {           // exclusion_violation
        const { rows: [outro] } = await cx.query(
          `SELECT motivo,
                  to_char(comeca_em AT TIME ZONE 'America/Sao_Paulo', 'DD/MM HH24:MI') AS de,
                  to_char(termina_em AT TIME ZONE 'America/Sao_Paulo', 'DD/MM HH24:MI') AS ate
             FROM bloqueio
            WHERE id_barbeiro = $1
              AND tstzrange(comeca_em, termina_em, '[)') && tstzrange($2, $3, '[)')
            LIMIT 1`,
          [idBarbeiro, comecaEm, terminaEm],
        );
        const qual = outro
          ? ` (${outro.motivo ?? 'sem motivo'}, de ${outro.de} a ${outro.ate})`
          : '';
        throw new RecusaDeCatalogo('bloqueio_sobreposto', `Esse período se sobrepõe a outro bloqueio${qual}`);
      }
      if (e.code === '23514') {
        throw new RecusaDeCatalogo('periodo_invalido', 'O bloqueio tem de terminar depois de começar');
      }
      throw e;
    }

    await publicarEstado(cx, barbeiro);
    return bloqueio;
  });
}

/** Remove o bloqueio e publica o estado sem ele. */
export async function desbloquear(idConta, idBloqueio) {
  return emTransacao(async (cx) => {
    const { rows: [b] } = await cx.query(
      'SELECT id_barbeiro FROM bloqueio WHERE id = $1',
      [idBloqueio],
    );
    if (!b) throw new RecusaDeCatalogo('nao_encontrado', 'Bloqueio não encontrado');

    const barbeiro = await travarBarbeiro(cx, b.id_barbeiro, idConta);
    await cx.query('DELETE FROM bloqueio WHERE id = $1', [idBloqueio]);
    await publicarEstado(cx, barbeiro);
    return { desbloqueado: true, id: idBloqueio };
  });
}
