import {existsSync, mkdirSync} from 'node:fs';
import {SCRATCH_COMMIT, SCRATCH_REPOSITORY, assertPinnedCommit, editor, run} from './editor.mjs';

if (!existsSync(editor)) {
    // Fetch only the pinned commit instead of the whole history.
    mkdirSync(editor, {recursive: true});
    run('git', ['init', '--quiet'], {cwd: editor});
    run('git', ['remote', 'add', 'origin', SCRATCH_REPOSITORY], {cwd: editor});
    run('git', ['fetch', '--depth', '1', 'origin', SCRATCH_COMMIT], {cwd: editor});
    run('git', ['checkout', '--quiet', 'FETCH_HEAD'], {cwd: editor});
}
assertPinnedCommit();
run('npm', ['ci', '--ignore-scripts', '--no-audit', '--no-fund'], {cwd: editor});
run('node', ['scripts/build-editor.mjs']);
