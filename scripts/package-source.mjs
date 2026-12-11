import {mkdirSync} from 'node:fs';
import path from 'node:path';
import * as tar from 'tar';
import {root} from './editor.mjs';

mkdirSync(path.join(root, 'dist'), {recursive: true});
await tar.c({
    gzip: true,
    file: path.join(root, 'dist/source.tar.gz'),
    cwd: root,
    filter: name => !/(^|\/)(node_modules|\.git|dist|data|test-results|playwright-report)(\/|$)/.test(name.replaceAll('\\', '/'))
}, ['package.json', 'package-lock.json', 'LICENSE', 'README.md', 'public', 'scripts', 'server', 'test', 'patches', 'playwright.config.js', 'eslint.config.js', 'research/scratch-editor']);
console.log('Source archive including the modified Scratch editor: dist/source.tar.gz');
