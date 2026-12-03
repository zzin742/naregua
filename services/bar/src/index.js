import express from 'express';
import { z } from 'zod';
import {
  AUDIENCIA_SESSAO, criarMetricas, idadeDaPendenciaMaisAntiga,
  tirarPrefixo, verificar, SemConexao,
  ligarPublicador,
} from '@naregua/shared';
import {
  criarBarbearia, perfilPublico, definirHorarios, adicionarFechamento,
  convidarMembro, aceitarConvite, listarMembros, RecusaDeBarbearia,
} from './barbearias.js';
import { pool } from './db.js';

const SEGREDO = process.env.JWT_SEGREDO ?? 'segredo-de-desenvolvimento';

export const app = express();
app.use(tirarPrefixo('bar'));

const metricas = criarMetricas();
app.use(metricas.middleware);
app.get('/metricas', metricas.handler);
metricas.medirOutbox(() => idadeDaPendenciaMaisAntiga(pool));
app.use(express.json());

app.use((req, res, next) => {
  res.set({
    'Access-Control-Allow-Origin': process.env.ORIGEM_PERMITIDA ?? 'http://localhost:5173',
    'Access-Control-Allow-Headers': 'Content-Type, Authorization',
    'Access-Control-Allow-Methods': 'GET, POST, PUT, OPTIONS',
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
    return next(new RecusaDeBarbearia('nao_autenticado', 'Entre para continuar'));
  }
}

/**
 * Id de rota validado antes de chegar ao banco. Sem isto, `/membros/abc`
 * chegaria ao Postgres e voltaria como `invalid input syntax for type
 * uuid` — um 500 para o que é só um link errado.
 */
const id = (req) => z.string().uuid().parse(req.params.id);

const hora = z.string().regex(/^\d{2}:\d{2}$/, 'use HH:MM');
const dia = z.string().regex(/^\d{4}-\d{2}-\d{2}$/, 'use AAAA-MM-DD');

const esquemaBarbearia = z.object({
  nome: z.string().min(2).max(140),
  // Vira URL: só minúscula, dígito e hífen. A unicidade sem diferenciar
  // maiúsculas é do índice; aqui só se impede o que não vira endereço.
  apelidoUrl: z.string().regex(/^[a-zA-Z0-9]+(-[a-zA-Z0-9]+)*$/, 'letras, números e hífen').min(2).max(80),
  endereco: z.string().max(200).optional(),
  whatsapp: z.string().max(20).optional(),
  idCidade: z.string().uuid().optional(),
});

app.get('/saude', (_req, res) => res.json({ servico: 'bar', ok: true }));

app.post('/barbearias', exigirSessao, async (req, res, next) => {
  try {
    const d = esquemaBarbearia.parse(req.body);
    res.status(201).json(await criarBarbearia({ ...d, idConta: req.conta }));
  } catch (e) { next(e); }
});

/** Perfil público. Sem sessão: o cliente vê a casa antes de criar conta. */
app.get('/barbearias/:apelido', async (req, res, next) => {
  try {
    res.json(await perfilPublico(req.params.apelido));
  } catch (e) { next(e); }
});

app.put('/barbearias/:id/horarios', exigirSessao, async (req, res, next) => {
  try {
    const { horarios } = z.object({
      horarios: z.array(z.object({
        diaDaSemana: z.number().int().min(0).max(6),
        abreEm: hora,
        fechaEm: hora,
      })).max(50),
    }).parse(req.body);
    res.json(await definirHorarios(id(req), req.conta, horarios));
  } catch (e) { next(e); }
});

app.post('/barbearias/:id/fechamentos', exigirSessao, async (req, res, next) => {
  try {
    const d = z.object({ dia, motivo: z.string().max(120).optional() }).parse(req.body);
    res.status(201).json(await adicionarFechamento(id(req), req.conta, d));
  } catch (e) { next(e); }
});

app.post('/barbearias/:id/membros', exigirSessao, async (req, res, next) => {
  try {
    const d = z.object({
      idConta: z.string().uuid(),
      papel: z.enum(['dono', 'socio', 'funcionario']),
    }).parse(req.body);
    res.status(201).json(await convidarMembro(id(req), req.conta, d));
  } catch (e) { next(e); }
});

app.post('/membros/:id/aceitar', exigirSessao, async (req, res, next) => {
  try {
    res.json(await aceitarConvite(id(req), req.conta));
  } catch (e) { next(e); }
});

app.get('/barbearias/:id/membros', exigirSessao, async (req, res, next) => {
  try {
    res.json(await listarMembros(id(req), req.conta));
  } catch (e) { next(e); }
});

app.use((erro, _req, res, _next) => {
  if (erro instanceof z.ZodError) {
    return res.status(400).json({ codigo: 'dados_invalidos', detalhes: erro.issues });
  }

  if (erro instanceof RecusaDeBarbearia) {
    // 409 quando o pedido estava bem formado e foi o estado atual que
    // recusou — já tem dono, apelido tomado. 422 para o que nunca seria
    // aceito, em estado nenhum.
    const porCodigo = {
      nao_autenticado: 401,
      sem_permissao: 403,
      nao_e_seu: 403,
      nao_encontrada: 404,
      nao_encontrado: 404,
      apelido_em_uso: 409,
      dono_ja_existe: 409,
      convite_repetido: 409,
      fechamento_repetido: 409,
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
  const porta = Number(process.env.PORTA ?? 3002);
  app.listen(porta, () => console.log(`bar ouvindo em :${porta}`));

  // Tira da outbox o que foi gravado na transação. Sem isto o padrão
  // fica pela metade: evento gravado e nunca publicado.
  ligarPublicador({ servico: 'bar', pool, eventos: ['membro_aceito'] });
}
