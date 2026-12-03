/**
 * Dados de exemplo para a demonstração do MVP.
 *
 * Uma tela vazia não demonstra nada: quem assiste precisa ver barbearia,
 * barbeiro, serviço e uma agenda com horário livre de verdade.
 *
 * Tudo aqui passa pelos serviços de produção, por HTTP: a conta pelo
 * AUTH, a barbearia pelo BAR, os serviços, os barbeiros, o expediente e
 * o bloqueio pelo CAT. Nenhum dado é escrito direto em tabela.
 *
 * ## O único atalho, e por que ele é esse
 *
 * Entre os serviços falta UM salto: outbox -> SNS -> SQS -> consumidor.
 * Ele depende do LocalStack, que nem sempre sobe nesta máquina, e a
 * demonstração não pode depender disso.
 *
 * Então o semeador faz de carteiro: **lê a linha que o serviço gravou na
 * própria outbox** e entrega à mesma função `tratar` que o consumidor da
 * fila invoca. O payload não é inventado aqui — é exatamente o que saiu
 * do publicador. Se o contrato entre os dois lados quebrar, quebra aqui,
 * antes da apresentação, em vez de quebrar calado na fila.
 *
 * Com o LocalStack de pé e `npm run db:up`, o salto acontece sozinho e o
 * semeador só espera; é o mesmo caminho, com o transporte real.
 *
 *   node scripts/semear-mvp.mjs
 */

import { writeFileSync } from 'node:fs';

import { tratarExpedienteMudou } from '../services/agd/src/espelhos.js';
import { pool as poolAgd } from '../services/agd/src/db.js';
import { tratarMembroAceito } from '../services/cat/src/membros.js';
import { pool as poolCat } from '../services/cat/src/db.js';
import { pool as poolBar } from '../services/bar/src/db.js';

const AUTH = process.env.AUTH ?? 'http://localhost:3001';
const BAR = process.env.BAR ?? 'http://localhost:3002';
const CAT = process.env.CAT ?? 'http://localhost:3003';
const SENHA = 'naregua2026';

const SERVICOS = [
  { nome: 'Corte', duracaoMin: 30, precoCentavos: 4500, ordem: 1 },
  { nome: 'Corte + barba', duracaoMin: 60, precoCentavos: 7000, ordem: 2 },
  { nome: 'Pezinho', duracaoMin: 15, precoCentavos: 2000, ordem: 3 },
];

async function pedir(url, { metodo = 'GET', corpo, token } = {}) {
  const r = await fetch(url, {
    method: metodo,
    headers: {
      'Content-Type': 'application/json',
      ...(token ? { Authorization: `Bearer ${token}` } : {}),
    },
    body: corpo ? JSON.stringify(corpo) : undefined,
  });
  const dados = await r.json().catch(() => ({}));
  if (!r.ok) {
    throw new Error(`${metodo} ${url} -> ${r.status} ${dados.codigo ?? ''} ${dados.mensagem ?? ''}`);
  }
  return dados;
}

/**
 * Entrega à mão os eventos que a fila entregaria.
 *
 * Lê da outbox de quem publicou, chama o `tratar` de quem consome e
 * marca como publicado — o mesmo que o publicador faria depois do SNS
 * confirmar. Devolve quantos passaram.
 */
async function entregar({ de, tipo, para }) {
  const { rows } = await de.query(
    `SELECT id, payload, pendente_desde FROM outbox
      WHERE tipo_evento = $1 AND publicado_em IS NULL
      ORDER BY criado_em`,
    [tipo],
  );

  for (const evento of rows) {
    const r = await para({
      idEvento: evento.id,
      corpo: evento.payload,
      atributos: {
        pendente_desde: { StringValue: evento.pendente_desde.toISOString() },
      },
    });
    if (r && r.aplicado === false) {
      throw new Error(`o consumidor recusou ${tipo} ${evento.id}: ${r.motivo}`);
    }
    await de.query('UPDATE outbox SET publicado_em = now() WHERE id = $1', [evento.id]);
  }

  return rows.length;
}

/**
 * Lê um campo que pode vir em qualquer das duas grafias, e falha se não
 * vier em nenhuma. Campo ausente que vira `undefined` atravessa o
 * programa inteiro e só aparece como 400 do outro lado.
 */
function exigir(objeto, ...nomes) {
  for (const nome of nomes) {
    if (objeto[nome] !== undefined && objeto[nome] !== null) return objeto[nome];
  }
  throw new Error(`campo ausente na resposta (${nomes.join(' ou ')}): ${JSON.stringify(objeto)}`);
}

/** Amanhã, em São Paulo, no formato AAAA-MM-DD. */
function amanha() {
  const agora = new Date();
  const saoPaulo = new Date(agora.toLocaleString('en-US', { timeZone: 'America/Sao_Paulo' }));
  saoPaulo.setDate(saoPaulo.getDate() + 1);
  return saoPaulo.toISOString().slice(0, 10);
}

