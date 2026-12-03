/**
 * O painel da barbearia: a mesma agenda, do outro lado do balcão.
 *
 * Existe porque quatro requisitos do AGD não tinham interface nenhuma, e
 * requisito sem tela é requisito que ninguém confere: RF-021 (encaixe
 * anotado no balcão), RF-024 (conclusão), RF-025 (registro de falta) e
 * RF-026 (agenda do dia). As rotas já existiam; o que faltava era alguém
 * usá-las.
 *
 * A diferença que importa entre esta tela e a do cliente não é visual, é
 * de permissão: aqui a barbearia mexe na agenda de TODOS os barbeiros,
 * enquanto o cliente só enxerga o que é dele. Hoje o AGD confere a
 * sessão, mas não sabe QUEM é dono ou membro de qual barbearia. O
 * evento `membro_aceito` já existe e o CAT já mantém o espelho de
 * membros a partir dele; falta replicar esse espelho no AGD e conferi-lo
 * nas rotas que este painel chama. Até lá, qualquer conta autenticada
 * abre este painel, e isso está dito em voz alta na própria tela em vez
 * de ficar escondido.
 *
 * O encaixe é o caso que mais mostra o produto: cliente que chegou sem
 * marcar, anotado na hora, sem conta. Ele ocupa a cadeira igual a
 * qualquer outro agendamento — passa pela mesma constraint — e por isso
 * pode ser recusado com `horario_ocupado` como qualquer outro.
 */

import { entrar, sessaoAtual, esquecerSessao } from './api/auth.js';
import { carregarCatalogo as carregarDoCatalogo } from './api/catalogo.js';
import { motivoLegivel } from './api/agd.js';

const $ = (id) => document.getElementById(id);

const estado = { sessao: null, catalogo: null, barbeiros: [], servicos: [] };

const dinheiro = (centavos) =>
  (centavos / 100).toLocaleString('pt-BR', { style: 'currency', currency: 'BRL' });

/**
 * AAAA-MM-DD vira DD/MM/AAAA sem passar por `Date`: `new Date('2026-12-03')`
 * é meia-noite em UTC e volta como 02/12 no fuso de São Paulo.
 */
const emPtBr = (iso) => iso.slice(0, 10).split('-').reverse().join('/');

function responder(elemento, texto, tipo = 'ok') {
  elemento.className = `resposta ${tipo}`;
  elemento.textContent = texto;
}

const limpar = (elemento) => { elemento.className = ''; elemento.textContent = ''; };

