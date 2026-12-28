import js from '@eslint/js';
import globals from 'globals';
import tseslint from 'typescript-eslint';

export default tseslint.config(
  js.configs.recommended,
  ...tseslint.configs.recommended,
  {
    // Server-side Node code (default for the whole project)
    languageOptions: {
      sourceType: 'module',
      ecmaVersion: 2024,
      globals: {
        ...globals.node,
        ...globals.es2024,
      },
    },
    rules: {
      // Allow intentionally-unused params/vars marked with a leading underscore
      'no-unused-vars': ['error', { args: 'after-used', argsIgnorePattern: '^_', varsIgnorePattern: '^_' }],
    },
  },
  {
    // Plain JS files: the TS parser is used globally, but TS-specific rules
    // must not leak into JS. The base no-unused-vars above already allows
    // underscore-prefixed names; `this` aliasing is a Mongoose hook pattern.
    files: ['**/*.js'],
    rules: {
      '@typescript-eslint/no-unused-vars': 'off',
      '@typescript-eslint/no-this-alias': 'off',
    },
  },
  {
    // Browser-bundled front-end code (jQuery, DOM, web push)
    files: ['src/public/**/*.js'],
    languageOptions: {
      globals: {
        ...globals.browser,
        $: 'readonly',
        jQuery: 'readonly',
      },
    },
  },
  {
    // Service worker runtime
    files: ['src/public/sw.js'],
    languageOptions: {
      globals: {
        ...globals.serviceworker,
      },
    },
  },
  {
    // Shared browser globals in the multi-script front-end bundle (main.js)
    files: ['src/public/main.js'],
    languageOptions: {
      globals: {
        swRegistration: 'writable',
        applicationServerPublicKey: 'writable',
        isSubscribed: 'writable',
      },
    },
  },
  {
    // Bun/Jest-style test globals
    files: ['src/__tests__/**/*.js'],
    languageOptions: {
      globals: {
        ...globals.node,
        describe: 'readonly',
        test: 'readonly',
        it: 'readonly',
        expect: 'readonly',
        jest: 'readonly',
        beforeAll: 'readonly',
        beforeEach: 'readonly',
        afterEach: 'readonly',
        afterAll: 'readonly',
      },
    },
  },
  {
    // React/Vite client (TypeScript / TSX, browser DOM)
    files: ['client/**/*.ts', 'client/**/*.tsx'],
    languageOptions: {
      parser: tseslint.parser,
      parserOptions: {
        ecmaVersion: 2024,
        sourceType: 'module',
        ecmaFeatures: { jsx: true },
      },
      globals: {
        ...globals.browser,
        ...globals.es2024,
      },
    },
    plugins: {
      '@typescript-eslint': tseslint.plugin,
    },
    rules: {
      // Mirror the server rule: allow intentionally-unused params/vars marked with
      // a leading underscore (e.g. _req in handlers).
      // The base rule flags type-only parameter names in interfaces
      // (e.g. `onTogglePaid: (bill: ...) => ...`), so disable it here and
      // rely on the TypeScript-aware rule instead.
      'no-unused-vars': 'off',
      '@typescript-eslint/no-unused-vars': ['error', { args: 'after-used', argsIgnorePattern: '^_', varsIgnorePattern: '^_' }],
    },
  },
  {
    // Client tests (bun:test)
    files: ['client/**/*.test.ts', 'client/**/*.test.tsx'],
    languageOptions: {
      globals: {
        describe: 'readonly',
        test: 'readonly',
        it: 'readonly',
        expect: 'readonly',
        mock: 'readonly',
        beforeAll: 'readonly',
        beforeEach: 'readonly',
        afterEach: 'readonly',
        afterAll: 'readonly',
      },
    },
  },
  {
    ignores: ['node_modules/**', 'downloads/**', '.credentials/**', 'dist/**'],
  },
);
