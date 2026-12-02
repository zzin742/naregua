import { resolve, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { defineConfig } from 'vite';

const __dirname = dirname(fileURLToPath(import.meta.url));

/**
 * As chamadas de API saem com prefixo (`/agd/...`, `/auth/...`) e o Vite
 * as encaminha ao serviço dono do prefixo.
 *
 * Por que não um gateway único: a primeira versão mandava tudo para
 * `localhost:3000`, com o comentário "gateway" — e esse gateway não
 * existe no projeto. A porta 3000 só aparece como porta interna do
 * Grafana, publicada em 3030. O efeito era a tela carregar e não trazer
 * dado nenhum, sem erro visível no navegador além de 504.
 *
 * O prefixo é mantido de propósito: cada serviço já tira o seu com
 * `tirarPrefixo()`, porque na AWS quem roteia é o ALB por caminho. Com
 * `rewrite` aqui, o local deixaria de parecer com a nuvem.
 */
const porta = {
  auth: 3001,
  bar: 3002,
  cat: 3003,
  agd: 3004,
  ava: 3005,
  pag: 3006,
};

export default defineConfig({
  build: {
    // Duas páginas: a da barbearia (avaliações) e a do agendamento. Sem
    // declarar as entradas, o `vite build` publica só a index e a outra
    // desaparece do pacote -- some sem erro, que é o pior modo de falhar.
    rollupOptions: {
      input: {
        index: resolve(__dirname, 'index.html'),
        agendar: resolve(__dirname, 'agendar.html'),
      },
    },
  },
  server: {
    port: 5173,
    proxy: Object.fromEntries(
      Object.entries(porta).map(([servico, p]) => [
        `/${servico}`,
        { target: `http://localhost:${p}`, changeOrigin: true },
      ]),
    ),
  },
});
