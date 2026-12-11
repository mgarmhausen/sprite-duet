import {randomUUID, randomBytes} from 'node:crypto';
import {mkdir, readFile, writeFile, rename} from 'node:fs/promises';
import path from 'node:path';

const COLORS = ['#7c4dff', '#009e86'];
const EVENT_TYPES = new Set(['create', 'delete', 'move', 'change', 'var_create', 'var_delete', 'var_rename', 'comment_create', 'comment_delete', 'comment_change', 'comment_move', 'comment_resize']);

export class Rooms {
    constructor(directory) {
        this.directory = directory;
        this.rooms = new Map();
        this.loads = new Map();
        this.saveChains = new Map();
    }

    async create() {
        const id = randomBytes(18).toString('base64url');
        const room = {id, project: null, events: [], version: 0, clients: new Map(), locks: new Map()};
        this.rooms.set(id, room);
        await this.save(room);
        return room;
    }

    async get(id) {
        if (!/^[a-zA-Z0-9_-]{24}$/.test(id)) return null;
        if (this.rooms.has(id)) return this.rooms.get(id);
        if (!this.loads.has(id)) this.loads.set(id, (async () => {
            try {
                const stored = JSON.parse(await readFile(path.join(this.directory, `${id}.json`), 'utf8'));
                const room = {...stored, clients: new Map(), locks: new Map()};
                this.rooms.set(id, room);
                return room;
            } catch (error) {
                if (error.code === 'ENOENT') return null;
                throw error;
            } finally {
                this.loads.delete(id);
            }
        })());
        return this.loads.get(id);
    }

    async save(room) {
        const data = JSON.stringify({id: room.id, project: room.project, events: room.events, version: room.version});
        const previous = this.saveChains.get(room.id) || Promise.resolve();
        const next = previous.catch(() => {}).then(async () => {
            await mkdir(this.directory, {recursive: true});
            const file = path.join(this.directory, `${room.id}.json`);
            await writeFile(`${file}.tmp`, data);
            await rename(`${file}.tmp`, file);
        });
        this.saveChains.set(room.id, next);
        return next;
    }

    attach(room, socket, name) {
        if (room.clients.size >= 2) return null;
        const used = new Set([...room.clients.values()].map(client => client.color));
        const client = {id: randomUUID(), socket, name: String(name || 'Gast').trim().slice(0, 24) || 'Gast', color: COLORS.find(color => !used.has(color)), lastPresence: 0};
        room.clients.set(client.id, client);
        return client;
    }

    participants(room) {
        return [...room.clients.values()].map(({id, name, color}) => ({id, name, color}));
    }

    send(client, message) {
        if (client.socket.readyState === 1) client.socket.send(JSON.stringify(message));
    }

    broadcast(room, message, except) {
        for (const client of room.clients.values()) if (client.id !== except) this.send(client, message);
    }

    locks(room) {
        return [...room.locks].map(([target, lock]) => ({target, ...lock}));
    }

    release(room, client, target) {
        for (const [key, lock] of room.locks) if (lock.owner === client.id && (!target || key === target)) room.locks.delete(key);
        this.broadcast(room, {type: 'locks', locks: this.locks(room)});
    }

    detach(room, client) {
        room.clients.delete(client.id);
        this.release(room, client);
        this.broadcast(room, {type: 'left', id: client.id, participants: this.participants(room)});
    }

    expire(room, now = Date.now()) {
        let changed = false;
        for (const [target, lock] of room.locks) if (lock.until < now) {
            room.locks.delete(target);
            this.broadcast(room, {type: 'presence', id: lock.owner, presence: null});
            changed = true;
        }
        if (changed) this.broadcast(room, {type: 'locks', locks: this.locks(room)});
    }

    async handle(room, client, message) {
        if (!message || typeof message.type !== 'string') return;
        const reply = payload => this.send(client, {...payload, requestId: message.requestId});
        if (message.type === 'init') {
            if (!room.project && message.project && Array.isArray(message.project.targets) && message.project.targets.length <= 2) {
                room.project = message.project;
                await this.save(room);
            }
            reply({type: 'state', project: room.project, events: room.events, version: room.version});
        } else if (message.type === 'sync') {
            reply({type: 'state', project: room.project, events: room.events, version: room.version});
        } else if (message.type === 'lock') {
            this.expire(room);
            const target = message.target;
            if (typeof target !== 'string' || !room.project?.targets.some(item => item.name === target)) return reply({type: 'error', code: 'invalidSprite', error: 'Ungültige Figur.'});
            const lock = room.locks.get(target);
            const granted = !lock || lock.owner === client.id;
            if (granted) room.locks.set(target, {owner: client.id, until: Date.now() + 8000});
            reply({type: 'lock-result', granted, target});
            this.broadcast(room, {type: 'locks', locks: this.locks(room)});
        } else if (message.type === 'unlock') {
            this.release(room, client, message.target);
        } else if (message.type === 'event') {
            const {event, target, operationId} = message;
            const duplicate = room.events.find(item => item.operationId === operationId);
            if (duplicate) return reply({type: 'ack', version: duplicate.version, operationId});
            const lock = room.locks.get(target);
            if (!lock || lock.owner !== client.id || lock.until < Date.now()) return reply({type: 'rejected', code: 'busy', error: 'Die Figur wird gerade vom anderen Kind bearbeitet.'});
            if (!event || !EVENT_TYPES.has(event.type) || typeof operationId !== 'string' || operationId.length > 100) return reply({type: 'rejected', code: 'unsupportedEdit', error: 'Diese Aktion wird im Prototyp noch nicht geteilt.'});
            const item = {target, event, operationId, actor: client.id, version: room.version + 1};
            room.events.push(item);
            room.version = item.version;
            lock.until = Date.now() + 8000;
            try {
                await this.save(room);
            } catch (error) {
                console.error('Could not persist room event', room.id, error);
                reply({type: 'error', code: 'saveFailed', error: 'Speichern fehlgeschlagen. Bitte Verbindung prüfen.'});
                return;
            }
            this.broadcast(room, {type: 'event', ...item}, client.id);
            reply({type: 'ack', version: item.version, operationId});
        } else if (message.type === 'presence') {
            const now = Date.now();
            if (now - client.lastPresence < 20 && message.presence) return;
            client.lastPresence = now;
            const p = message.presence;
            if (!p) return this.broadcast(room, {type: 'presence', id: client.id, presence: null}, client.id);
            if (typeof p.target !== 'string' || ![p.x, p.y, p.scale, p.scrollX, p.scrollY].every(Number.isFinite)) return;
            if (p.drag && (typeof p.drag.svg !== 'string' || p.drag.svg.length > 150000 || ![p.drag.x, p.drag.y].every(Number.isFinite))) return;
            const presence = {target: p.target.slice(0, 100), x: p.x, y: p.y, scale: p.scale, scrollX: p.scrollX, scrollY: p.scrollY, down: !!p.down, drag: p.drag || null};
            this.broadcast(room, {type: 'presence', id: client.id, presence}, client.id);
        }
    }
}
