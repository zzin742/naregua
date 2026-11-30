/**
 * AVA — serviço de avaliação.
 *
 * Expõe HTTP para registrar avaliação e consultar avaliações públicas.
 * Também consome `atendimento_concluido` para manter o espelho local,
 * que permite validar "só quem foi atendido avalia" sem chamar o AGD.
 */

import express from 'express';
import { z } from 'zod';
import {
  AUDIENCIA_SESSAO, criarConsumidor, criarMetricas,
  tirarPrefixo, verificar, SemConexao,
} from '@naregua/shared';
import {
  avaliar, listarPorBarbearia, tratarAtendimentoConcluido,
  AvaliacaoRecusada,
} from './avaliacoes.js';
import { pool } from './db.js';

const SEGREDO = process.env.JWT_SEGREDO ?? 'segredo-de-desenvolvimento';
const URL_BASE = process.env.AWS_ENDPOINT ?? 'http://localhost:4566';
const URL_FILA_CONCLUIDO = process.env.URL_FILA_ATENDIMENTO_CONCLUIDO
  ?? `${URL_BASE}/000000000000/ava-atendimento-concluido`;

export const app = express();
app.use(tirarPrefixo('ava'));

const metricas = criarMetricas();
app.use(metricas.middleware);
app.get('/metricas', metricas.handler);
app.use(express.json());

app.use((req, res, next) => {
  res.set({
    'Access-Control-Allow-Origin': process.env.ORIGEM_PERMITIDA ?? 'http://localhost:5173',
    'Access-Control-Allow-Headers': 'Content-Type, Authorization',
    'Access-Control-Allow-Methods': 'GET, POST, OPTIONS',
  });
  if (req.method === 'OPTIONS') return res.sendStatus(204);
  next();
});

/** Exige token do AUTH; verificado por assinatura, sem chamada de rede. */
function exigirSessao(req, _res, next) {
  try {
    const token = (req.headers.authorization ?? '').replace(/^Bearer /, '');
    req.conta = verificar(token, SEGREDO, AUDIENCIA_SESSAO).sub;
    return next();
  } catch {
    return next(new AvaliacaoRecusada('nao_autenticado', 'Entre para continuar'));
  }
}

app.get('/saude', (_req, res) => res.json({ servico: 'ava', ok: true }));

// ── POST /avaliacoes ──────────────────────────────────────────────────
// O avaliador sai do token, nunca do corpo — não deixa avaliar em nome
// de outro.

const esquemaAvaliar = z.object({
  idAgendamento: z.string().uuid(),
  nota: z.number().int().min(1).max(5),
  texto: z.string().max(1000).optional(),
});

app.post('/avaliacoes', exigirSessao, async (req, res, next) => {
  try {
    const { idAgendamento, nota, texto } = esquemaAvaliar.parse(req.body);
    const avaliacao = await avaliar({
      idAgendamento,
      idAvaliador: req.conta,
      nota,
      texto,
    });
    res.status(201).json(avaliacao);
  } catch (e) { next(e); }
});

// ── GET /barbearias/:id/avaliacoes ────────────────────────────────────
// Público: não exige sessão. O cliente precisa ver as avaliações antes
// de escolher a barbearia.

app.get('/barbearias/:id/avaliacoes', async (req, res, next) => {
  try {
    const limite = Number(req.query.limite ?? 20);
    res.json(await listarPorBarbearia(req.params.id, { limite }));
  } catch (e) { next(e); }
});

// ── Tratamento de erros ───────────────────────────────────────────────

app.use((erro, _req, res, _next) => {
  if (erro instanceof z.ZodError) {
    return res.status(400).json({ codigo: 'dados_invalidos', detalhes: erro.issues });
  }

  if (erro instanceof AvaliacaoRecusada) {
    const porCodigo = {
      nao_autenticado: 401,
      nao_e_seu: 403,
      atendimento_nao_encontrado: 404,
      ja_avaliado: 409,
    };
    const status = porCodigo[erro.codigo] ?? 422;
    return res.status(status).json({ codigo: erro.codigo, mensagem: erro.message });
  }

  if (erro instanceof SemConexao) {
    res.set('Retry-After', '1');
    return res.status(503).json({ codigo: erro.codigo, mensagem: 'Serviço ocupado, tente novamente' });
  }

  console.error(erro);
  res.status(500).json({ codigo: 'erro_interno' });
});

// ── Consumidor de fila ────────────────────────────────────────────────
// Alimenta o espelho local de atendimentos concluídos.

const consumidorConcluido = criarConsumidor({
  urlFila: URL_FILA_CONCLUIDO,
  async tratar({ corpo }) {
    await tratarAtendimentoConcluido({ corpo });
  },
});

if (process.env.NODE_ENV !== 'test' && !process.env.NODE_TEST_CONTEXT) {
  const porta = Number(process.env.PORTA ?? 3005);
  app.listen(porta, () => console.log(`ava ouvindo em :${porta}`));
  consumidorConcluido.iniciar();
}

export { consumidorConcluido, pool };
