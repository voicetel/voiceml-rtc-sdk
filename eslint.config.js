// Flat-config ESLint setup for the VoiceML RTC SDK.
//
// The typescript-eslint recommended rules over the "@eslint/js" baseline.
// The library runs in browsers, so the source globals are the browser's;
// the tests and the build scripts run under Node and get those globals.

import js from '@eslint/js';
import tseslint from 'typescript-eslint';
import globals from 'globals';

export default tseslint.config(
  {
    ignores: [
      'dist/**',
      'coverage/**',
      'node_modules/**',
      '**/*.d.ts',
      'scripts/push-wake/android/**/build/**',
      'scripts/capacitor-smoke/dist/**',
      'scripts/capacitor-smoke/android/**/public/**',
      'scripts/capacitor-smoke/android/**/assets/**',
      'scripts/capacitor-smoke/android/**/build/**',
      'scripts/capacitor-smoke/node_modules/**',
      'examples/**/dist/**',
      'examples/**/node_modules/**',
      'examples/capacitor/android/**',
      'examples/capacitor/ios/**',
    ],
  },
  js.configs.recommended,
  ...tseslint.configs.recommended,
  {
    files: ['src/**/*.ts'],
    languageOptions: {
      globals: { ...globals.browser },
      parserOptions: {
        ecmaVersion: 2022,
        sourceType: 'module',
      },
    },
    // The limit CONTRIBUTING.md sets for the library.
    rules: { complexity: ['error', 10] },
  },
  {
    files: ['tests/**/*.ts'],
    languageOptions: {
      globals: { ...globals.browser, ...globals.node },
    },
    rules: {
      '@typescript-eslint/no-unused-vars': ['warn', { argsIgnorePattern: '^_' }],
    },
  },
  {
    files: ['demo/**/*.js', 'scripts/push-wake/**/www/*.js'],
    languageOptions: {
      globals: { ...globals.browser },
    },
  },
  {
    files: ['scripts/**/*.mjs', 'demo/**/*.mjs', '*.config.js'],
    languageOptions: {
      globals: { ...globals.node },
      parserOptions: {
        ecmaVersion: 2022,
        sourceType: 'module',
      },
    },
  },
  {
    files: ['examples/**/*.{js,mjs,cjs,ts,tsx}'],
    languageOptions: {
      globals: { ...globals.browser },
    },
  },
  {
    files: [
      'examples/token-server/**/*.mjs',
      'examples/electron/main.mjs',
      'examples/cdn-script-tag/check.mjs',
      'examples/electron/preload.cjs',
      'examples/**/vite.config.{js,ts}',
      'examples/**/capacitor.config.ts',
    ],
    languageOptions: {
      globals: { ...globals.node },
    },
  },
  {
    // Electron's sandboxed preload scripts are CommonJS.
    files: ['examples/**/*.cjs'],
    languageOptions: { sourceType: 'commonjs' },
    rules: { '@typescript-eslint/no-require-imports': 'off' },
  },
  {
    // A classic script that uses the CDN bundle's global.
    files: ['examples/cdn-script-tag/*.js'],
    languageOptions: { sourceType: 'script' },
  },
);
