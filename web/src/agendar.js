/**
 * A tela do fluxo do MVP: entrar, ver horário livre, agendar, cancelar.
 *
 * Os seis passos da tela são, de propósito, os cinco itens do critério
 * de sucesso do MVP (documento 08, seção 5) mais a prova de
 * concorrência. Quem assiste à demonstração acompanha o critério sendo
 * cumprido na ordem, sem precisar que alguém narre.
 *
 * O passo 6 merece explicação. Ele dispara N pedidos de agendamento em
 * paralelo, do navegador, para o mesmo barbeiro e o mesmo horário.
 * Exatamente um volta aceito. Não é encenação: são N requisições HTTP de
 * verdade, contra o `EXCLUDE USING gist` do Postgres. É a mesma coisa
 * que o teste automatizado prova, visível na tela — e o teste continua
 * sendo a prova oficial, porque a tela não roda no CI.
 *
 * O catálogo (barbearia, barbeiros, serviços) vem do CAT quando ele
 * existir. Enquanto não existir, vem do arquivo que o semeador escreve,
 * e a tela diz isso em cima, visível. Esconder que o dado é semeado é o
 * tipo de coisa que a banca pergunta e que não tem resposta boa.
 */

import {
  criarConta, entrar, sessaoAtual, esquecerSessao,
} from './api/auth.js';
import {
  horariosLivres, agendar, meusAgendamentos, cancelar, motivoLegivel,
} from './api/agd.js';

const $ = (id) => document.getElementById(id);

const estado = {
  sessao: null,
  catalogo: null,
  servicos: [],
  barbeiros: [],
  horario: null,
};

// ── utilidades de tela ───────────────────────────────────────────────

function responder(elemento, texto, tipo = 'ok') {
  elemento.className = `resposta ${tipo}`;
  elemento.textContent = texto;
}

function limpar(elemento) {
  elemento.className = '';
  elemento.textContent = '';
}

function liberarPasso(id, liberado) {
  $(id).setAttribute('aria-disabled', liberado ? 'false' : 'true');
}

function marcarPronto(id, pronto) {
  $(id).dataset.pronto = pronto ? 'sim' : 'nao';
}

const dinheiro = (centavos) =>
  (centavos / 100).toLocaleString('pt-BR', { style: 'currency', currency: 'BRL' });

/**
 * AAAA-MM-DD vira DD/MM/AAAA, sem passar por `Date`.
 *
 * `new Date('2026-12-03')` é lido como meia-noite em UTC e, no fuso de
 * São Paulo, volta como 02/12 — a data do agendamento apareceria um dia
 * antes na tela. Cortar o texto não tem esse problema.
 */
const emPtBr = (iso) => iso.slice(0, 10).split('-').reverse().join('/');

const servicoEscolhido = () => estado.servicos.find((s) => s.id === $('servico').value);
const barbeiroEscolhido = () => estado.barbeiros.find((b) => b.id === $('barbeiro').value);

// ── catálogo ─────────────────────────────────────────────────────────

/**
 * Carrega o catálogo.
 *
 * Tenta o CAT primeiro: quando o serviço existir, a tela passa a ler
 * dele sem precisar de mudança. Enquanto não existir, usa o arquivo do
 * semeador e avisa na tela.
 */
