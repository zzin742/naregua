/**
 * Borda HTTP do ASS, e os consumidores do ciclo de uso do plano.
 *
 * O que a barbearia faz por aqui: cria plano, confirma pagamento,
 * cancela. O que o cliente faz: vê a vitrine e assina. Nada aqui cobra
 * dinheiro — a cobrança da assinatura é da barbearia com o cliente, por
 * fora. O que este serviço guarda é o direito, não o pagamento.
 */

import express from 'express';
import { z } from 'zod';
import {
  AUDIENCIA_SESSAO, criarConsumidor, criarMetricas,
  idadeDaPendenciaMaisAntiga, tirarPrefixo, verificar, SemConexao,
  ligarPublicador,
} from '@naregua/shared';
import {
  criarPlano, planosDaBarbearia, assinar, confirmarPagamento, cancelar,
  assinaturaDoCliente, usoDoCiclo, AssinaturaRecusada,
  tratarAgendamentoCriado, tratarAgendamentoCancelado,
} from './assinaturas.js';
import { pool } from './db.js';

const SEGREDO = process.env.JWT_SEGREDO ?? 'segredo-de-desenvolvimento';

export const app = express();
app.use(tirarPrefixo('ass'));

const metricas = criarMetricas();
app.use(metricas.middleware);
app.get('/metricas', metricas.handler);
metricas.medirOutbox(() => idadeDaPendenciaMaisAntiga(pool));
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

/** Exige token do AUTH; conferido por assinatura, sem chamada de rede. */
function exigirSessao(req, _res, next) {
  try {
    const token = (req.headers.authorization ?? '').replace(/^Bearer /, '');
    req.conta = verificar(token, SEGREDO, AUDIENCIA_SESSAO).sub;
    next();
  } catch {
    next(new AssinaturaRecusada('nao_autenticado', 'Sessão ausente ou inválida'));
  }
}

app.get('/saude', (_req, res) => res.json({ servico: 'ass', ok: true }));

const DATA = /^\d{4}-\d{2}-\d{2}$/;

const esquemaPlano = z.object({
  idBarbearia: z.string().uuid(),
  nome: z.string().min(2).max(120),
  precoCentavos: z.number().int().min(0),
  descontoPct: z.number().int().min(0).max(100).nullish(),
  modoCobranca: z.enum(['offline', 'online']).default('offline'),
  instrucoesPagamento: z.string().max(400).nullish(),
  servicos: z.array(z.object({
    idServico: z.string().uuid(),
    limitePorCiclo: z.number().int().positive().nullish(),
  })).min(1),
});

app.post('/planos', exigirSessao, async (req, res, next) => {
  try {
    res.status(201).json(await criarPlano(esquemaPlano.parse(req.body)));
  } catch (e) { next(e); }
});

/** Vitrine: pública, porque o cliente decide antes de ter conta. */
app.get('/barbearias/:id/planos', async (req, res, next) => {
  try {
    res.json(await planosDaBarbearia(req.params.id));
  } catch (e) { next(e); }
});

const esquemaAssinar = z.object({
  idPlano: z.string().uuid(),
  comecaEm: z.string().regex(DATA, 'use AAAA-MM-DD'),
  terminaEm: z.string().regex(DATA, 'use AAAA-MM-DD'),
});

/** O cliente assina para si: o dono sai do token, não do corpo. */
app.post('/assinaturas', exigirSessao, async (req, res, next) => {
  try {
    const d = esquemaAssinar.parse(req.body);
    res.status(201).json(await assinar({ ...d, idCliente: req.conta }));
  } catch (e) { next(e); }
});

app.post('/assinaturas/:id/confirmar-pagamento', exigirSessao, async (req, res, next) => {
  try {
    res.json(await confirmarPagamento(req.params.id));
  } catch (e) { next(e); }
});

app.post('/assinaturas/:id/cancelar', exigirSessao, async (req, res, next) => {
  try {
    res.json(await cancelar(req.params.id));
  } catch (e) { next(e); }
});

/** A minha assinatura nesta barbearia, com o que já usei no ciclo. */
app.get('/barbearias/:id/minha-assinatura', exigirSessao, async (req, res, next) => {
  try {
    const assinatura = await assinaturaDoCliente(req.conta, req.params.id);
    if (!assinatura) return res.status(404).json({ codigo: 'sem_assinatura' });
    res.json({ assinatura, uso: await usoDoCiclo(assinatura.id) });
  } catch (e) { next(e); }
});

app.use((erro, _req, res, _next) => {
  if (erro instanceof z.ZodError) {
    return res.status(400).json({ codigo: 'dados_invalidos', detalhes: erro.issues });
  }

  if (erro instanceof AssinaturaRecusada) {
    const porCodigo = {
      nao_autenticado: 401,
      nao_encontrada: 404,
      plano_nao_encontrado: 404,
      ja_tem_assinatura: 409,
      plano_inativo: 409,
      assinatura_encerrada: 409,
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

// ── consumidores ─────────────────────────────────────────────────────

const URL_FILA_CRIADO = process.env.URL_FILA_AGENDAMENTO_CRIADO
  ?? 'http://localhost:4566/000000000000/ass-descontar-uso';
const URL_FILA_CANCELADO = process.env.URL_FILA_AGENDAMENTO_CANCELADO
  ?? 'http://localhost:4566/000000000000/ass-devolver-uso';

const consumidorCriado = criarConsumidor({
  urlFila: URL_FILA_CRIADO, tratar: tratarAgendamentoCriado(),
});
const consumidorCancelado = criarConsumidor({
  urlFila: URL_FILA_CANCELADO, tratar: tratarAgendamentoCancelado(),
});

if (process.env.NODE_ENV !== 'test' && !process.env.NODE_TEST_CONTEXT) {
  const porta = Number(process.env.PORTA ?? 3007);
  app.listen(porta, () => console.log(`ass ouvindo em :${porta}`));
  consumidorCriado.iniciar();
  consumidorCancelado.iniciar();

  // Tira da outbox o que foi gravado na transação. Sem isto o padrão
  // fica pela metade: evento gravado e nunca publicado.
  ligarPublicador({ servico: 'ass', pool, eventos: ['assinatura_criada', 'assinatura_ativada', 'assinatura_encerrada'] });
}
