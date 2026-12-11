import {readFileSync, writeFileSync, mkdirSync, copyFileSync} from 'node:fs';
import {createRequire} from 'node:module';
import {fileURLToPath} from 'node:url';
import path from 'node:path';

const root = fileURLToPath(new URL('../', import.meta.url));
const editor = path.join(root, 'research/scratch-editor');
const gui = path.join(editor, 'packages/scratch-gui');
process.chdir(gui);
const blocksPath = path.join(gui, 'src/containers/blocks.jsx');
let source = readFileSync(blocksPath, 'utf8');
const marker = "'scratch-live-workspace'";
if (!source.includes(marker)) {
    const needle = '        this.attachVM();';
    if (!source.includes(needle)) throw new Error('Scratch integration point changed: this.attachVM() missing.');
    source = source.replace(needle, `${needle}\n        // Expose the mounted workspace to the host without React internals.\n        window.dispatchEvent(new CustomEvent('scratch-live-workspace', {\n            detail: {workspace: this.workspace, ScratchBlocks: this.ScratchBlocks, vm: this.props.vm}\n        }));`);
    writeFileSync(blocksPath, source);
}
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
