import react from 'eslint-plugin-react';

const globaisNode = {
  process: 'readonly', console: 'readonly', Buffer: 'readonly',
  URL: 'readonly', setTimeout: 'readonly', clearTimeout: 'readonly',
  setInterval: 'readonly', clearInterval: 'readonly',
  setImmediate: 'readonly',
  // globais do Node moderno, usados pela integração com a API externa
  fetch: 'readonly', AbortSignal: 'readonly', AbortController: 'readonly',
  crypto: 'readonly',
};

const globaisNavegador = {
  window: 'readonly', document: 'readonly', fetch: 'readonly',
  localStorage: 'readonly', console: 'readonly', performance: 'readonly',
  URLSearchParams: 'readonly',
  setTimeout: 'readonly', clearTimeout: 'readonly',
  setInterval: 'readonly', clearInterval: 'readonly',
};

export default [
  {
    // backend e scripts
    files: ['services/**/*.js', 'packages/**/*.js', 'testes/**/*.js', 'db/**/*.js', '*.js'],
    languageOptions: { ecmaVersion: 2023, sourceType: 'module', globals: globaisNode },
    rules: {
      'no-undef': 'error',
      // o Express identifica middleware de erro pela aridade de 4 argumentos,
      // então `next` precisa existir mesmo sem ser usado.
      // `ignoreRestSiblings` libera o jeito padrão de montar um objeto
      // SEM um campo — `const { senha, ...resto } = x` —, usado nos
      // testes que mandam corpo incompleto de propósito.
      'no-unused-vars': ['error', { argsIgnorePattern: '^_', ignoreRestSiblings: true }],
    },
  },
  {
    // frontend
    files: ['web/**/*.{js,jsx}'],
    languageOptions: {
      ecmaVersion: 2023,
      sourceType: 'module',
      globals: globaisNavegador,
      parserOptions: { ecmaFeatures: { jsx: true } },
    },
    plugins: { react },
    rules: {
      'no-undef': 'error',
      'no-unused-vars': ['error', { argsIgnorePattern: '^_' }],
      // sem isto o eslint acha que componente usado só dentro do JSX
      // nunca foi usado
      'react/jsx-uses-vars': 'error',
      'react/jsx-uses-react': 'error',
    },
  },
  {
    // O `vite.config.js` mora em `web/`, mas quem o executa é o Node, não o
    // navegador: ele lê `process.env` para descobrir em que porta cada
    // serviço subiu. Com as globais de navegador do bloco acima, `process`
    // vira `no-undef` e o lint reprova código correto. Este bloco vem depois
    // de propósito -- na config plana, o último que casa vence.
    files: ['web/vite.config.js'],
    languageOptions: { ecmaVersion: 2023, sourceType: 'module', globals: globaisNode },
  },
  { ignores: ['node_modules/**', '**/dist/**', 'coverage/**', '**/.venv/**'] },
];
