import js from '@eslint/js';
import globals from 'globals';

export default [
    {ignores: ['node_modules/', 'research/', 'dist/', 'data/', 'test-results/', 'playwright-report/']},
    js.configs.recommended,
    {
        languageOptions: {ecmaVersion: 'latest', sourceType: 'module'}
    },
    {
        files: ['public/**/*.js'],
        languageOptions: {globals: globals.browser}
    },
    {
        files: ['server/**/*.mjs', 'scripts/**/*.mjs', 'test/**/*.mjs', '*.config.js'],
        languageOptions: {globals: globals.node}
    },
    {
        // Browser tests run in Node but pass callbacks to page.evaluate().
        files: ['test/browser/**/*.js'],
        languageOptions: {globals: {...globals.node, ...globals.browser}}
    }
];
