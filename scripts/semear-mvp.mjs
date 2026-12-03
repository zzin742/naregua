/**
 * Dados de exemplo para a demonstração do MVP.
 *
 * Uma tela vazia não demonstra nada: quem assiste precisa ver barbearia,
 * barbeiro, serviço e uma agenda com horário livre de verdade. Este
 * script cria isso pelos caminhos reais do sistema — conta pelo AUTH,
 * por HTTP; expediente pela mesma função que o consumidor da fila chama.
 *
 * ## O único atalho, e por que ele é esse
 *
 * O expediente deveria nascer no CAT, virar evento `expediente_mudou` na
 * outbox, passar por SNS e SQS e cair no consumidor do AGD. O CAT ainda
 * não existe (é a frente do Daniel), então o semeador faz o papel dele:
 * monta o mesmo retrato e entrega à `tratarExpedienteMudou()`, que é
 * **exatamente** a função que o consumidor da fila invoca.
 *
 * O que é simulado é o transporte. A validação do contrato, a regra do
 * retrato fora de ordem e a escrita nos espelhos são o código de
 * produção, sem desvio. Quando o CAT entrar, o semeador sai e nada mais
 * muda.
 *
 * Nenhuma outra coisa é atalho: a conta passa pelo bcrypt e pelo mesmo
 * `POST /contas`, e os agendamentos da demonstração são feitos pela tela,
 * contra a constraint de verdade.
 *
 *   node scripts/semear-mvp.mjs
 */

import { writeFileSync } from 'node:fs';
import { tratarExpedienteMudou } from '../services/agd/src/espelhos.js';
import { pool } from '../services/agd/src/db.js';

const AUTH = process.env.AUTH ?? 'http://localhost:3001';
const SENHA = 'naregua2026';

/**
 * Ids fixos. A barbearia e o serviço vivem em bancos que ainda não
 * existem (BAR e CAT), e o AGD guarda só a referência — não há chave
 * estrangeira entre bancos, por decisão de arquitetura (ADR-003). Fixos
 * para a tela poder ser recarregada sem perder o contexto.
 */
const BARBEARIA = '11111111-aaaa-4aaa-8aaa-111111111111';
const BARBEIROS = [
  { id: 'bbbbbbbb-1111-4111-8111-111111111111', nome: 'Rafa', cadeira: 'Cadeira 1' },
  { id: 'bbbbbbbb-2222-4222-8222-222222222222', nome: 'Jhow', cadeira: 'Cadeira 2' },
];
const SERVICOS = [
  { id: 'cccccccc-1111-4111-8111-111111111111', nome: 'Corte', duracaoMin: 30, precoCentavos: 4500 },
  { id: 'cccccccc-2222-4222-8222-222222222222', nome: 'Corte + barba', duracaoMin: 60, precoCentavos: 7000 },
  { id: 'cccccccc-3333-4333-8333-333333333333', nome: 'Pezinho', duracaoMin: 15, precoCentavos: 2000 },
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

/** Amanhã, em São Paulo, no formato AAAA-MM-DD. */
function amanha() {
  const agora = new Date();
  const saoPaulo = new Date(agora.toLocaleString('en-US', { timeZone: 'America/Sao_Paulo' }));
  saoPaulo.setDate(saoPaulo.getDate() + 1);
  return saoPaulo.toISOString().slice(0, 10);
}

async function main() {
  console.log('\n== semeando o MVP ==\n');

  // ── contas ─────────────────────────────────────────────────────────
  const carimbo = Date.now().toString().slice(-6);
  const contas = {};

  for (const [papel, nome] of [['cliente', 'Cliente da Demo'], ['dono', 'Dono da Barbearia']]) {
    const email = `${papel}-${carimbo}@naregua.local`;
    await pedir(`${AUTH}/contas`, {
      metodo: 'POST', corpo: { nome, email, senha: SENHA },
    });
    const sessao = await pedir(`${AUTH}/sessoes`, {
      metodo: 'POST', corpo: { email, senha: SENHA },
    });
    contas[papel] = { email, id: sessao.conta.id };
    console.log(`  conta ${papel}: ${email} / ${SENHA}`);
  }

  // ── expediente, pelo caminho do evento ─────────────────────────────
  const tratar = tratarExpedienteMudou();
  const dia = amanha();

  for (const barbeiro of BARBEIROS) {
    // Segunda a sábado, 9h às 18h. Domingo fechado — e é bom que seja:
    // mostra na tela que o espelho recusa dia sem expediente.
    // Os nomes são os do contrato (docs/contratos-eventos-bar-cat.md), em
    // snake_case, e a hora em `HH:MM:SS` como o CAT publica. Se este
    // retrato parar de ser aceito, é sinal de que o contrato mudou -- e é
    // melhor descobrir aqui, antes da demonstração, do que na fila.
    const expediente = [1, 2, 3, 4, 5, 6].map((dia_da_semana) => ({
      dia_da_semana, comeca_em: '09:00:00', termina_em: '18:00:00',
    }));

    const r = await tratar({
      idEvento: crypto.randomUUID(),
      corpo: {
        id_barbeiro: barbeiro.id,
        id_barbearia: BARBEARIA,
        gerado_em: new Date().toISOString(),
        expediente,
        bloqueios: [{
          id: crypto.randomUUID(),
          comeca_em: `${dia}T12:00:00-03:00`,
          termina_em: `${dia}T13:00:00-03:00`,
          motivo: 'almoço',
        }],
      },
    });

    if (!r.aplicado) throw new Error(`espelho recusou o retrato de ${barbeiro.nome}: ${r.motivo}`);
    console.log(`  ${barbeiro.nome}: ${r.faixas} faixas de expediente, ${r.bloqueios} bloqueio`);
  }

  // ── catálogo para a tela ───────────────────────────────────────────
  const catalogo = {
    geradoEm: new Date().toISOString(),
    semeado: true,
    aviso: 'Catálogo semeado: os serviços BAR e CAT ainda não existem. '
         + 'Quando existirem, a tela passa a ler deles.',
    barbearia: { id: BARBEARIA, nome: 'Barbearia Na Régua — Piracaia', apelido: 'naregua-piracaia' },
    barbeiros: BARBEIROS,
    servicos: SERVICOS,
    contaDeDemonstracao: { email: contas.cliente.email, senha: SENHA },
    diaSugerido: dia,
  };

  const destino = new URL('../web/public/catalogo-semeado.json', import.meta.url).pathname;
  writeFileSync(destino, `${JSON.stringify(catalogo, null, 2)}\n`);
  console.log(`\n  catálogo em web/public/catalogo-semeado.json`);
  console.log(`  dia sugerido para a demonstração: ${dia}`);
  console.log('\n  Abra http://localhost:5173/agendar.html e entre com a conta cliente.\n');

  await pool.end();
}

main().catch(async (e) => {
  console.error(`\nfalhou: ${e.message}`);
  console.error('o AUTH está no ar? bash scripts/demo.sh\n');
  await pool.end().catch(() => {});
  process.exit(1);
});
