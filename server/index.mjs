import http from 'node:http';
import path from 'node:path';
import {fileURLToPath} from 'node:url';
import {readFile, stat} from 'node:fs/promises';
import {WebSocketServer} from 'ws';
import {Rooms} from './rooms.mjs';
import {translate} from '../public/i18n.js';

const root = fileURLToPath(new URL('../', import.meta.url));
const MIME = {'.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.mjs': 'text/javascript; charset=utf-8', '.css': 'text/css', '.svg': 'image/svg+xml', '.png': 'image/png', '.wav': 'audio/wav', '.mp3': 'audio/mpeg', '.json': 'application/json', '.txt': 'text/plain; charset=utf-8'};

export function createApp({dataDir = path.join(root, 'data')} = {}) {
    const rooms = new Rooms(dataDir);
    const server = http.createServer(async (req, res) => {
        try {
            const url = new URL(req.url, 'http://localhost');
            res.setHeader('X-Content-Type-Options', 'nosniff');
            res.setHeader('Referrer-Policy', 'no-referrer');
            if (url.pathname === '/api/health') {
                res.writeHead(200, {'Content-Type': 'application/json'}).end(JSON.stringify({ok: true}));
                return;
            }
            if (url.pathname === '/api/rooms' && req.method === 'POST') {
                const origin = req.headers.origin;
                if (origin && new URL(origin).host !== req.headers.host) return res.writeHead(403).end();
                const room = await rooms.create();
                return res.writeHead(201, {'Content-Type': 'application/json'}).end(JSON.stringify({id: room.id, path: `/room/${room.id}`}));
            }
            let base = path.join(root, 'public');
            let relative = url.pathname === '/' || /^\/room\/[a-zA-Z0-9_-]{24}$/.test(url.pathname) ? 'index.html' : decodeURIComponent(url.pathname).slice(1);
            if (url.pathname.startsWith('/editor/')) {
                base = path.join(root, 'dist/editor');
                relative = decodeURIComponent(url.pathname).slice('/editor/'.length);
            }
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
                const archive = await readFile(path.join(root, 'dist/source.tar.gz'));
                res.writeHead(200, {'Content-Type': 'application/gzip', 'Content-Disposition': 'attachment; filename="sprite-duet-source.tar.gz"'}).end(archive);
                return;
            }
            const filename = path.resolve(base, relative);
            if (!filename.startsWith(`${base}${path.sep}`)) return res.writeHead(403).end();
            if (!(await stat(filename)).isFile()) return res.writeHead(404).end();
            const contents = await readFile(filename);
            res.writeHead(200, {'Content-Type': MIME[path.extname(filename)] || 'application/octet-stream', 'Cache-Control': 'no-cache'}).end(contents);
        } catch (error) {
            if (error.code !== 'ENOENT') console.error('HTTP request failed', error);
            res.writeHead(error.code === 'ENOENT' ? 404 : 500).end('Datei nicht gefunden.');
        }
    });
    const wss = new WebSocketServer({noServer: true, maxPayload: 1024 * 1024});
    server.on('upgrade', async (req, socket, head) => {
        try {
            const url = new URL(req.url, 'http://localhost');
            if (url.pathname !== '/live' || (req.headers.origin && new URL(req.headers.origin).host !== req.headers.host)) return socket.destroy();
            const room = await rooms.get(url.searchParams.get('room'));
            if (!room) return socket.destroy();
            wss.handleUpgrade(req, socket, head, ws => {
                const client = rooms.attach(room, ws, url.searchParams.get('name'));
                if (!client) {
                    ws.send(JSON.stringify({type: 'full', error: 'Dieser Raum ist für zwei Kinder. Schließe eine andere Sitzung und versuche es erneut.'}));
                    ws.close(4003);
                    return;
                }
                rooms.send(client, {type: 'welcome', id: client.id, participants: rooms.participants(room), locks: rooms.locks(room)});
                rooms.broadcast(room, {type: 'participants', participants: rooms.participants(room)});
                let chain = Promise.resolve();
                ws.on('message', data => {
                    let message;
                    try { message = JSON.parse(data.toString()); } catch { return ws.close(1007); }
                    if (!message || typeof message !== 'object' || Array.isArray(message)) return ws.close(1007);
                    // Presence bypasses disk writes so a moving pointer stays responsive.
                    if (message.type === 'presence') rooms.handle(room, client, message).catch(console.error);
                    else chain = chain.then(() => rooms.handle(room, client, message)).catch(error => {
                        console.error('Room message failed', room.id, error);
                        rooms.send(client, {type: 'error', requestId: message.requestId, code: 'saveFailed', error: 'Die Aktion konnte nicht gespeichert werden.'});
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
    timer.unref();
    server.on('close', () => {clearInterval(timer); wss.close();});
    return {server, rooms, wss};
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
    const port = Number(process.env.PORT || 4173);
    const host = process.env.HOST || '127.0.0.1';
    const {server} = createApp();
    server.listen(port, host, () => console.log(`SpriteDuet läuft: http://${host === '0.0.0.0' ? 'localhost' : host}:${port}`));
}