async function main() {
  console.log('\n== semeando o MVP ==\n');

  const carimbo = Date.now().toString().slice(-6);
  const dia = amanha();

  // ── contas, pelo AUTH ──────────────────────────────────────────────
  const contas = {};
  for (const [papel, nome] of [['cliente', 'Cliente da Demo'], ['dono', 'Dono da Barbearia']]) {
    const email = `${papel}-${carimbo}@naregua.local`;
    await pedir(`${AUTH}/contas`, { metodo: 'POST', corpo: { nome, email, senha: SENHA } });
    const sessao = await pedir(`${AUTH}/sessoes`, { metodo: 'POST', corpo: { email, senha: SENHA } });
    contas[papel] = { email, id: sessao.conta.id, token: sessao.token };
    console.log(`  conta ${papel}: ${email} / ${SENHA}`);
  }

  // ── barbearia, pelo BAR ────────────────────────────────────────────
  const barbearia = await pedir(`${BAR}/barbearias`, {
    metodo: 'POST',
    token: contas.dono.token,
    corpo: {
      nome: 'Barbearia Na Régua — Piracaia',
      apelidoUrl: `naregua-piracaia-${carimbo}`,
      endereco: 'Rua do Corte, 100 — Piracaia/SP',
    },
  });
  console.log(`  barbearia: ${barbearia.nome}`);

  // O dono entra já aceito, e o BAR publica `membro_aceito`. O CAT
  // precisa desse espelho para deixar alguém mexer no catálogo: sem ele,
  // o próximo passo leva `sem_permissao`.
  const membros = await entregar({
    de: poolBar, tipo: 'membro_aceito', para: tratarMembroAceito,
  });
  console.log(`  evento membro_aceito entregue ao CAT (${membros})`);

  // ── catálogo e equipe, pelo CAT ────────────────────────────────────
  const servicos = [];
  for (const s of SERVICOS) {
    servicos.push(await pedir(`${CAT}/servicos`, {
      metodo: 'POST',
      token: contas.dono.token,
      corpo: { idBarbearia: barbearia.id, aPartirDe: false, inclui: [], ...s },
    }));
  }
  console.log(`  serviços: ${servicos.map((s) => s.nome).join(', ')}`);

  const barbeiros = [];
  for (const nome of ['Rafa', 'Jhow']) {
    barbeiros.push(await pedir(`${CAT}/barbeiros`, {
      metodo: 'POST',
      token: contas.dono.token,
      corpo: { idBarbearia: barbearia.id, nome, fazTodos: true },
    }));
  }
  console.log(`  barbeiros: ${barbeiros.map((b) => b.nome).join(', ')}`);

  // Segunda a sábado, 9h às 18h. Domingo fechado — e é bom que seja:
  // mostra na tela que o espelho recusa dia sem expediente.
  for (const barbeiro of barbeiros) {
    await pedir(`${CAT}/barbeiros/${barbeiro.id}/expediente`, {
      metodo: 'PUT',
      token: contas.dono.token,
      corpo: {
        faixas: [1, 2, 3, 4, 5, 6].map((diaDaSemana) => ({
          diaDaSemana, comecaEm: '09:00', terminaEm: '18:00',
        })),
      },
    });

    await pedir(`${CAT}/barbeiros/${barbeiro.id}/bloqueios`, {
      metodo: 'POST',
      token: contas.dono.token,
      corpo: {
        comecaEm: `${dia}T12:00:00-03:00`,
        terminaEm: `${dia}T13:00:00-03:00`,
        motivo: 'almoço',
      },
    });
  }

  const retratos = await entregar({
    de: poolCat, tipo: 'expediente_mudou', para: tratarExpedienteMudou(),
  });
  console.log(`  evento expediente_mudou entregue ao AGD (${retratos})`);

  // Conferência: o espelho tem de ter ficado com as faixas. É o que
  // separa "o evento foi entregue" de "o agendamento vai funcionar".
  const { rows: [espelho] } = await poolAgd.query(
    'SELECT count(*)::int AS faixas FROM expediente_espelho WHERE id_barbeiro = ANY($1)',
    [barbeiros.map((b) => b.id)],
  );
  if (espelho.faixas === 0) throw new Error('o espelho do AGD ficou vazio: o agendamento vai recusar tudo');
  console.log(`  espelho do AGD: ${espelho.faixas} faixas`);

  // ── catálogo para a tela ───────────────────────────────────────────
  const catalogo = {
    geradoEm: new Date().toISOString(),
    semeado: true,
    aviso: 'Gerado pelo semeador a partir do BAR e do CAT de verdade. '
         + 'A tela lê este arquivo enquanto não busca da vitrine do CAT.',
    barbearia: {
      id: barbearia.id,
      nome: barbearia.nome,
      apelido: barbearia.apelido_url ?? barbearia.apelidoUrl,
    },
    barbeiros: barbeiros.map((b) => ({ id: b.id, nome: b.nome })),
    // O CAT ACEITA camelCase no pedido e DEVOLVE snake_case na resposta,
    // porque a resposta é a linha do banco. Lendo `s.duracaoMin` saía
    // `undefined`, virava `NaN` na URL de horários livres e o AGD
    // respondia 400 -- calado, porque a tela só mostrava "nenhum horário".
    // `exigir` quebra aqui, no semeador, se o nome mudar de novo.
    servicos: servicos.map((s) => ({
      id: s.id,
      nome: s.nome,
      duracaoMin: exigir(s, 'duracao_min', 'duracaoMin'),
      precoCentavos: exigir(s, 'preco_centavos', 'precoCentavos'),
    })),
    contaDeDemonstracao: { email: contas.cliente.email, senha: SENHA },
    diaSugerido: dia,
  };

  const destino = new URL('../web/public/catalogo-semeado.json', import.meta.url).pathname;
  writeFileSync(destino, `${JSON.stringify(catalogo, null, 2)}\n`);
  console.log('\n  catálogo em web/public/catalogo-semeado.json');
  console.log(`  dia sugerido para a demonstração: ${dia}`);
  console.log('\n  Abra http://localhost:5173/agendar.html e entre com a conta cliente.\n');
}

const fechar = () => Promise.all(
  [poolAgd, poolCat, poolBar].map((p) => p.end().catch(() => {})),
);

main().then(fechar).catch(async (e) => {
  console.error(`\nfalhou: ${e.message}`);
  console.error('o AUTH, o BAR e o CAT estão no ar? bash scripts/demo.sh\n');
  await fechar();
  process.exit(1);
});
