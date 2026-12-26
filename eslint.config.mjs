import js from '@eslint/js';
import globals from 'globals';
import tseslint from 'typescript-eslint';

const quiet = {
  'no-empty': ['error', { allowEmptyCatch: true }],
  'no-unused-vars': ['error', { args: 'none', caughtErrors: 'none' }]
};

export default tseslint.config(
  { ignores: ['node_modules/', 'build/', 'dist/', 'dist-desktop/', 'src-tauri/', 'public/vendor/'] },
  js.configs.recommended,
  { files: ['*.js', 'test/*.js', 'electron-builder.config.cjs'], languageOptions: { sourceType: 'commonjs', globals: globals.node }, rules: quiet },
  { files: ['**/*.mjs'], languageOptions: { globals: { ...globals.node, ...globals.browser } }, rules: quiet },
  { files: ['public/**/*.js'], languageOptions: { sourceType: 'module', globals: globals.browser }, rules: quiet },
  { files: ['public/*-worklet.js'], languageOptions: { globals: { ...globals.audioWorklet } } },
  { files: ['public/sw.js'], languageOptions: { sourceType: 'script', globals: globals.serviceworker } },
  {
    files: ['electron/**/*.ts', 'test/electron/**/*.ts'],
    extends: [tseslint.configs.recommended],
    rules: { 'no-empty': ['error', { allowEmptyCatch: true }], 'no-undef': 'off', '@typescript-eslint/no-unused-vars': ['error', { args: 'none', caughtErrors: 'none', varsIgnorePattern: '^_' }] }
  }
);
