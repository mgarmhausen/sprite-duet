# Contributing to SpriteDuet

Thanks for your interest in SpriteDuet! Bug reports, ideas, and pull requests are welcome.

## Before you start

- For anything larger than a small fix, please open an issue first so we can agree on the approach.
- Check the [prototype scope](README.md#prototype-scope). Features listed there as out of scope are welcome, but should be discussed in an issue before you build them.
- Report security problems privately. See [SECURITY.md](SECURITY.md).

## Development setup

You'll need Node.js 24, npm, Git, and Google Chrome (for the browser tests).

```sh
npm ci
npm run setup   # downloads, patches, and builds the pinned Scratch editor
npm start
```

`npm run setup` only needs to run once. After changing files in `public/`, reload the browser. After changing `server/`, restart `npm start`.

## Changing the Scratch editor

Keep changes to `research/scratch-editor` in patch files under `patches/`, so they are reviewable and survive a fresh setup:

1. Edit the files in `research/scratch-editor`.
2. Save the change as a patch, for example `git -C research/scratch-editor diff -- packages/scratch-gui > patches/my-change.patch`. Patches are applied in file-name order.
3. Run `npm run build` and the browser tests.

To move to a newer Scratch commit, update `SCRATCH_COMMIT` in `scripts/editor.mjs`, delete `research/scratch-editor`, run `npm run setup`, and refresh any patch that no longer applies.

## Checks

Run these before opening a pull request:

```sh
npm run lint
npm test
npm run test:browser   # needs the built editor from `npm run setup`
```

CI runs `npm run lint`, `npm test`, and `npm run test:browser` on every pull request. The browser job caches the built Scratch editor and rebuilds it only when `scripts/editor.mjs`, the build scripts, or `patches/` change. If it fails, the Playwright screenshots and traces are attached to the run as `playwright-results`.

## Code style

- The repository uses ES modules and 4-space indentation. [`.editorconfig`](.editorconfig) sets the basics for your editor.
- `npm run lint` uses ESLint. `npm run lint:fix` fixes what it can automatically.
- Keep user-facing text in [`public/i18n.js`](public/i18n.js) and add both the English and the German string.
- Write code, comments, commit messages, and documentation in English.
- Browser tests run with an English locale. Look up interface text with `text(locale, key)` from [`test/browser/helpers.js`](test/browser/helpers.js) instead of hardcoding it.

## Pull requests

- Keep each pull request focused on one change.
- Add or update tests for behavior changes: server logic in `test/server.test.mjs`, collaboration behavior in `test/browser/`.
- Update the README when you change setup, features, or architecture, and add a line to [CHANGELOG.md](CHANGELOG.md) under "Unreleased".

## License

SpriteDuet is licensed under [AGPL-3.0-only](LICENSE). By contributing, you agree that your contributions are licensed under the same license.
