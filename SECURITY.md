# Security policy

## Supported versions

SpriteDuet is a prototype. Only the latest commit on `main` receives security fixes.

## Reporting a vulnerability

Please do not open a public issue for security problems.

Report vulnerabilities privately through GitHub: open the repository's **Security** tab and select **Report a vulnerability**. Include the steps to reproduce, the affected version or commit, and the impact you expect.

You should get a first response within 14 days. Once a fix is available, we'll publish an advisory and credit you unless you prefer otherwise.

## Security model and known limitations

Keep these limits in mind before deploying SpriteDuet. Reports that only restate them are not vulnerabilities, but ideas for improving them are welcome as issues.

- **Access control is the invite link.** Anyone with a room link can join it. Rooms have random 144-bit IDs, but there are no accounts, passwords, or invite revocation.
- **Limited hardening.** The server limits room creation per address and in total, disconnects connections that send messages faster than an editor would, unloads idle rooms, validates the shape and size of incoming data, and sends a Content-Security-Policy. It does not check that Scratch events or project snapshots are semantically valid. A participant can therefore break the shared project for both people, the same as by editing it badly. Run it on a trusted network or behind a reverse proxy with HTTPS.
- **Anyone with the room link can upload files** to the room: costumes and sounds up to 10 MB each and 200 MB per room. The server checks the file name (its MD5) and type, but not the content. Uploaded files are served with `Content-Security-Policy: sandbox` and `X-Content-Type-Options: nosniff`, so an uploaded SVG cannot run scripts when opened directly.
- **The Content-Security-Policy allows `'unsafe-eval'`**, because the Scratch editor compiles its project schema with `new Function`. Inline and third-party scripts are still blocked. Images and network requests may also go to Scratch's public asset service (`assets.scratch.mit.edu` and `cdn.assets.scratch.mit.edu`), which the sprite library uses.
- **Old rooms are kept by default.** Set `ROOM_RETENTION_DAYS` to delete rooms that have not changed for that many days.
- **Room data is stored unencrypted** as JSON and JSON-lines files under `data/`.
- **The bundled Scratch editor** may load upstream resources or contact upstream services.
