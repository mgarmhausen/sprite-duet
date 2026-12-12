# Changelog

All notable changes to SpriteDuet are documented here. The format follows [Keep a Changelog](https://keepachangelog.com/en/1.1.0/), and the project uses [Semantic Versioning](https://semver.org/).

## Unreleased

### Added

- The other person's cursor also shows over the paint editor, the sound waveform, the stage, and the sprite list, at the same relative spot. Name marks on the sprite list and the editor tabs show which sprite and tab the other person has open.
- The project title can be edited by both people in the header. It is kept with the room, shown in the browser tab, and names the downloaded `.sb3` file.
- Loading a Scratch 3 file (`.sb3`) replaces the project for both people after a confirmation. Its costumes and sounds are uploaded to the room. The server accepts it only while the other person is not editing, and the file may only use shared extensions. Edits made against the replaced project are refused.
- Custom blocks can be edited by both people: adding or changing inputs reaches the other browser, also after a project snapshot or reload. Variables and lists keep their scope (for this sprite only or for all sprites) in both browsers.
- Shared extensions: adding Pen, Music, or Makey Makey loads it in both browsers. Extensions that use the camera, online services, or hardware are hidden in the extension library and refused, and the server accepts only shared extensions in operations and project snapshots.
- Shared costumes, sounds, and backdrops: painting, uploading, recording, the libraries, sound editing, duplicating, renaming, reordering, and deleting. Painting and uploading sprites are available again. Files are stored per room on the server under their MD5 (`PUT`/`GET /api/rooms/<id>/assets/<md5>.<ext>`, up to 10 MB each and 200 MB per room) and are deleted with the room.
- Shared sprites and stage: both people can add sprites from the library or with "Surprise", duplicate, rename, reorder, and delete them, change their position, size, and direction, drop scripts onto another sprite or the stage, and edit the stage's scripts. Different sprites can be edited at the same time. The server checks each sprite change against the project's current sprites.
- Contributing guide, security policy, code of conduct, and issue and pull request templates.
- GitHub Actions CI that runs ESLint, the server tests, and the browser tests. The browser job caches the Scratch editor build.
- ESLint configuration and `npm run lint`.
- `.editorconfig`.
- Server limits on room creation: `ROOMS_PER_ADDRESS` per client address within 10 minutes (HTTP 429) and `MAX_ROOMS` in total (HTTP 503). `TRUST_PROXY=1` reads the client address from `X-Forwarded-For`.
- Content-Security-Policy and Cross-Origin-Opener-Policy headers.
- Idle rooms are unloaded from memory after 10 minutes.
- Long sessions are folded into a project snapshot: after 200 events, the server asks the editing browser for its project and drops the events it replaces, so joining replays few events.
- `ROOM_RETENTION_DAYS` deletes rooms unchanged for that many days. Rooms are kept forever by default.
- Connections that send messages faster than a burst of 500 and then 100 per second are closed.
- `patches/` holds SpriteDuet's changes to the Scratch editor. The build applies them with `git apply` instead of a string replacement.
- The server warns at startup when the editor build or the source archive is missing, and `/source.tar.gz` returns HTTP 503 until the archive is built.

### Changed

- WebSocket messages may be up to 4 MB plus overhead, so an imported project fits in one message.
- Undo reverts only your own edits: once the other person changes the sprite you are looking at, your undo history for it starts over.
- An edit the code area cannot apply step by step is applied to the VM, and the code area reloads from it, instead of stopping collaboration.
- The Content-Security-Policy allows images and requests from Scratch's public asset service for the sprite library.
- Sprites and project snapshots are sent with the IDs of their number, text, and variable blocks, so both browsers keep the same IDs. Before, a project snapshot gave those blocks new IDs when loaded, and later field changes could miss them.
- Room edits are appended to a per-room log instead of rewriting the whole room file for every edit. Existing room files load unchanged.
- The server validates the structure of the starter project, limits single edits to 256 KB, and forwards only known presence fields.
- Concurrent retries of the same edit are stored once.
- Malformed URLs return 400, and unsupported methods return 405.
- Server error replies carry only a code, which the client translates.
- Remaining German text outside the translations is now English: the default nickname (`Guest`), the source-archive build message, and the test data.
- Setup fetches only the pinned Scratch commit instead of the full history, and setup and build stop if the checkout is at a different commit. The commit is pinned in one place, `scripts/editor.mjs`.
- `tar` is a declared dev dependency instead of being borrowed from the Scratch editor's dependencies.
- Browser tests no longer use fixed sleeps. They wait for the edit reservation to be released, and drag steps are paced by the sender's own update clock and wait until the observer has received each update.
- Browser tests run in English by default and read their UI labels from `public/i18n.js` through a shared helper (`test/browser/helpers.js`). The language-switching test still covers German.
- `public/style.css` is now formatted for readability.
- `package.json` declares the required Node.js version and repository metadata.

### Fixed

- Editing a custom block a second time failed in the bundled editor when a caller had an empty boolean input (Blockly 12.5.1 with Scratch Blocks 2.2.10).
- Editing a custom block's definition stopped the other browser from applying further edits, and the room could no longer be opened.
- After a reload, a custom block's definition header could show only some of its parameters.

### Removed

- The internal German research memo `REPOSITORY-PRUEFUNG.md`.
- Fallback to the legacy `blockfreunde-name` session key.

## 0.1.0

- Initial public release: shared rooms for two people, live cursors and drag previews, edit reservations, persisted event log, English and German interface, `.sb3` export, and source download.
