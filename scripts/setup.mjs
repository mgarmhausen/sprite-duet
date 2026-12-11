import {existsSync} from 'node:fs';
import {spawnSync} from 'node:child_process';
import {fileURLToPath} from 'node:url';

const root = fileURLToPath(new URL('../', import.meta.url));
const editor = fileURLToPath(new URL('../research/scratch-editor/', import.meta.url));
const run = (command, args, cwd = root) => {
    const result = spawnSync(command, args, {cwd, stdio: 'inherit', shell: process.platform === 'win32', env: {...process.env, HUSKY: '0'}});
    if (result.status !== 0) process.exit(result.status || 1);
};
if (!existsSync(editor)) {
    run('git', ['clone', 'https://github.com/scratchfoundation/scratch-editor.git', 'research/scratch-editor']);
    run('git', ['checkout', 'ee8bd63153def348c3e481220589f47089050960'], editor);
}
run('npm', ['ci', '--ignore-scripts', '--no-audit', '--no-fund'], editor);
run('node', ['scripts/build-editor.mjs']);