async function carregarCatalogo() {
  let semeado = null;

  try {
    const r = await fetch('/catalogo-semeado.json', { cache: 'no-store' });
    if (r.ok) semeado = await r.json();
  } catch { /* tratado abaixo */ }

  if (!semeado) {
    $('aviso-catalogo').hidden = false;
    $('aviso-catalogo').innerHTML =
      'Catálogo não encontrado. Rode <code>node scripts/semear-mvp.mjs</code> '
      + 'com os serviços no ar e recarregue a página.';
    return false;
  }

  estado.catalogo = semeado;
  estado.servicos = semeado.servicos;
  estado.barbeiros = semeado.barbeiros;

  // o CAT é a fonte de verdade quando existe
  try {
    const r = await fetch(`/api/cat/barbearias/${semeado.barbearia.id}/servicos`);
    if (r.ok) {
      const doCat = await r.json();
      if (Array.isArray(doCat) && doCat.length > 0) {
        estado.servicos = doCat.map((s) => ({
          id: s.id,
          nome: s.nome,
          duracaoMin: s.duracao_min ?? s.duracaoMin,
          precoCentavos: s.preco_centavos ?? s.precoCentavos,
        }));
        $('aviso-servicos').hidden = false;
        $('aviso-servicos').textContent = 'Serviços lidos do CAT.';
      }
    }
  } catch { /* CAT ainda não existe: segue com o semeado */ }

  if (estado.servicos === semeado.servicos) {
    $('aviso-catalogo').hidden = false;
    $('aviso-catalogo').innerHTML =
      `<strong>Catálogo semeado.</strong> Os serviços BAR e CAT ainda não existem, `
      + `então barbearia, barbeiros e serviços vêm de `
      + `<code>web/public/catalogo-semeado.json</code>. O agendamento e os `
      + `horários livres são reais, do AGD.`;
  }

  $('servico').innerHTML = estado.servicos
    .map((s) => `<option value="${s.id}">${s.nome} · ${s.duracaoMin} min · ${dinheiro(s.precoCentavos)}</option>`)
    .join('');
  $('barbeiro').innerHTML = estado.barbeiros
    .map((b) => `<option value="${b.id}">${b.nome} — ${b.cadeira ?? ''}</option>`)
    .join('');
  $('dia').value = semeado.diaSugerido ?? new Date().toISOString().slice(0, 10);

  if (semeado.contaDeDemonstracao && !$('email').value) {
    $('email').value = semeado.contaDeDemonstracao.email;
    $('senha').value = semeado.contaDeDemonstracao.senha;
  }

  return true;
}

// ── passo 1: conta ───────────────────────────────────────────────────

function mostrarSessao() {
  const dentro = Boolean(estado.sessao);
  $('conta-fora').hidden = dentro;
  $('conta-dentro').hidden = !dentro;
  marcarPronto('passo-conta', dentro);
  liberarPasso('passo-escolha', dentro);

  if (dentro) {
    $('quem').textContent = `${estado.sessao.conta.nome} · ${estado.sessao.conta.email}`;
    recarregarMeus();
  } else {
    $('meus').innerHTML = '';
    $('meus-vazio').hidden = false;
    $('meus-vazio').textContent = 'Entre na sua conta para ver.';
  }
}

async function aoEntrar() {
  limpar($('resposta-conta'));
  try {
    const sessao = await entrar({ email: $('email').value.trim(), senha: $('senha').value });
    estado.sessao = sessao;
    mostrarSessao();
  } catch (e) {
    responder($('resposta-conta'), motivoLegivel(e), 'erro');
  }
}

async function aoCriarConta() {
  limpar($('resposta-conta'));
  const email = $('email').value.trim();
  const senha = $('senha').value;

  if (senha.length < 8) {
    responder($('resposta-conta'), 'A senha precisa de ao menos 8 caracteres', 'erro');
    return;
  }

  try {
    await criarConta({ nome: email.split('@')[0] || 'Cliente', email, senha });
    await aoEntrar();
  } catch (e) {
    responder($('resposta-conta'), motivoLegivel(e), 'erro');
  }
}

// ── passos 2 e 3: horários ───────────────────────────────────────────

async function verHorarios() {
  const servico = servicoEscolhido();
  const barbeiro = barbeiroEscolhido();
  const dia = $('dia').value;

  if (!servico || !barbeiro || !dia) return;

  $('horarios').innerHTML = '';
  $('horarios-vazio').hidden = false;
  $('horarios-vazio').textContent = 'Consultando…';
  liberarPasso('passo-horarios', true);
  escolherHorario(null);

  try {
    const livres = await horariosLivres(barbeiro.id, dia, servico.duracaoMin);

    if (livres.length === 0) {
      $('horarios-vazio').textContent =
        'Nenhum horário livre nesse dia. O barbeiro pode não ter expediente '
        + '(domingo é fechado), ou o dia já está cheio.';
      marcarPronto('passo-escolha', false);
      return;
    }

    $('horarios-vazio').hidden = true;
    marcarPronto('passo-escolha', true);
    $('horarios').innerHTML = livres
      .map((h) => `<button type="button" data-hora="${h}" aria-pressed="false">${h}</button>`)
      .join('');
  } catch (e) {
    $('horarios-vazio').textContent = `Não deu para consultar: ${motivoLegivel(e)}`;
  }
}

