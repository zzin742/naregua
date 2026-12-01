import { defineConfig } from 'vite';

export default defineConfig({
  server: {
    port: 5173,
    proxy: {
      // Redireciona chamadas de API para o gateway (porta 3000)
      '/agd': 'http://localhost:3000',
      '/ava': 'http://localhost:3000',
      '/pag': 'http://localhost:3000',
      '/auth': 'http://localhost:3000',
      '/bar': 'http://localhost:3000',
      '/cat': 'http://localhost:3000',
    },
  },
});
