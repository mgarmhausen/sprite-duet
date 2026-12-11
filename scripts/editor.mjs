// Shared settings for the pinned Scratch editor used by setup, build, and source packaging.
import {spawnSync} from 'node:child_process';
import {readdirSync} from 'node:fs';
import {fileURLToPath} from 'node:url';
import path from 'node:path';

export const root = fileURLToPath(new URL('../', import.meta.url));
export const SCRATCH_REPOSITORY = 'https://github.com/scratchfoundation/scratch-editor.git';
export const SCRATCH_COMMIT = 'ee8bd63153def348c3e481220589f47089050960';
export const editor = path.join(root, 'research/scratch-editor');
export const patchesDir = path.join(root, 'patches');

/** Runs a command and exits the process with its status when it fails. Only npm needs a shell on Windows; others keep paths with spaces intact. */
export function run(command, args, {cwd = root, quiet = false} = {}) {
    const result = spawnSync(command, args, {cwd, stdio: quiet ? 'pipe' : 'inherit', encoding: 'utf8', shell: process.platform === 'win32' && command === 'npm', env: {...process.env, HUSKY: '0'}});
    if (result.status !== 0) {
        if (quiet) process.stderr.write(result.stderr || '');
        process.exit(result.status || 1);
    }
    return result.stdout?.trim();
}

/** Runs git and reports whether it succeeded, without exiting. */
export function gitSucceeds(args, cwd) {
    return spawnSync('git', args, {cwd, stdio: 'ignore'}).status === 0;
}

/** Fails with a clear message unless the editor checkout is at the pinned commit. */
export function assertPinnedCommit() {
    const head = run('git', ['rev-parse', 'HEAD'], {cwd: editor, quiet: true});
    if (head !== SCRATCH_COMMIT) {
        console.error(`research/scratch-editor is at ${head}, but SpriteDuet needs ${SCRATCH_COMMIT}.`);
        console.error('Delete research/scratch-editor and run `npm run setup` again, or check out the pinned commit yourself.');
        process.exit(1);
    }
}

/** Applies each patch in patches/ unless it is already applied. Fails if a patch neither applies nor is applied. */
export function applyPatches() {
    for (const name of readdirSync(patchesDir).filter(file => file.endsWith('.patch')).sort()) {
        const patch = path.join(patchesDir, name);
        if (gitSucceeds(['apply', '--reverse', '--check', patch], editor)) continue;
        if (!gitSucceeds(['apply', '--check', patch], editor)) {
            console.error(`Patch ${name} does not apply to research/scratch-editor. The checkout may have local changes.`);
            process.exit(1);
        }
        run('git', ['apply', patch], {cwd: editor});
        console.log(`Applied ${name}`);
    }
}