async function pedir(caminho, { metodo = 'GET', corpo } = {}) {
  const r = await fetch(`/api/agd${caminho}`, {
    method: metodo,
    headers: {
      'Content-Type': 'application/json',
      ...(estado.sessao ? { Authorization: `Bearer ${estado.sessao.token}` } : {}),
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

// ── catálogo ─────────────────────────────────────────────────────────

async function carregarCatalogo() {
  const catalogo = await carregarDoCatalogo();

  if (!catalogo) {
    $('aviso-catalogo').hidden = false;
    $('aviso-catalogo').innerHTML =
      'Catálogo não encontrado. Rode <code>node scripts/semear-mvp.mjs</code> '
      + 'com os serviços no ar e recarregue a página.';
    return false;
  }

  estado.catalogo = catalogo;
  estado.barbeiros = catalogo.barbeiros;
  estado.servicos = catalogo.servicos;

  // O aviso fica, e com o motivo certo: o BAR existe e já publica
  // `membro_aceito`; o CAT já guarda o espelho de membros. Quem ainda não
  // tem espelho nem checagem é o AGD, e são as rotas DELE que este painel
  // chama. Enquanto isso não existir, dizer em voz alta é mais honesto do
  // que esconder.
  const deOnde = catalogo.fonte === 'cat'
    ? 'Equipe e serviços lidos do CAT.'
    : 'O CAT não respondeu: equipe e serviços vêm do retrato do semeador.';

  $('aviso-catalogo').hidden = false;
  $('aviso-catalogo').innerHTML =
    '<strong>Painel sem controle de papel.</strong> O AGD confere a sessão, '
    + 'mas não sabe quem é dono ou membro de qual barbearia: o espelho de '
    + 'membros existe no CAT, alimentado por <code>membro_aceito</code>, e '
    + 'ainda não foi replicado no AGD. Até lá, qualquer conta autenticada '
    + `abre este painel. ${deOnde}`;

  $('barbeiro').innerHTML = estado.barbeiros
    .map((b) => `<option value="${b.id}">${b.nome}${b.cadeira ? ` — ${b.cadeira}` : ''}</option>`).join('');
  $('servico').innerHTML = estado.servicos
    .map((s) => `<option value="${s.id}">${s.nome} · ${s.duracaoMin} min · ${dinheiro(s.precoCentavos)}</option>`)
    .join('');
  $('dia').value = catalogo.diaSugerido ?? new Date().toISOString().slice(0, 10);
  $('hora-encaixe').value = '15:00';

  if (catalogo.contaDeDemonstracao && !$('email').value) {
    $('email').value = catalogo.contaDeDemonstracao.email;
    $('senha').value = catalogo.contaDeDemonstracao.senha;
  }
  return true;
}

// ── sessão ───────────────────────────────────────────────────────────

function mostrarSessao() {
  const dentro = Boolean(estado.sessao);
  $('conta-fora').hidden = dentro;
  $('conta-dentro').hidden = !dentro;
  $('passo-conta').dataset.pronto = dentro ? 'sim' : 'nao';
  $('passo-agenda').setAttribute('aria-disabled', dentro ? 'false' : 'true');
  $('passo-encaixe').setAttribute('aria-disabled', dentro ? 'false' : 'true');

  if (dentro) {
    $('quem').textContent = `${estado.sessao.conta.nome} · ${estado.sessao.conta.email}`;
    verAgenda();
  } else {
    $('agenda').innerHTML = '';
    $('resumo-dia').hidden = true;
    $('agenda-vazia').hidden = false;
    $('agenda-vazia').textContent = 'Entre para ver a agenda.';
  }
}

async function aoEntrar() {
  limpar($('resposta-conta'));
  try {
    estado.sessao = await entrar({ email: $('email').value.trim(), senha: $('senha').value });
    mostrarSessao();
  } catch (e) {
    responder($('resposta-conta'), motivoLegivel(e), 'erro');
  }
}

// ── agenda do dia ────────────────────────────────────────────────────

const ETIQUETA = {
  agendado: 'agendado',
  concluido: 'agendado',
  faltou: 'cancelado',
  cancelado_pelo_cliente: 'cancelado',
  cancelado_pela_barbearia: 'cancelado',
};

function desenharAgenda(lista) {
  const dia = $('dia').value;

  const agendados = lista.filter((a) => a.status === 'agendado').length;
  const concluidos = lista.filter((a) => a.status === 'concluido');
  const faltas = lista.filter((a) => a.status === 'faltou').length;

  // Só o que foi concluído entra no caixa. Agendado ainda não aconteceu,
  // e falta não foi paga — somar os dois daria um número que a barbearia
  // não tem no bolso.
  const caixa = concluidos.reduce((soma, a) => soma + Number(a.valor_centavos ?? 0), 0);

  $('resumo-dia').hidden = false;
  $('n-agendados').textContent = String(agendados);
  $('n-concluidos').textContent = String(concluidos.length);
  $('n-faltas').textContent = String(faltas);
  $('caixa').textContent = dinheiro(caixa);

  $('agenda-vazia').hidden = lista.length > 0;
  $('agenda-vazia').textContent = `Nenhum atendimento em ${emPtBr(dia)}.`;

  $('agenda').innerHTML = lista.map((a) => {
    const barbeiro = estado.barbeiros.find((b) => b.id === a.id_barbeiro)?.nome ?? 'barbeiro';
    const quem = a.nome_encaixe ?? 'cliente do site';
    const aberto = a.status === 'agendado';
    return `<li>
      <span>
        <time>${a.comeca_em.slice(0, 5)}</time> · ${barbeiro} · ${quem}
        ${a.origem === 'painel' ? '<span class="origem">encaixe</span>' : ''}
      </span>
      <span class="acoes">
        <span class="etiqueta ${ETIQUETA[a.status] ?? ''}">${a.status.replace(/_/g, ' ')}</span>
        ${aberto ? `
          <button class="acao" data-concluir="${a.id}">concluir</button>
          <button class="acao" data-falta="${a.id}">falta</button>
          <button class="perigo" data-cancelar="${a.id}">cancelar</button>` : ''}
      </span>
    </li>`;
  }).join('');
}

async function verAgenda() {
  if (!estado.sessao) return;
  limpar($('resposta-agenda'));

  try {
    const lista = await pedir(`/barbearias/${estado.catalogo.barbearia.id}/agenda?dia=${$('dia').value}`);
    desenharAgenda(lista);
  } catch (e) {
    $('agenda-vazia').hidden = false;
    $('agenda-vazia').textContent = `Não deu para carregar: ${motivoLegivel(e)}`;
  }
}

async function agir(acao, id) {
  limpar($('resposta-agenda'));
  try {
    if (acao === 'cancelar') {
      await pedir(`/agendamentos/${id}/cancelar`, { metodo: 'POST', corpo: { por: 'barbearia' } });
    } else {
      await pedir(`/agendamentos/${id}/${acao}`, { metodo: 'POST' });
    }
    await verAgenda();
  } catch (e) {
    responder($('resposta-agenda'), motivoLegivel(e), 'erro');
  }
}

// ── encaixe ──────────────────────────────────────────────────────────

async function aoEncaixar() {
  limpar($('resposta-encaixe'));

  const nome = $('nome-encaixe').value.trim();
  if (nome.length < 2) {
    responder($('resposta-encaixe'), 'Escreva o nome de quem chegou', 'erro');
    return;
  }

  const servico = estado.servicos.find((s) => s.id === $('servico').value);
  $('btn-encaixe').disabled = true;

  try {
    const marcado = await pedir('/encaixes', {
      metodo: 'POST',
      corpo: {
        idBarbearia: estado.catalogo.barbearia.id,
        idBarbeiro: $('barbeiro').value,
        idServico: servico.id,
        dia: $('dia').value,
        comecaEm: $('hora-encaixe').value,
        duracaoMin: servico.duracaoMin,
        valorCentavos: servico.precoCentavos,
        nomeEncaixe: nome,
      },
    });
    responder($('resposta-encaixe'), `${nome} encaixado às ${marcado.comeca_em.slice(0, 5)}.`);
    $('nome-encaixe').value = '';
    await verAgenda();
  } catch (e) {
    responder($('resposta-encaixe'), motivoLegivel(e), 'erro');
  } finally {
    $('btn-encaixe').disabled = false;
  }
}

// ── ligação ──────────────────────────────────────────────────────────

$('btn-entrar').addEventListener('click', aoEntrar);
$('senha').addEventListener('keydown', (e) => { if (e.key === 'Enter') aoEntrar(); });
$('btn-sair').addEventListener('click', () => {
  esquecerSessao();
  estado.sessao = null;
  mostrarSessao();
});

$('btn-agenda').addEventListener('click', verAgenda);
$('dia').addEventListener('change', verAgenda);
$('btn-encaixe').addEventListener('click', aoEncaixar);

$('agenda').addEventListener('click', (e) => {
  const d = e.target.dataset ?? {};
  if (d.concluir) agir('concluir', d.concluir);
  else if (d.falta) agir('falta', d.falta);
  else if (d.cancelar) agir('cancelar', d.cancelar);
});

(async function iniciar() {
  await carregarCatalogo();
  try {
    estado.sessao = await sessaoAtual();
  } catch { /* AUTH fora do ar: abre deslogado */ }
  mostrarSessao();
})();
