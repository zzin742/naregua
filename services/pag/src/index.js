/**
 * PAG — serviço de pagamento da plataforma.
 *
 * Rotas:
 *   POST /pagamentos                   registro manual (operador)
 *   POST /webhooks/:provedor           webhook do provedor (idempotente)
 *   GET  /barbearias/:id/pagamentos    histórico
 *
 * A plataforma cobra da barbearia, não do cliente final.
 */

import express from 'express';
import { z } from 'zod';
import {
  AUDIENCIA_SESSAO, criarMetricas, tirarPrefixo, verificar, SemConexao,
} from '@naregua/shared';
import {
  registrarManual, processarWebhook, listarPorBarbearia,
  PagamentoRecusado,
} from './pagamentos.js';
import { pool } from './db.js';

const SEGREDO = process.env.JWT_SEGREDO ?? 'segredo-de-desenvolvimento';

export const app = express();
app.use(tirarPrefixo('pag'));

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
    return next(new PagamentoRecusado('nao_autenticado', 'Entre para continuar'));
  }
}

app.get('/saude', (_req, res) => res.json({ servico: 'pag', ok: true }));

// ── POST /pagamentos ──────────────────────────────────────────────────
// Registro manual por operador da plataforma (sem webhook).

const esquemaManual = z.object({
  idBarbearia: z.string().uuid(),
  pagoEm: z.string().regex(/^\d{4}-\d{2}-\d{2}$/, 'use AAAA-MM-DD'),
  valorCentavos: z.number().int().positive(),
  observacao: z.string().max(400).optional(),
});

app.post('/pagamentos', exigirSessao, async (req, res, next) => {
  try {
    const dados = esquemaManual.parse(req.body);
    const pagamento = await registrarManual(dados);
    res.status(201).json(pagamento);
  } catch (e) { next(e); }
});

// ── POST /webhooks/:provedor ──────────────────────────────────────────
// O provedor reenvia enquanto não receber 2xx.
// Webhook repetido responde 200 (jaProcessado) — não 409.
// Responder erro faria o provedor tentar infinitamente.

const esquemaWebhook = z.object({
  idBarbearia: z.string().uuid(),
  pagoEm: z.string().regex(/^\d{4}-\d{2}-\d{2}$/, 'use AAAA-MM-DD'),
  valorCentavos: z.number().int().positive(),
  idEventoExterno: z.string().max(120),
});

app.post('/webhooks/:provedor', async (req, res, next) => {
  try {
    const provedor = req.params.provedor;
    const dados = esquemaWebhook.parse(req.body);
    const resultado = await processarWebhook({ ...dados, provedor });

    // Sempre 2xx — jaProcessado ou não. O provedor para de reenviar.
    res.status(200).json(resultado);
  } catch (e) { next(e); }
});

// ── GET /barbearias/:id/pagamentos ────────────────────────────────────
// Histórico. Exige sessão: dados financeiros não são públicos.

app.get('/barbearias/:id/pagamentos', exigirSessao, async (req, res, next) => {
  try {
    const limite = Number(req.query.limite ?? 50);
    res.json(await listarPorBarbearia(req.params.id, { limite }));
  } catch (e) { next(e); }
});

// ── Tratamento de erros ───────────────────────────────────────────────

app.use((erro, _req, res, _next) => {
  if (erro instanceof z.ZodError) {
    return res.status(400).json({ codigo: 'dados_invalidos', detalhes: erro.issues });
  }

  if (erro instanceof PagamentoRecusado) {
    const porCodigo = {
      nao_autenticado: 401,
      valor_invalido: 422,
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

if (process.env.NODE_ENV !== 'test' && !process.env.NODE_TEST_CONTEXT) {
  const porta = Number(process.env.PORTA ?? 3006);
  app.listen(porta, () => console.log(`pag ouvindo em :${porta}`));
}

export { pool };
