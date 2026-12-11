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
- **No production hardening.** The server does not limit room creation, does not expire rooms, and does not set a Content-Security-Policy. Run it on a trusted network or behind a reverse proxy with HTTPS and rate limiting.
- **Room data is stored unencrypted** as JSON files under `data/`.
- **The bundled Scratch editor** may load upstream resources or contact upstream services.
