import express from 'express';
import { z } from 'zod';
import {
  AUDIENCIA_SESSAO, criarConsumidor, criarMetricas, idadeDaPendenciaMaisAntiga,
  tirarPrefixo, verificar, SemConexao,
  ligarPublicador,
} from '@naregua/shared';
import { criarServico, editarServico, vitrine, criarBarbeiro, equipe } from './catalogo.js';
import { definirExpediente, bloquear, desbloquear } from './expediente.js';
import { tratarMembroAceito } from './membros.js';
import { RecusaDeCatalogo } from './erros.js';
import { pool } from './db.js';

const SEGREDO = process.env.JWT_SEGREDO ?? 'segredo-de-desenvolvimento';

export const app = express();
app.use(tirarPrefixo('cat'));

const metricas = criarMetricas();
app.use(metricas.middleware);
app.get('/metricas', metricas.handler);
metricas.medirOutbox(() => idadeDaPendenciaMaisAntiga(pool));
app.use(express.json());

app.use((req, res, next) => {
  res.set({
    'Access-Control-Allow-Origin': process.env.ORIGEM_PERMITIDA ?? 'http://localhost:5173',
    'Access-Control-Allow-Headers': 'Content-Type, Authorization',
    'Access-Control-Allow-Methods': 'GET, POST, PUT, DELETE, OPTIONS',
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
    return next(new RecusaDeCatalogo('nao_autenticado', 'Entre para continuar'));
  }
}

/** Id de rota validado antes do banco: link errado é 400, não 500. */
const id = (req) => z.string().uuid().parse(req.params.id);

const hora = z.string().regex(/^\d{2}:\d{2}$/, 'use HH:MM');
// Bloqueio é um instante, não uma hora de parede: sem o fuso explícito,
// "12:00" seria lido no fuso do servidor — UTC no contêiner — e o
// bloqueio cairia três horas antes do que o barbeiro marcou.
const instante = z.string().datetime({ offset: true });

const ETIQUETAS = [
  'corte', 'barba', 'sobrancelha', 'lavagem', 'pezinho',
  'hidratacao', 'pigmentacao', 'luzes', 'limpeza_pele', 'infantil',
];

const camposServico = {
  nome: z.string().min(2).max(120),
  descricao: z.string().max(400).nullable(),
  // `int()`: preço em centavos. Recusado aqui, a fração nem chega ao
  // domínio — que recusa de novo, para quem o chamar por outro caminho.
  precoCentavos: z.number().int().min(0),
  aPartirDe: z.boolean(),
  duracaoMin: z.number().int().positive().max(480),
  fotoUrl: z.string().url().max(400).nullable(),
  ordem: z.number().int(),
  inclui: z.array(z.enum(ETIQUETAS)).max(ETIQUETAS.length),
};

const esquemaNovoServico = z.object({
  idBarbearia: z.string().uuid(),
  ...camposServico,
}).partial({
  descricao: true, aPartirDe: true, fotoUrl: true, ordem: true, inclui: true,
});

const esquemaEdicaoServico = z.object({ ...camposServico, ativo: z.boolean() }).partial();

const esquemaBarbeiro = z.object({
  idBarbearia: z.string().uuid(),
  nome: z.string().min(2).max(120),
  idConta: z.string().uuid().optional(),
  fotoUrl: z.string().url().max(400).optional(),
  comissaoPct: z.number().int().min(0).max(100).optional(),
  fazTodos: z.boolean().optional(),
  servicos: z.array(z.string().uuid()).max(100).optional(),
});

app.get('/saude', (_req, res) => res.json({ servico: 'cat', ok: true }));

app.post('/servicos', exigirSessao, async (req, res, next) => {
  try {
    res.status(201).json(await criarServico(req.conta, esquemaNovoServico.parse(req.body)));
  } catch (e) { next(e); }
});

/** Vitrine sem sessão: o cliente escolhe o corte antes de criar conta. */
app.get('/barbearias/:id/servicos', async (req, res, next) => {
  try {
    res.json(await vitrine(id(req)));
  } catch (e) { next(e); }
});

app.put('/servicos/:id', exigirSessao, async (req, res, next) => {
  try {
    res.json(await editarServico(req.conta, id(req), esquemaEdicaoServico.parse(req.body)));
  } catch (e) { next(e); }
});

app.post('/barbeiros', exigirSessao, async (req, res, next) => {
  try {
    res.status(201).json(await criarBarbeiro(req.conta, esquemaBarbeiro.parse(req.body)));
  } catch (e) { next(e); }
});

app.get('/barbearias/:id/barbeiros', async (req, res, next) => {
  try {
    res.json(await equipe(id(req)));
  } catch (e) { next(e); }
});

app.put('/barbeiros/:id/expediente', exigirSessao, async (req, res, next) => {
  try {
    const { faixas } = z.object({
      faixas: z.array(z.object({
        diaDaSemana: z.number().int().min(0).max(6),
        comecaEm: hora,
        terminaEm: hora,
      })).max(50),
    }).parse(req.body);
    res.json(await definirExpediente(req.conta, id(req), faixas));
  } catch (e) { next(e); }
});

app.post('/barbeiros/:id/bloqueios', exigirSessao, async (req, res, next) => {
  try {
    const d = z.object({
      comecaEm: instante,
      terminaEm: instante,
      motivo: z.string().max(120).optional(),
    }).parse(req.body);
    res.status(201).json(await bloquear(req.conta, id(req), d));
  } catch (e) { next(e); }
});

app.delete('/bloqueios/:id', exigirSessao, async (req, res, next) => {
  try {
    res.json(await desbloquear(req.conta, id(req)));
  } catch (e) { next(e); }
});

app.use((erro, _req, res, _next) => {
  if (erro instanceof z.ZodError) {
    return res.status(400).json({ codigo: 'dados_invalidos', detalhes: erro.issues });
  }

  if (erro instanceof RecusaDeCatalogo) {
    // 409 quando é o estado atual da agenda que recusa — outro bloqueio
    // ocupa o período. 422 para o que nunca seria aceito.
    const porCodigo = {
      nao_autenticado: 401,
      sem_permissao: 403,
      nao_encontrado: 404,
      bloqueio_sobreposto: 409,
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
  const porta = Number(process.env.PORTA ?? 3003);
  app.listen(porta, () => console.log(`cat ouvindo em :${porta}`));

  // A fila de `membro_aceito` ainda não existe no inventário de
  // mensageria (infra/), que é de outra frente. Sem a URL, o serviço sobe
  // e atende; só a cópia de membros não se atualiza sozinha.
  if (process.env.URL_FILA_MEMBRO_ACEITO) {
    criarConsumidor({ urlFila: process.env.URL_FILA_MEMBRO_ACEITO, tratar: tratarMembroAceito })
      .iniciar();
  } else {
    console.warn('cat: URL_FILA_MEMBRO_ACEITO ausente — membro_espelho não será atualizado');
  }

  // Tira da outbox o que foi gravado na transação. Sem isto o padrão
  // fica pela metade: evento gravado e nunca publicado.
  ligarPublicador({ servico: 'cat', pool, eventos: ['expediente_mudou'] });
}
