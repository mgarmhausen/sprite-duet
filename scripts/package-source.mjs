import {createRequire} from 'node:module';
import {fileURLToPath} from 'node:url';
import {mkdirSync} from 'node:fs';
import path from 'node:path';

const root = fileURLToPath(new URL('../', import.meta.url));
const require = createRequire(path.join(root, 'research/scratch-editor/package.json'));
const tar = require('tar');
mkdirSync(path.join(root, 'dist'), {recursive: true});
await tar.c({
    gzip: true,
    file: path.join(root, 'dist/source.tar.gz'),
    cwd: root,
    filter: name => !/(^|\/)(node_modules|\.git|dist|data|test-results|playwright-report)(\/|$)/.test(name.replaceAll('\\', '/'))
}, ['package.json', 'package-lock.json', 'LICENSE', 'README.md', 'public', 'scripts', 'server', 'test', 'playwright.config.js', 'eslint.config.js', 'research/scratch-editor']);
console.log('Source archive including the modified Scratch editor: dist/source.tar.gz');