function escolherHorario(hora) {
  estado.horario = hora;

  for (const b of $('horarios').querySelectorAll('button')) {
    b.setAttribute('aria-pressed', String(b.dataset.hora === hora));
  }

  const servico = servicoEscolhido();
  const barbeiro = barbeiroEscolhido();
  const pronto = Boolean(hora && servico && barbeiro);

  liberarPasso('passo-confirmar', pronto);
  liberarPasso('passo-disputa', pronto);
  $('btn-agendar').disabled = !pronto;
  $('btn-disputa').disabled = !pronto;
  marcarPronto('passo-horarios', pronto);

  $('resumo').className = pronto ? '' : 'vazio';
  $('resumo').textContent = pronto
    ? `${servico.nome} com ${barbeiro.nome}, ${emPtBr($('dia').value)} às ${hora} — ${dinheiro(servico.precoCentavos)}`
    : 'Nenhum horário escolhido.';
}

// ── passo 4: agendar ─────────────────────────────────────────────────

function pedidoAtual() {
  const servico = servicoEscolhido();
  return {
    idBarbearia: estado.catalogo.barbearia.id,
    idBarbeiro: $('barbeiro').value,
    idServico: servico.id,
    dia: $('dia').value,
    comecaEm: estado.horario,
    duracaoMin: servico.duracaoMin,
    valorCentavos: servico.precoCentavos,
  };
}

async function aoAgendar() {
  limpar($('resposta-agendar'));
  $('btn-agendar').disabled = true;

  try {
    const marcado = await agendar(pedidoAtual(), estado.sessao.token);
    responder(
      $('resposta-agendar'),
      `Agendado para ${marcado.dia.slice(0, 10)} às ${marcado.comeca_em.slice(0, 5)}.`,
    );
    marcarPronto('passo-confirmar', true);
    await recarregarMeus();
    await verHorarios();        // o horário marcado sai da lista
  } catch (e) {
    responder($('resposta-agendar'), motivoLegivel(e), 'erro');
    $('btn-agendar').disabled = false;
  }
}

// ── passo 5: meus agendamentos ───────────────────────────────────────

const ETIQUETA = {
  agendado: 'agendado',
  concluido: 'agendado',
  cancelado_pelo_cliente: 'cancelado',
  cancelado_pela_barbearia: 'cancelado',
  falta: 'cancelado',
};

async function recarregarMeus() {
  if (!estado.sessao) return;

  try {
    const lista = await meusAgendamentos(estado.sessao.token);
    $('meus-vazio').hidden = lista.length > 0;
    $('meus-vazio').textContent = 'Nenhum agendamento ainda.';

    $('meus').innerHTML = lista.map((a) => {
      const barbeiro = estado.barbeiros.find((b) => b.id === a.id_barbeiro)?.nome ?? 'barbeiro';
      const podeCancelar = a.status === 'agendado';
      return `<li>
        <span>
          <time>${a.dia.slice(0, 10).split('-').reverse().join('/')} ${a.comeca_em.slice(0, 5)}</time>
          · ${barbeiro}
        </span>
        <span>
          <span class="etiqueta ${ETIQUETA[a.status] ?? ''}">${a.status.replace(/_/g, ' ')}</span>
          ${podeCancelar ? `<button class="perigo" data-cancelar="${a.id}">cancelar</button>` : ''}
        </span>
      </li>`;
    }).join('');
  } catch (e) {
    $('meus-vazio').hidden = false;
    $('meus-vazio').textContent = `Não deu para carregar: ${motivoLegivel(e)}`;
  }
}

