# SpriteDuet

A live coding playground for two, built on the open-source Scratch editor.

Open the same private project in two browsers to code together. Each person can see the other's named cursor and a preview of the block they are dragging. SpriteDuet shares block edits and saves them on the server.

## Getting started

You'll need Node.js 24, npm, and Git. The browser test suite uses Google Chrome.

```sh
npm ci
npm run setup
npm start
```

Open [http://127.0.0.1:4173](http://127.0.0.1:4173). The setup command downloads the pinned Scratch editor, installs its dependencies, and builds it. Once setup is complete, use `npm start` to run the app again.

1. Select **Start a shared project** and enter a nickname.
2. Select **Invite a friend** to copy the private room link. Open it in a second browser window or on another computer and choose a different nickname.
3. Move blocks, drag new blocks from the palette, or edit a number. The other person can see your cursor and the preview as you drag.
4. Use the green flag to run the project in your browser. Select **↓ .sb3** to export a standard Scratch project file.

### Play on two computers

By default, the server listens on `127.0.0.1:4173`. Set `HOST` as shown below to make it reachable from another computer on your trusted local network.

```powershell
# PowerShell
$env:HOST='0.0.0.0'
npm start
```

```sh
# macOS or Linux
HOST=0.0.0.0 npm start
```

On both computers, open `http://<server-lan-ip>:4173` so the invite link points to an address both can reach. Windows may ask you to allow local network access. Set `PORT` to use a different port. To collaborate from separate households, deploy the app to a server with HTTPS.

### Server settings

| Variable | Default | Purpose |
| --- | --- | --- |
| `HOST` | `127.0.0.1` | Address to listen on. |
| `PORT` | `4173` | Port to listen on. |
| `MAX_ROOMS` | `10000` | Maximum number of rooms stored in `data/`. New rooms are refused with HTTP 503 once it is reached. |
| `ROOMS_PER_ADDRESS` | `30` | Rooms one client address may create within 10 minutes. Further requests get HTTP 429. |
| `ROOM_RETENTION_DAYS` | unset | Delete rooms whose files have not changed for this many days. Checked at startup and hourly. Unset keeps rooms forever. |
| `TRUST_PROXY` | unset | Set to `1` behind a reverse proxy so the room limit uses the last `X-Forwarded-For` address instead of the proxy's. |

## Features

- The home page, join dialog, and editor are available in English and German. The app starts in German when the browser prefers German and in English otherwise. It remembers your choice. Changing languages in the editor waits for pending saves before reopening the same room.
- Private rooms support up to two simultaneous connections and use random 144-bit invite links.
- Named, color-coded cursors update up to 25 times per second while moving. Drag previews include new blocks from the palette. The app sanitizes SVG previews before displaying them.
- Workspace coordinates keep previews aligned at different zoom levels and scroll positions. You can also follow the other person's view.
- Outside the code area, the other person's cursor also shows over the paint editor, the sound waveform, the stage, and the sprite list. Its position is shared relative to that place, so it lands on the same spot when the windows differ in size. The code, costumes, and sounds of a sprite only show the cursor of someone who has the same sprite and tab open.
- A name mark on the sprite list shows which sprite or stage the other person has open, and, when it is the same one you have open, a mark on the tab shows whether they are on Code, Costumes, or Sounds.
- Projects can have several sprites and the stage. Add sprites from the Scratch library, with "Surprise", by painting, or by uploading a file, duplicate, rename, reorder, and delete them, change their position, size, and direction, and drop scripts onto another sprite or the stage. The other person sees each change right away and keeps working on the sprite they had open.
- Costumes, sounds, and backdrops are shared: painting, uploading, recording, choosing from the libraries, editing sounds, duplicating, renaming, reordering, and deleting. New files are stored with the room on the server.
- The Pen, Music, and Makey Makey extensions are shared: when one person adds one, both get its blocks. Extensions that turn on the camera (video and face sensing), need Scratch's online services (text to speech, translate), or need hardware are not offered, because loading them in the other browser would act on the other person's computer.
- Both people can edit different sprites, or a sprite and the stage, at the same time. A short server-side reservation gives one person edit access to each sprite at a time. It clears when editing ends, the connection closes, or the reservation expires.
- The server records block edits in order, confirms them after writing to disk, and recognizes duplicate operations, including retries that arrive while the first attempt is still being saved. The room restores from its starter project and event log after a reload, reconnect, or server restart.
- Rename the project for both by editing its title in the header. The title is kept with the room and names the downloaded file.
- Load a Scratch 3 file (`.sb3`) to replace the project for both. Its costumes and sounds are uploaded to the room. The other person must not be editing at that moment, and the file may only use the shared extensions.
- Export your project as an `.sb3` file or download the application's source code.

## Prototype scope

Both participants can edit the scripts, costumes, and sounds of every sprite and the stage, and manage the sprites themselves. The extensions listed above as not offered, the backpack, and Scratch accounts are outside the current scope. Which costume a sprite shows is not shared, because each browser runs the project separately. Custom blocks ("My Blocks") are shared, including changes to their definition, and so are variables and lists for one sprite or for all sprites.

Participants take turns editing each sprite, including its costumes and sounds, and can watch each other's work as it happens. The reservation passes automatically. The green flag runs the project separately in each browser, with its own keyboard input, stage state, and random values. Changes to block fields are shared when confirmed.

Editing pauses when the connection drops. Reconnecting restores the last confirmed state, so an unconfirmed edit may be lost. Undo uses Scratch's local history and reverts only your own edits: once the other person changes the sprite you are looking at, your undo history for it starts over. Offline collaboration and version restore are outside the current scope.

Anyone with the room link can join. Room files are stored under `data/` on the server, and the room's costumes and sounds under `data/assets/<room id>/`. A room may hold up to 200 MB of files, each up to 10 MB. The prototype is intended for private use. It currently relies on invite links for access and has no parent dashboard or invite revocation. The server limits room creation, unloads idle rooms from memory, and sends a Content-Security-Policy, but it is not hardened for public hosting. The sprite library loads its pictures, costumes, and sounds from Scratch's public asset service (`assets.scratch.mit.edu` and `cdn.assets.scratch.mit.edu`), so browsers contact those servers when someone opens the library or adds a sprite from it.

## Architecture

- `server/index.mjs` serves files and creates rooms. The WebSocket endpoint checks the browser's origin. `PUT /api/rooms/<id>/assets/<md5>.<ext>` stores a costume or sound; the server checks that the name is the file's MD5 and a known type (`svg`, `png`, `jpg`, `wav`, `mp3`). Stored files are served with a sandboxing Content-Security-Policy, so an SVG cannot run scripts.
- `server/rooms.mjs` manages participants, reservations, presence, and the event log. Each room is stored as a snapshot (`<id>.json`, replaced atomically) plus an append-only log (`<id>.log`, one JSON event per line), so saving an edit only appends a line. The log is folded into the snapshot every 500 events and when an idle room is unloaded. Once a room has 200 events since its last project snapshot, the server asks the editing browser for its current project. It accepts the project only if no newer edit exists, and then drops the replaced events, so joining stays fast in long sessions. Each connection may send a burst of 500 messages and then 100 per second; a connection that sends faster is closed, and a real client reconnects and resyncs. Rooms nobody has used for 10 minutes are unloaded from memory and reload from disk on the next visit.
- `public/app.js` embeds the standalone Scratch editor and provides the room interface.
- `public/i18n.js` contains the English and German interface text.
- `public/live-client.js` applies editor events, draws cursors and drag previews, and handles reconnection.
- `public/asset-sync.js` shares costumes, sounds, and backdrops. After a change, it compares each sprite's list of costumes and sounds with the last shared state. If a list differs, it uploads new files to the room's asset store and sends the whole list. The other browser reuses the files it already has and loads the rest from the store, which the editor checks before Scratch's asset service.
- `public/extensions.js` lists the extensions both browsers load together. The server and the client use the same list.
- `public/sprite-sync.js` shares sprite changes and extension loads. It wraps the Scratch VM methods the editor calls to add, duplicate, delete, rename, reorder, and move sprites and to share blocks with another sprite, and it replays the other person's changes.
- `public/editor-fixes.js` works around bugs in the bundled editor. Blockly 12.5.1 fails when Scratch Blocks 2.2.10 edits a custom block whose callers have an empty boolean input; the fix makes `Connection.getShadowDom` handle an input without a block.
- `scripts/build-editor.mjs` builds the editor and exposes its workspace to the app. `scripts/package-source.mjs` creates the source archive.

The app keeps presence updates separate from saved edits. A cursor update names its place: the code area, with workspace coordinates and a drag preview, or another place (`paint`, `waveform`, `assets`, `stage`, `targets`), with the position as a fraction of its size. Which sprite and tab each person has open is sent only when it changes, and the server includes it in the participant list. The recipient displays the preview as an overlay. Shared Scratch events update the project itself. Cursor and preview movements are smoothed between updates. The app samples the block position after Blockly processes the pointer event so the cursor and preview reflect the same movement.

The editing browser determines Blockly's automatic collision corrections. When the receiving browser applies a remote edit, it temporarily suppresses those corrections and flushes pending rendering. Otherwise, detaching a nested block can trigger a delayed `bump` event on the receiving side. The server would reject it as a new edit from that participant, which can cause a repeated reset of the editor.

Scratch saves projects without target IDs, so sprites and the stage are identified by name. Both browsers apply sprite changes in the server's order, so names stay the same in both. A new sprite is sent as its saved definition rather than as the action that created it, because duplicating or adding a sprite creates random IDs.

The VM holds the shared state; the code area only shows it. Each browser's VM receives exactly the events the author's VM received, in the same order. Some edits cannot be replayed in the code area step by step: when a custom block's definition changes, Scratch Blocks rebuilds the affected blocks itself after already reporting each step. The receiving browser applies those edits, and any edit its code area cannot apply, only to the VM and then reloads the code area from the VM.

Loading a project removes the parameter blocks from each custom block's definition header, and the code area creates them again for display, but only when the VM has none of them. Every browser therefore keeps them out of its VM after each edit, as loading does. Otherwise the VM would hold only the ones its own edits created and show an incomplete header after a reload.

Loading a Scratch file replaces the room's project and history at once. The browser loads the file into its own editor, uploads its costumes and sounds, and sends the project (up to 4 MB) with its title. The server accepts it only when the other person holds no reservation and every earlier edit is stored. Each import starts a new project epoch: every edit and snapshot names the epoch it was made in, and the server refuses those from an earlier one, because they refer to blocks and sprites that no longer exist. Both browsers then load the stored project again, as joining does.

Scratch saves number, text, and variable blocks in a compact form without their IDs and gives them random IDs when loading. Before a browser sends a sprite or a project snapshot, it restores those blocks with the IDs from its own editor, so both browsers can apply later changes to the same fields. New blocks receive shared IDs from their creation events.

## Building the editor

SpriteDuet uses the [Scratch Foundation's open-source editor](https://github.com/scratchfoundation/scratch-editor) at commit `ee8bd63153def348c3e481220589f47089050960` (GUI and VM 15.3.0, Scratch Blocks 2.2.10). Setup fetches only that commit into the Git-ignored directory `research/scratch-editor`. The commit is pinned in [`scripts/editor.mjs`](scripts/editor.mjs), and setup and build stop with an error if the checkout is at a different commit.

SpriteDuet's changes to the editor live in [`patches/`](patches/). The build applies each patch with `git apply` unless it is already applied, and stops if a patch no longer fits. The current patch adds a `scratch-live-workspace` host event after `this.attachVM()` in `packages/scratch-gui/src/containers/blocks.jsx`. The app receives the workspace, Scratch Blocks, and the VM through that event.

Setup installs Scratch dependencies with `--ignore-scripts` to skip building native graphics test modules on Windows. The prototype disables micro:bit firmware support. It bundles Storage and Task Herder from their TypeScript sources using the loader's `transpileOnly` option. This build may emit an upstream warning about the type-only `AssetId` export.

```sh
npm run build
npm run source
```

The build produces `dist/editor` and `dist/source.tar.gz`. The server warns at startup if either is missing, and `/source.tar.gz` answers with HTTP 503 until the archive exists, because AGPL-3.0 requires offering the source. After editing app files, reload the browser to see the changes and run `npm run source` to refresh the downloadable source archive.

## Testing

```sh
npm run lint
npm test
npm run test:browser
```

Server tests cover room limits, edit reservations, persistence, duplicate operations, sprite operations, the asset store, the project title, project imports, cursor places and open-sprite views, and presence isolation. Browser tests use separate Chrome sessions to cover cursor and preview movement, dragging blocks out of existing stacks, changing values, duplicating, renaming, moving, and deleting sprites, editing two sprites at once, editing the stage, painting and uploading costumes, sharing sounds and backdrops, adding extensions, making, editing, and running custom blocks, variable and list scopes, undo, the project title, loading Scratch files, cursors and marks outside the code area, switching languages, reconnecting, and exporting projects. Screenshots are saved under `test-results/`.

The browser suite uses a running server on port 4173 or starts one if needed. In CI (`CI` set), it always starts its own server and retries a failed test once. Set `SPRITE_DUET_TEST_PORT` to run it on a separate port.

## Contributing

Contributions are welcome. See [CONTRIBUTING.md](CONTRIBUTING.md) for the development workflow and [CODE_OF_CONDUCT.md](CODE_OF_CONDUCT.md) for community guidelines. Please report security issues privately as described in [SECURITY.md](SECURITY.md).

## License and credits

SpriteDuet is distributed under [AGPL-3.0-only](LICENSE). It is an independent project with no affiliation with or endorsement from the Scratch Foundation. The Scratch source retains its upstream license, copyright, and trademark notices.

The app serves the complete corresponding source at `/source`, including the modified Scratch editor and build instructions. The archive excludes room data, Git metadata, build output, and installed dependencies.

### Acknowledgments

Thanks to the contributors to [Blocklive / LiveScratch](https://github.com/BlockliveScratch/Blocklive). Their project served as a technical reference for sharing Scratch block edits between browsers. SpriteDuet implements that synchronization independently.
