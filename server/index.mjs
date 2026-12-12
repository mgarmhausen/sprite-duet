import http from 'node:http';
import path from 'node:path';
import {fileURLToPath} from 'node:url';
import {existsSync} from 'node:fs';
import {readFile, stat} from 'node:fs/promises';
import {WebSocketServer} from 'ws';
import {Rooms, ROOM_ID, MAX_ASSET_BYTES, MAX_PROJECT_BYTES} from './rooms.mjs';
import {translate} from '../public/i18n.js';

const root = fileURLToPath(new URL('../', import.meta.url));
const MIME = {'.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.mjs': 'text/javascript; charset=utf-8', '.css': 'text/css', '.svg': 'image/svg+xml', '.png': 'image/png', '.wav': 'audio/wav', '.mp3': 'audio/mpeg', '.json': 'application/json', '.txt': 'text/plain; charset=utf-8'};
const ROOM_PATH = new RegExp(`^/room/${ROOM_ID.source.slice(1, -1)}$`);
const ASSET_PATH = new RegExp(`^/api/rooms/(${ROOM_ID.source.slice(1, -1)})/assets/([^/]+)$`);
const ASSET_TYPES = {svg: 'image/svg+xml', png: 'image/png', jpg: 'image/jpeg', wav: 'audio/wav', mp3: 'audio/mpeg'};
// Uploaded files are served as data only: an SVG opened directly may not run scripts or load anything.
const ASSET_CSP = "default-src 'none'; style-src 'unsafe-inline'; sandbox";

/** Reads a request body up to `limit` bytes. Resolves to null when it is larger. */
function readBody(req, limit) {
    return new Promise((resolve, reject) => {
        const chunks = [];
        let size = 0;
        req.on('data', chunk => {
            size += chunk.length;
            if (size > limit) {
                resolve(null);
                req.destroy();
                return;
            }
            chunks.push(chunk);
        });
        req.on('end', () => resolve(Buffer.concat(chunks)));
        req.on('error', reject);
    });
}
// The Scratch editor sets inline styles and loads costumes and sounds as data: and blob: URLs.
// Its project validation (ajv, via scratch-parser) compiles schemas with `new Function`, which needs 'unsafe-eval'.
// Inline and third-party scripts stay blocked.
// The sprite library shows thumbnails from, and loads costumes and sounds from, Scratch's public asset service.
const CSP = [
    "default-src 'self'",
    "script-src 'self' 'unsafe-eval'",
    "style-src 'self' 'unsafe-inline'",
    "img-src 'self' data: blob: https://cdn.assets.scratch.mit.edu",
    "media-src 'self' data: blob:",
    "font-src 'self' data:",
    "connect-src 'self' https://assets.scratch.mit.edu https://cdn.assets.scratch.mit.edu",
    "worker-src 'self' blob:",
    "object-src 'none'",
    "base-uri 'self'",
    "form-action 'self'",
    "frame-ancestors 'none'"
].join('; ');

const sameOrigin = req => {
    if (!req.headers.origin) return true;
    try {
        return new URL(req.headers.origin).host === req.headers.host;
    } catch {
        return false;
    }
};

const numberFromEnv = (name, fallback) => {
    const value = Number(process.env[name]);
    return Number.isFinite(value) && value > 0 ? value : fallback;
};

/** Lists build outputs the server needs that are missing under `dir`. */
export function missingBuildFiles(dir = root) {
    return ['dist/editor/scratch-gui-standalone.js', 'dist/source.tar.gz'].filter(file => !existsSync(path.join(dir, file)));
}

/** A token bucket: `capacity` tokens, refilled at `perSecond`. `take()` returns false when it is empty. */
export function createTokenBucket({capacity, perSecond}, now = Date.now()) {
    let tokens = capacity;
    let updated = now;
    return {
        take(time = Date.now()) {
            tokens = Math.min(capacity, tokens + (time - updated) / 1000 * perSecond);
            updated = time;
            if (tokens < 1) return false;
            tokens--;
            return true;
        }
    };
}

/** Allows `limit` hits per key within `windowMs`. */
export function createRateLimiter({limit, windowMs}) {
    const hits = new Map();
    return {
        take(key, now = Date.now()) {
            const recent = (hits.get(key) || []).filter(time => now - time < windowMs);
            if (recent.length >= limit) {
                hits.set(key, recent);
                return Math.ceil((recent[0] + windowMs - now) / 1000);
            }
            recent.push(now);
            hits.set(key, recent);
            return 0;
        },
        prune(now = Date.now()) {
            for (const [key, times] of hits) if (!times.some(time => now - time < windowMs)) hits.delete(key);
        }
    };
}