async function aoCancelar(id) {
  try {
    await cancelar(id, estado.sessao.token);
    await recarregarMeus();
    await verHorarios();        // cancelar libera a cadeira: o horário volta
  } catch (e) {
    responder($('resposta-agendar'), motivoLegivel(e), 'erro');
  }
}

// ── passo 6: a disputa ───────────────────────────────────────────────

/**
 * N pedidos iguais, ao mesmo tempo.
 *
 * `Promise.allSettled` dispara todos antes de esperar qualquer um, que é
 * o que faz deles concorrentes de verdade. Com `await` em laço seriam N
 * pedidos em fila, e aí um aceito e N-1 recusados não provaria nada.
 */
async function aoDisputar() {
  const quantos = Math.min(40, Math.max(2, Number($('pedidos').value) || 10));
  const pedido = pedidoAtual();

  $('btn-disputa').disabled = true;
  $('placar').hidden = false;
  $('disputa-detalhe').hidden = true;
  $('placar-aceitos').textContent = '…';
  $('placar-recusados').textContent = '…';
  $('placar-erros').textContent = '…';
  $('placar-ms').textContent = '…';

  const comeco = performance.now();
  const respostas = await Promise.allSettled(
    Array.from({ length: quantos }, () => agendar(pedido, estado.sessao.token)),
  );
  const ms = Math.round(performance.now() - comeco);

  const aceitos = respostas.filter((r) => r.status === 'fulfilled');
  const recusados = respostas.filter(
    (r) => r.status === 'rejected' && r.reason?.codigo && r.reason.status < 500,
  );
  const crus = respostas.filter(
    (r) => r.status === 'rejected' && (!r.reason?.codigo || r.reason.status >= 500),
  );

  $('placar-aceitos').textContent = String(aceitos.length);
  $('placar-recusados').textContent = String(recusados.length);
  $('placar-erros').textContent = String(crus.length);
  $('placar-ms').textContent = String(ms);

  const porCodigo = {};
  for (const r of [...recusados, ...crus]) {
    const chave = r.reason?.codigo ?? `http_${r.reason?.status ?? '?'}`;
    porCodigo[chave] = (porCodigo[chave] ?? 0) + 1;
  }

  const veredito = aceitos.length === 1
    ? 'exatamente um aceito — é o critério do MVP'
    : `ATENÇÃO: ${aceitos.length} aceitos. O critério do MVP exige exatamente 1`;

  $('disputa-detalhe').hidden = false;
  $('disputa-detalhe').textContent = [
    `${quantos} pedidos simultâneos, mesmo barbeiro, mesmo horário (${pedido.comecaEm})`,
    `${veredito}`,
    '',
    ...Object.entries(porCodigo).map(([codigo, n]) => `${String(n).padStart(3)} × ${codigo}`),
  ].join('\n');

  await recarregarMeus();
  await verHorarios();
  $('btn-disputa').disabled = false;
}

// ── ligação ──────────────────────────────────────────────────────────

$('btn-entrar').addEventListener('click', aoEntrar);
$('btn-criar').addEventListener('click', aoCriarConta);
$('btn-sair').addEventListener('click', () => {
  esquecerSessao();
  estado.sessao = null;
  mostrarSessao();
});
$('senha').addEventListener('keydown', (e) => { if (e.key === 'Enter') aoEntrar(); });

$('btn-livres').addEventListener('click', verHorarios);
$('servico').addEventListener('change', () => escolherHorario(null));
$('barbeiro').addEventListener('change', () => escolherHorario(null));
$('dia').addEventListener('change', () => escolherHorario(null));

$('horarios').addEventListener('click', (e) => {
  const hora = e.target.dataset?.hora;
  if (hora) escolherHorario(hora);
});

$('btn-agendar').addEventListener('click', aoAgendar);
$('btn-disputa').addEventListener('click', aoDisputar);

$('meus').addEventListener('click', (e) => {
  const id = e.target.dataset?.cancelar;
  if (id) aoCancelar(id);
});

(async function iniciar() {
  await carregarCatalogo();
  try {
    estado.sessao = await sessaoAtual();
  } catch {
    // AUTH fora do ar: a tela abre deslogada, e o passo 1 mostra o erro
  }
  mostrarSessao();
})();
