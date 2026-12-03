import { resolve, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { defineConfig } from 'vite';

const __dirname = dirname(fileURLToPath(import.meta.url));

/**
 * O prefixo do caminho decide o serviço de destino.
 *
 * A convenção é `/api/<sigla>`, e ela não foi escolhida aqui: é a que o
 * ALB usa na AWS. A regra do ALB casa `/api/auth/*` e manda para o grupo
 * de destino do AUTH **sem remover o prefixo** — o contêiner recebe
 * `/api/auth/saude`. Quem remove é o próprio serviço, com
 * `tirarPrefixo()` do `packages/shared`. Manter a mesma forma no local
 * faz o ambiente de desenvolvimento parecer com a nuvem; usar `rewrite`
 * aqui esconderia a diferença e ela apareceria só no deploy.
 *
 * Por que não um gateway único: a primeira versão mandava tudo para
 * `localhost:3000`, com o comentário "gateway", e esse gateway não
 * existe no projeto — a porta 3000 só aparece como porta interna do
 * Grafana, publicada em 3030. O efeito era a tela carregar e não trazer
 * dado nenhum.
 */
/**
 * A porta vem do ambiente, com o número de sempre como padrão.
 *
 * O motivo é concreto: nesta máquina contêineres de OUTRO projeto seguram
 * a 3002 e a 3003. O `demo.sh` escolhe a próxima porta livre e passa a
 * escolha por `PORTA_<SIGLA>`. Sem ler daqui, o proxy continuaria
 * apontando para a porta velha e a tela abriria sem trazer dado nenhum --
 * que é o modo silencioso de falhar, justamente o que esta demonstração
 * não pode fazer na frente da banca.
 */
const padrao = {
  auth: 3001,
  bar: 3002,
  cat: 3003,
  agd: 3004,
  ava: 3005,
  pag: 3006,
  ass: 3007,
};

const porta = Object.fromEntries(
  Object.entries(padrao).map(([servico, p]) => [
    servico,
    Number(process.env[`PORTA_${servico.toUpperCase()}`] ?? p),
  ]),
);

const proxy = {};

for (const [servico, p] of Object.entries(porta)) {
  // Chaves como expressão regular, e não como texto.
  //
  // O Vite casa chave de texto por PREFIXO, e isso morde: com a chave
  // `/cat`, o pedido de `/catalogo-semeado.json` -- um arquivo estático
  // da pasta `public` -- era encaminhado para a porta do CAT, que não
  // existe, e voltava 500. O arquivo está no disco e o servidor
  // responde erro; não há como adivinhar isso olhando a tela.
  //
  // O `(/|$)` exige que o nome do serviço termine ali: `/cat/servicos`
  // casa, `/catalogo-semeado.json` não.
  proxy[`^/api/${servico}(/|$)`] = {
    target: `http://localhost:${p}`,
    changeOrigin: true,
  };

  // Compatibilidade: as telas de avaliação e pagamento chamam `/ava` e
  // `/pag`, sem o `/api`. Em vez de editar arquivos de outra frente com
  // o pull request dela aberto, o caminho curto é aceito aqui e
  // reescrito para a forma que o serviço espera. Quando aquelas telas
  // passarem a usar `/api/<sigla>`, este bloco sai.
  proxy[`^/${servico}(/|$)`] = {
    target: `http://localhost:${p}`,
    changeOrigin: true,
    rewrite: (caminho) => `/api${caminho}`,
  };
}

export default defineConfig({
  build: {
    // Três páginas: a da barbearia (avaliações), a do cliente agendando e
    // o painel da barbearia. Sem
    // declarar as entradas, o `vite build` publica só a index e a outra
    // desaparece do pacote — some sem erro, que é o pior modo de falhar.
    rollupOptions: {
      input: {
        index: resolve(__dirname, 'index.html'),
        agendar: resolve(__dirname, 'agendar.html'),
        painel: resolve(__dirname, 'painel.html'),
      },
    },
  },
  server: {
    port: Number(process.env.PORTA_WEB ?? 5173),
    proxy,
  },
});