export function createApp({
    dataDir = path.join(root, 'data'),
    maxRooms = numberFromEnv('MAX_ROOMS', 10000),
    roomsPerAddress = numberFromEnv('ROOMS_PER_ADDRESS', 30),
    roomWindowMs = 10 * 60 * 1000,
    idleMs = 10 * 60 * 1000,
    trustProxy = process.env.TRUST_PROXY === '1',
    // Messages per connection: a burst allowance, then a steady rate. Pointer updates alone are at most 25 per second.
    messageRate = {capacity: 500, perSecond: 100},
    retentionDays = numberFromEnv('ROOM_RETENTION_DAYS', 0)
} = {}) {
    const rooms = new Rooms(dataDir, {idleMs});
    const limiter = createRateLimiter({limit: roomsPerAddress, windowMs: roomWindowMs});
    // Behind a reverse proxy every request comes from the proxy, which appends the real client address last.
    const clientAddress = req => (trustProxy && req.headers['x-forwarded-for']?.split(',').at(-1).trim()) || req.socket.remoteAddress;

    const server = http.createServer(async (req, res) => {
        try {
            const url = new URL(req.url, 'http://localhost');
            res.setHeader('X-Content-Type-Options', 'nosniff');
            res.setHeader('Referrer-Policy', 'no-referrer');
            res.setHeader('Content-Security-Policy', CSP);
            res.setHeader('Cross-Origin-Opener-Policy', 'same-origin');
            if (url.pathname === '/api/health') {
                res.writeHead(200, {'Content-Type': 'application/json'}).end(JSON.stringify({ok: true}));
                return;
            }
            if (url.pathname === '/api/rooms') {
                if (req.method !== 'POST') return res.writeHead(405, {Allow: 'POST'}).end();
                if (!sameOrigin(req)) return res.writeHead(403).end();
                if (await rooms.count() >= maxRooms) {
                    console.warn(`Room limit of ${maxRooms} reached. Raise MAX_ROOMS or remove old rooms from the data directory.`);
                    return res.writeHead(503, {'Content-Type': 'application/json'}).end(JSON.stringify({code: 'roomLimit'}));
                }
                const retryAfter = limiter.take(clientAddress(req));
                if (retryAfter) return res.writeHead(429, {'Content-Type': 'application/json', 'Retry-After': String(retryAfter)}).end(JSON.stringify({code: 'tooManyRooms'}));
                const room = await rooms.create();
                return res.writeHead(201, {'Content-Type': 'application/json'}).end(JSON.stringify({id: room.id, path: `/room/${room.id}`}));
            }
            const asset = ASSET_PATH.exec(url.pathname);
            if (asset) {
                const [, id, name] = asset;
                if (!['GET', 'HEAD', 'PUT'].includes(req.method)) return res.writeHead(405, {Allow: 'GET, HEAD, PUT'}).end();
                const room = await rooms.get(id);
                if (!room) return res.writeHead(404).end();
                if (req.method === 'PUT') {
                    if (!sameOrigin(req)) return res.writeHead(403).end();
                    if (Number(req.headers['content-length']) > MAX_ASSET_BYTES) return res.writeHead(413, {Connection: 'close'}).end();
                    const data = await readBody(req, MAX_ASSET_BYTES);
                    if (!data) return res.writeHead(413, {Connection: 'close'}).end();
                    const result = await rooms.putAsset(room, name, data);
                    if (result === 'stored') return res.writeHead(201).end();
                    if (result === 'exists') return res.writeHead(204).end();
                    const status = result === 'assetQuota' ? 507 : 400;
                    return res.writeHead(status, {'Content-Type': 'application/json'}).end(JSON.stringify({code: result}));
                }
                const data = await rooms.readAsset(room, name);
                if (!data) return res.writeHead(404).end();
                res.setHeader('Content-Security-Policy', ASSET_CSP);
                // Assets are named by their content, so they never change.
                res.writeHead(200, {'Content-Type': ASSET_TYPES[name.split('.').pop()], 'Cache-Control': 'private, max-age=31536000, immutable'});
                return res.end(req.method === 'HEAD' ? undefined : data);
            }
            if (req.method !== 'GET' && req.method !== 'HEAD') return res.writeHead(405, {Allow: 'GET, HEAD'}).end();
            if (url.pathname === '/source') {
                const language = url.searchParams.get('lang') === 'de' ? 'de' : 'en';
                const t = key => translate(language, key);
                res.writeHead(200, {'Content-Type': 'text/html; charset=utf-8'}).end(`<!doctype html>
<html lang="${language}"><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">
<title>SpriteDuet · ${t('source')}</title>
<body style="font:16px/1.7 system-ui;max-width:700px;margin:60px auto;padding:20px">
<h1>SpriteDuet · ${t('source')}</h1>
<p>${t('sourceIntro')}</p>
<p><a href="/source.tar.gz">${t('sourceDownload')}</a></p>
<p>${t('sourceContents')}</p>
<p><a href="/editor/LICENSE.txt">${t('license')}</a> · <a href="/">${t('backToApp')}</a></p>
</body></html>`);
                return;
            }
            if (url.pathname === '/source.tar.gz') {
                const file = path.join(root, 'dist/source.tar.gz');
                // AGPL-3.0 requires offering the source, so say clearly when the archive has not been built.
                if (!existsSync(file)) return res.writeHead(503, {'Content-Type': 'text/plain; charset=utf-8'}).end('The source archive has not been built yet. The operator needs to run `npm run source`.');
                const archive = await readFile(file);
                res.writeHead(200, {'Content-Type': 'application/gzip', 'Content-Disposition': 'attachment; filename="sprite-duet-source.tar.gz"'}).end(archive);
                return;
            }
            let base = path.join(root, 'public');
            let relative;
            try {
                relative = url.pathname === '/' || ROOM_PATH.test(url.pathname) ? 'index.html' : decodeURIComponent(url.pathname).slice(1);
                if (url.pathname.startsWith('/editor/')) {
                    base = path.join(root, 'dist/editor');
                    relative = decodeURIComponent(url.pathname).slice('/editor/'.length);
                }
            } catch {
                return res.writeHead(400).end();
            }
            const filename = path.resolve(base, relative);
            if (!filename.startsWith(`${base}${path.sep}`)) return res.writeHead(403).end();
            if (!(await stat(filename)).isFile()) return res.writeHead(404).end();
            const contents = await readFile(filename);
            res.writeHead(200, {'Content-Type': MIME[path.extname(filename)] || 'application/octet-stream', 'Cache-Control': 'no-cache'}).end(contents);
        } catch (error) {
            if (error.code !== 'ENOENT') console.error('HTTP request failed', error);
            if (!res.headersSent) res.writeHead(error.code === 'ENOENT' ? 404 : 500);
            res.end();
        }
    });
    const wss = new WebSocketServer({noServer: true, maxPayload: MAX_PROJECT_BYTES + 64 * 1024});
    server.on('upgrade', async (req, socket, head) => {
        try {
            const url = new URL(req.url, 'http://localhost');
            if (url.pathname !== '/live' || !sameOrigin(req)) return socket.destroy();
            const room = await rooms.get(url.searchParams.get('room'));
            if (!room) return socket.destroy();
            wss.handleUpgrade(req, socket, head, ws => {
                const client = rooms.attach(room, ws, url.searchParams.get('name'));
                if (client === undefined) {
                    // The room was unloaded between lookup and upgrade. The client reconnects and loads it again.
                    ws.close(1013);
                    return;
                }
                if (!client) {
                    ws.send(JSON.stringify({type: 'full', code: 'roomFull'}));
                    ws.close(4003);
                    return;
                }
                rooms.send(client, {type: 'welcome', id: client.id, participants: rooms.participants(room), locks: rooms.locks(room)});
                rooms.broadcast(room, {type: 'participants', participants: rooms.participants(room)});
                let chain = Promise.resolve();
                const bucket = createTokenBucket(messageRate);
                ws.on('message', data => {
                    // A client sending faster than any editor would is disconnected. A real client reconnects and resyncs.
                    if (!bucket.take()) return ws.close(1008);
                    let message;
                    try { message = JSON.parse(data.toString()); } catch { return ws.close(1007); }
                    if (!message || typeof message !== 'object' || Array.isArray(message)) return ws.close(1007);
                    // Presence bypasses disk writes so a moving pointer stays responsive.
                    if (message.type === 'presence') rooms.handle(room, client, message).catch(console.error);
                    else chain = chain.then(() => rooms.handle(room, client, message)).catch(error => {
                        console.error('Room message failed', room.id, error);
                        rooms.send(client, {type: 'error', requestId: message.requestId, code: 'saveFailed'});
                    });
                });
                ws.on('close', () => rooms.detach(room, client));
                ws.on('error', error => console.warn('WebSocket error', client.id, error.message));
            });
        } catch (error) {
            console.error('Upgrade failed', error);
            socket.destroy();
        }
    });
    const timer = setInterval(() => {
        for (const room of rooms.rooms.values()) rooms.expire(room);
    }, 1000);
    let sweeping = false;
    const sweeper = setInterval(async () => {
        if (sweeping) return;
        sweeping = true;
        limiter.prune();
        try {await rooms.evictIdle();} finally {sweeping = false;}
    }, 60 * 1000);
    timer.unref();
    sweeper.unref();
    let retention;
    if (retentionDays > 0) {
        const removeExpired = () => rooms.deleteExpired(retentionDays * 24 * 60 * 60 * 1000)
            .then(deleted => {if (deleted.length) console.log(`Deleted ${deleted.length} room(s) unchanged for ${retentionDays} days.`);})
            .catch(error => console.error('Could not delete expired rooms', error));
        removeExpired();
        retention = setInterval(removeExpired, 60 * 60 * 1000);
        retention.unref();
    }
    server.on('close', () => {clearInterval(timer); clearInterval(sweeper); clearInterval(retention); wss.close();});
    return {server, rooms, wss};
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
    const port = Number(process.env.PORT || 4173);
    const host = process.env.HOST || '127.0.0.1';
    const missing = missingBuildFiles();
    if (missing.length) {
        console.warn(`Missing build output: ${missing.join(', ')}`);
        console.warn('Run `npm run setup` (or `npm run build` if the editor is already installed). AGPL-3.0 requires serving the source archive at /source.tar.gz.');
    }
    const {server} = createApp();
    server.listen(port, host, () => console.log(`SpriteDuet is running at http://${host === '0.0.0.0' ? 'localhost' : host}:${port}`));
}
