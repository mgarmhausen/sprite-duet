import {writeFileSync, mkdirSync, copyFileSync} from 'node:fs';
import {createRequire} from 'node:module';
import path from 'node:path';
import {applyPatches, assertPinnedCommit, editor, root} from './editor.mjs';

const gui = path.join(editor, 'packages/scratch-gui');
assertPinnedCommit();
// patches/ holds SpriteDuet's changes to the editor, such as the event that exposes the mounted workspace.
applyPatches();
process.chdir(gui);
process.env.NODE_ENV = 'production';
process.env.BUILD_TYPE = 'dist-standalone';
process.env.CI = '1';
const require = createRequire(path.join(editor, 'package.json'));
const webpack = require('webpack');
const config = require(path.join(gui, 'webpack.config.js'));
config.context = gui;
config.resolve.alias = {...config.resolve.alias,
    '@scratch/scratch-storage$': path.join(editor, 'packages/scratch-storage/src/index.ts'),
    '@scratch/task-herder$': path.join(editor, 'packages/task-herder/src/index.ts')
};
const configureTypeScript = rule => {
    if (String(rule.loader || '').includes('ts-loader')) rule.options = {...rule.options, transpileOnly: true, compilerOptions: {module: 'esnext', declaration: false}};
    for (const item of rule.use || []) if (typeof item === 'object') configureTypeScript(item);
    for (const item of [...(rule.rules || []), ...(rule.oneOf || [])]) configureTypeScript(item);
};
config.module.rules.forEach(configureTypeScript);
// The hardware download is unrelated to a code-collaboration prototype.
mkdirSync(path.join(gui, 'src/generated'), {recursive: true});
writeFileSync(path.join(gui, 'src/generated/microbit-hex-url.cjs'), "module.exports = '';\n");
config.output.path = path.join(root, 'dist/editor');
config.output.publicPath = '/editor/';
config.devtool = false;
// Keep build memory predictable for a local prototype.
config.optimization = {...config.optimization, minimize: false};
config.performance = {hints: false};
mkdirSync(path.join(root, 'dist/editor'), {recursive: true});
copyFileSync(path.join(editor, 'LICENSE'), path.join(root, 'dist/editor/LICENSE.txt'));
await new Promise((resolve, reject) => {
    webpack(config, (error, stats) => {
        if (error) return reject(error);
        console.log(stats.toString({all: false, errors: true, warnings: true, timings: true}));
        if (stats.hasErrors()) return reject(new Error('Scratch editor build failed.'));
        resolve();
    });
});
await import('./package-source.mjs');
