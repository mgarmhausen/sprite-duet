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
- **Limited hardening.** The server limits room creation per address and in total, unloads idle rooms, validates the shape and size of incoming data, and sends a Content-Security-Policy. It does not delete old rooms, check that Scratch events are semantically valid, or limit how fast a connected participant can send edits. Run it on a trusted network or behind a reverse proxy with HTTPS.
- **The Content-Security-Policy allows `'unsafe-eval'`**, because the Scratch editor compiles its project schema with `new Function`. Inline and third-party scripts are still blocked.
- **A room's event history is never truncated.** Every edit is kept and replayed when someone joins, so a very long session makes joining slower.
- **Room data is stored unencrypted** as JSON and JSON-lines files under `data/`.
- **The bundled Scratch editor** may load upstream resources or contact upstream services.
