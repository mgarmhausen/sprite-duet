import {createHash, randomUUID, randomBytes} from 'node:crypto';
import {appendFile, mkdir, readFile, readdir, rename, rm, stat, writeFile} from 'node:fs/promises';
import path from 'node:path';
import {SHARED_EXTENSIONS} from '../public/extensions.js';

const COLORS = ['#7c4dff', '#009e86'];
const EVENT_TYPES = new Set(['create', 'delete', 'move', 'change', 'var_create', 'var_delete', 'var_rename', 'comment_create', 'comment_delete', 'comment_change', 'comment_move', 'comment_resize']);
export const ROOM_ID = /^[a-zA-Z0-9_-]{24}$/;
const LOCK_MS = 8000;
const MAX_EVENT_BYTES = 256 * 1024;
// Adding a sprite sends its whole serialized definition, which can be larger than a block event.
const MAX_OPERATION_BYTES = 768 * 1024;
const MAX_TARGET_NAME = 100;
const MAX_TITLE = 100;
// An imported project arrives in one message, so it may be larger than any single edit.
export const MAX_PROJECT_BYTES = 4 * 1024 * 1024;
const MAX_TARGETS = 50;
// Names Scratch reserves for menus such as "go to mouse-pointer"; a sprite with one of them would be unreachable.
const RESERVED_NAMES = new Set(['_mouse_', '_stage_', '_edge_', '_myself_', '_random_']);
const ROTATION_STYLES = new Set(['all around', 'left-right', "don't rotate"]);
const MAX_SVG_LENGTH = 150000;
// Fold the append-only log back into the snapshot once it gets this long.
const COMPACT_AFTER = 500;
// Ask the editing client for a project snapshot once this many events would be replayed on join.
export const SNAPSHOT_AFTER = 200;
// Operation IDs remembered for duplicate detection. Retries only happen within seconds, so recent ones suffice.
const REMEMBERED_OPERATIONS = 5000;

// Costumes and sounds are stored per room under their MD5, the ID Scratch gives them.
export const ASSET_NAME = /^([0-9a-f]{32})\.(svg|png|jpg|wav|mp3)$/;
export const MAX_ASSET_BYTES = 10 * 1024 * 1024;
const MAX_ROOM_ASSET_BYTES = 200 * 1024 * 1024;

const isObject = value => !!value && typeof value === 'object' && !Array.isArray(value);
const validName = name => typeof name === 'string' && name.length > 0 && name.length <= MAX_TARGET_NAME;

export function validProject(project) {
    if (!isObject(project) || !Array.isArray(project.targets)) return false;
    const {targets} = project;
    if (targets.length < 1 || targets.length > MAX_TARGETS) return false;
    if (!targets.every(target => isObject(target) && validName(target.name) && isObject(target.blocks))) return false;
    if (new Set(targets.map(target => target.name)).size !== targets.length) return false;
    if (project.extensions !== undefined && !(Array.isArray(project.extensions) && project.extensions.every(id => SHARED_EXTENSIONS.has(id)))) return false;
    return targets.filter(target => target.isStage === true).length <= 1;
}

function validEvent(event) {
    if (!isObject(event) || !EVENT_TYPES.has(event.type)) return false;
    return Buffer.byteLength(JSON.stringify(event)) <= MAX_EVENT_BYTES;
}

/** The project's targets by name, in the order the project lists them. */
function targetsOf(project) {
    return new Map((project?.targets || []).map(target => [target.name, {isStage: target.isStage === true}]));
}

/** Updates the server's target list for a sprite operation. Block edits and other operations leave it unchanged. */
function applyToTargets(targets, operation) {
    if (operation.type === 'sprite-add') targets.set(operation.sprite.name, {isStage: false});
    else if (operation.type === 'sprite-delete') targets.delete(operation.target);
    else if (operation.type === 'sprite-rename') {
        targets.delete(operation.target);
        targets.set(operation.name, {isStage: false});
    }
}

/** A project title: text without line breaks, at most MAX_TITLE characters, not only spaces. */
export const validTitle = title => typeof title === 'string' && title.trim().length > 0 && title.length <= MAX_TITLE && !/[\r\n]/.test(title);

/** Updates the room's title for a title operation. */
function applyToRoom(room, operation) {
    if (operation.type === 'project-title') room.title = operation.title;
}

const isSprite = (targets, name) => typeof name === 'string' && targets.get(name)?.isStage === false;
const freeName = (targets, name) => validName(name) && !targets.has(name) && !RESERVED_NAMES.has(name);
const validVariable = variable => isObject(variable) && typeof variable.id === 'string' && typeof variable.name === 'string' && typeof variable.type === 'string';

const MAX_ASSETS_PER_TARGET = 500;
const validAssetName = (name, formats) => {
    const match = ASSET_NAME.exec(name);
    return !!match && formats.includes(match[2]);
};
const validCostume = costume => isObject(costume) && validName(costume.name) && validAssetName(`${costume.assetId}.${costume.dataFormat}`, ['svg', 'png', 'jpg']) &&
    Number.isFinite(costume.rotationCenterX) && Number.isFinite(costume.rotationCenterY) &&
    (costume.bitmapResolution === undefined || [1, 2].includes(costume.bitmapResolution));
const validSound = sound => isObject(sound) && validName(sound.name) && validAssetName(`${sound.assetId}.${sound.dataFormat}`, ['wav', 'mp3']) &&
    Number.isFinite(sound.rate) && Number.isFinite(sound.sampleCount);

function validSpriteInfo(info) {
    if (!isObject(info)) return false;
    return Object.entries(info).every(([key, value]) => {
        if (['x', 'y', 'direction', 'size'].includes(key)) return Number.isFinite(value);
        if (['visible', 'draggable'].includes(key)) return typeof value === 'boolean';
        if (key === 'rotationStyle') return ROTATION_STYLES.has(value);
        return false;
    });
}

/**
 * Checks a sprite operation against the room's current targets.
 * Returns `{lock}` naming the sprite the client must have reserved (or null), or `{error}` with a client error code.
 */
function checkOperation(room, operation) {
    if (!isObject(operation) || Buffer.byteLength(JSON.stringify(operation)) > MAX_OPERATION_BYTES) return {error: 'unsupportedEdit'};
    const {targets} = room;
    const {type, target} = operation;
    if (type === 'extension-add') return SHARED_EXTENSIONS.has(operation.id) ? {lock: null} : {error: 'unsupportedEdit'};
    if (type === 'project-title') return validTitle(operation.title) ? {lock: null} : {error: 'unsupportedEdit'};
    if (type === 'sprite-add') {
        const {sprite} = operation;
        const valid = isObject(sprite) && sprite.isStage !== true && freeName(targets, sprite.name) && isObject(sprite.blocks) &&
            Array.isArray(sprite.costumes) && sprite.costumes.length > 0 && Array.isArray(sprite.sounds);
        if (!valid) return {error: 'invalidSprite'};
        if (targets.size >= MAX_TARGETS) return {error: 'tooManySprites'};
        return {lock: null};
    }
    if (type === 'target-assets') {
        // The full list of a sprite's or the stage's costumes and sounds after a change.
        if (!targets.has(target)) return {error: 'invalidSprite'};
        const {costumes, sounds} = operation;
        const valid = Array.isArray(costumes) && costumes.length > 0 && costumes.length <= MAX_ASSETS_PER_TARGET && costumes.every(validCostume) &&
            Array.isArray(sounds) && sounds.length <= MAX_ASSETS_PER_TARGET && sounds.every(validSound);
        return valid ? {lock: target} : {error: 'unsupportedEdit'};
    }
    if (type === 'blocks-share') {
        // Blocks can be dropped on any sprite or on the stage.
        if (!targets.has(target)) return {error: 'invalidSprite'};
        const {blocks, variables} = operation;
        const valid = Array.isArray(blocks) && blocks.length > 0 && blocks.length <= 5000 && blocks.every(block => isObject(block) && typeof block.id === 'string') &&
            isObject(variables) && ['target', 'stage'].every(key => Array.isArray(variables[key]) && variables[key].every(validVariable));
        return valid ? {lock: target} : {error: 'unsupportedEdit'};
    }
    if (!isSprite(targets, target)) return {error: 'invalidSprite'};
    if (type === 'sprite-delete') return {lock: target};
    if (type === 'sprite-rename') return freeName(targets, operation.name) ? {lock: target} : {error: 'invalidSprite'};
    if (type === 'sprite-reorder') return Number.isInteger(operation.index) && operation.index >= 1 && operation.index < targets.size ? {lock: null} : {error: 'unsupportedEdit'};
    if (type === 'sprite-info') return validSpriteInfo(operation.info) ? {lock: null} : {error: 'unsupportedEdit'};
    return {error: 'unsupportedEdit'};
}

const TABS = new Set(['code', 'costumes', 'sounds']);
// Places outside the code area, where the pointer is a fraction of the place's size.
const PRESENCE_AREAS = new Set(['paint', 'waveform', 'assets', 'stage', 'targets']);

/** Which sprite and tab a participant has open, or null if the message does not describe one. */
function cleanView(view) {
    if (!isObject(view) || typeof view.target !== 'string' || !TABS.has(view.tab)) return null;
    return {target: view.target.slice(0, MAX_TARGET_NAME), tab: view.tab};
}

function cleanPresence(p) {
    if (!isObject(p) || typeof p.target !== 'string' || ![p.x, p.y].every(Number.isFinite)) return null;
    const place = {target: p.target.slice(0, MAX_TARGET_NAME), tab: TABS.has(p.tab) ? p.tab : 'code', down: !!p.down};
    const area = p.area ?? 'code';
    if (PRESENCE_AREAS.has(area)) {
        if (![p.x, p.y].every(value => value >= -1 && value <= 2)) return null;
        return {...place, area, x: p.x, y: p.y};
    }
    if (area !== 'code' || ![p.scale, p.scrollX, p.scrollY].every(Number.isFinite)) return null;
    let drag = null;
    if (p.drag) {
        const {id, svg, x, y} = p.drag;
        if (typeof svg !== 'string' || svg.length > MAX_SVG_LENGTH || ![x, y].every(Number.isFinite)) return null;
        drag = {id: typeof id === 'string' ? id.slice(0, 100) : null, svg, x, y};
    }
    return {...place, area, x: p.x, y: p.y, scale: p.scale, scrollX: p.scrollX, scrollY: p.scrollY, drag};
}

/**
 * Rooms are stored as a snapshot (`<id>.json`) plus an append-only event log (`<id>.log`, one JSON event per line).
 * Appending keeps each edit's write small; the log is folded into the snapshot periodically and when a room unloads.
 */
export class Rooms {
    constructor(directory, {idleMs = 10 * 60 * 1000} = {}) {
        this.directory = directory;
        this.idleMs = idleMs;
        this.rooms = new Map();
        this.loads = new Map();
        this.writeChains = new Map();
        this.stored = null;
    }

    file(id, extension) { return path.join(this.directory, `${id}.${extension}`); }
    assetDirectory(id) { return path.join(this.directory, 'assets', id); }

    /** Bytes of assets stored for a room. Counted once per loaded room, then tracked. */
    async assetBytes(room) {
        if (room.assetBytes === undefined) {
            let total = 0;
            try {
                for (const name of await readdir(this.assetDirectory(room.id))) total += (await stat(path.join(this.assetDirectory(room.id), name))).size;
            } catch (error) {
                if (error.code !== 'ENOENT') throw error;
            }
            room.assetBytes ??= total;
        }
        return room.assetBytes;
    }

    /**
     * Stores a costume or sound. The name must be the MD5 of the data plus a known extension.
     * Returns 'stored', 'exists', or an error code: 'invalidAsset', 'assetMismatch', 'assetQuota'.
     */
    async putAsset(room, name, data) {
        const match = ASSET_NAME.exec(name);
        if (!match || data.length === 0 || data.length > MAX_ASSET_BYTES) return 'invalidAsset';
        if (createHash('md5').update(data).digest('hex') !== match[1]) return 'assetMismatch';
        // Two uploads of the same file share one write, so its size is counted once.
        room.assetWrites ??= new Map();
        if (room.assetWrites.has(name)) return room.assetWrites.get(name).then(result => result === 'stored' ? 'exists' : result);
        const write = this.writeAsset(room, name, data).finally(() => room.assetWrites.delete(name));
        room.assetWrites.set(name, write);
        return write;
    }

    async writeAsset(room, name, data) {
        const file = path.join(this.assetDirectory(room.id), name);
        if (await stat(file).then(() => true, () => false)) return 'exists';
        if (await this.assetBytes(room) + data.length > MAX_ROOM_ASSET_BYTES) return 'assetQuota';
        room.assetBytes += data.length;
        await mkdir(this.assetDirectory(room.id), {recursive: true});
        // Write under a temporary name first, so a reader never sees a partial file.
        const temporary = `${file}.${randomUUID()}.tmp`;
        await writeFile(temporary, data);
        await rename(temporary, file);
        room.lastActive = Date.now();
        return 'stored';
    }

    /** Reads a stored asset, or returns null when the room has no asset with that name. */
    async readAsset(room, name) {
        if (!ASSET_NAME.test(name)) return null;
        try {
            return await readFile(path.join(this.assetDirectory(room.id), name));
        } catch (error) {
            if (error.code === 'ENOENT') return null;
            throw error;
        }
    }

    /** Number of rooms on disk. Counted once, then tracked as rooms are created. */
    async count() {
        if (this.stored === null) {
            try {
                this.stored = (await readdir(this.directory)).filter(name => /^[a-zA-Z0-9_-]{24}\.json$/.test(name)).length;
            } catch (error) {
                if (error.code !== 'ENOENT') throw error;
                this.stored = 0;
            }
        }
        return this.stored;
    }

    async create() {
        await this.count();
        const id = randomBytes(18).toString('base64url');
        const room = this.hydrate({id, project: null, events: [], version: 0, title: null, epoch: 0});
        this.rooms.set(id, room);
        await this.snapshot(room);
        this.stored++;
        return room;
    }

    hydrate(stored) {
        // Rooms stored before titles and imports existed have neither field.
        const room = {title: null, epoch: 0, ...stored, clients: new Map(), locks: new Map(), operations: new Map(), inflight: new Map(), logged: 0, issued: stored.version, lastActive: Date.now()};
        for (const item of room.events) room.operations.set(item.operationId, item.version);
        this.rebuildTargets(room);
        return room;
    }

    /** Recomputes the room's target list from its project and the operations recorded since. */
    rebuildTargets(room) {
        room.targets = targetsOf(room.project);
        for (const item of room.events) if (item.operation) applyToTargets(room.targets, item.operation);
    }

    /** What a joining or resyncing client loads. */
    state(room) {
        return {type: 'state', project: room.project, events: room.events, version: room.version, title: room.title, epoch: room.epoch};
    }

    async get(id) {
        if (typeof id !== 'string' || !ROOM_ID.test(id)) return null;
        const cached = this.rooms.get(id);
        if (cached) {
            cached.lastActive = Date.now();
            return cached;
        }
        if (!this.loads.has(id)) this.loads.set(id, this.load(id).finally(() => this.loads.delete(id)));
        return this.loads.get(id);
    }

    async load(id) {
        let stored;
        try {
            stored = JSON.parse(await readFile(this.file(id, 'json'), 'utf8'));
        } catch (error) {
            if (error.code === 'ENOENT') return null;
            throw error;
        }
        const room = this.hydrate(stored);
        let log = '';
        try {
            log = await readFile(this.file(id, 'log'), 'utf8');
        } catch (error) {
            if (error.code !== 'ENOENT') throw error;
        }
        const lines = log.split('\n').filter(Boolean);
        lines.forEach((line, index) => {
            let item;
            try {
                item = JSON.parse(line);
            } catch (error) {
                // A crash can leave a partial last line. It was never acknowledged, so it is safe to drop.
                if (index === lines.length - 1 && !log.endsWith('\n')) return;
                throw new Error(`Corrupt event log for room ${id} at line ${index + 1}`, {cause: error});
            }
            // Events at or below the snapshot version were already folded in before the log was cleared.
            if (item.version <= room.version) return;
            room.events.push(item);
            this.remember(room, item);
            if (item.operation) {
                applyToTargets(room.targets, item.operation);
                applyToRoom(room, item.operation);
            }
            room.version = item.version;
            room.logged++;
        });
        room.issued = room.version;
        this.rooms.set(id, room);
        return room;
    }

    /** Runs disk writes for one room in order. */
    enqueue(room, task) {
        const previous = this.writeChains.get(room.id) || Promise.resolve();
        const next = previous.catch(() => {}).then(task);
        this.writeChains.set(room.id, next);
        const cleanup = () => {if (this.writeChains.get(room.id) === next) this.writeChains.delete(room.id);};
        next.then(cleanup, cleanup);
        return next;
    }

    /** Atomically replaces the snapshot with the full room state, then clears the log. */
    snapshot(room) {
        return this.enqueue(room, async () => {
            const data = JSON.stringify({id: room.id, project: room.project, events: room.events, version: room.version, title: room.title, epoch: room.epoch});
            await mkdir(this.directory, {recursive: true});
            const file = this.file(room.id, 'json');
            await writeFile(`${file}.tmp`, data);
            await rename(`${file}.tmp`, file);
            if (room.logged) {
                await rm(this.file(room.id, 'log'), {force: true});
                room.logged = 0;
            }
        });
    }

    /** Writes an event, then adds it to the room inside the write chain so a snapshot never misses it. */
    append(room, item) {
        return this.enqueue(room, async () => {
            await appendFile(this.file(room.id, 'log'), `${JSON.stringify(item)}\n`);
            room.events.push(item);
            this.remember(room, item);
            room.version = item.version;
            room.logged++;
        });
    }

    remember(room, item) {
        room.operations.set(item.operationId, item.version);
        if (room.operations.size > REMEMBERED_OPERATIONS) room.operations.delete(room.operations.keys().next().value);
    }

    /**
     * Deletes rooms whose files have not changed for `maxAgeMs`. Rooms that are loaded or loading are kept.
     * Returns the IDs of deleted rooms.
     */
    async deleteExpired(maxAgeMs, now = Date.now()) {
        let names;
        try {
            names = await readdir(this.directory);
        } catch (error) {
            if (error.code === 'ENOENT') return [];
            throw error;
        }
        const deleted = [];
        for (const name of names) {
            const id = name.slice(0, -'.json'.length);
            if (!name.endsWith('.json') || !ROOM_ID.test(id) || this.rooms.has(id) || this.loads.has(id)) continue;
            const modified = await Promise.all(['json', 'log'].map(extension => stat(this.file(id, extension)).then(info => info.mtimeMs, () => 0)));
            if (now - Math.max(...modified) < maxAgeMs) continue;
            // Remove the snapshot first, so a concurrent load finds no room rather than a room without its log.
            await rm(this.file(id, 'json'), {force: true});
            await rm(this.file(id, 'log'), {force: true});
            await rm(this.assetDirectory(id), {recursive: true, force: true});
            if (this.stored !== null) this.stored--;
            deleted.push(id);
        }
        return deleted;
    }

    /** Unloads rooms nobody has used for `idleMs`, folding their logs into the snapshot first. */
    async evictIdle(now = Date.now()) {
        for (const room of [...this.rooms.values()]) {
            if (room.clients.size || now - room.lastActive < this.idleMs) continue;
            try {
                if (room.logged) await this.snapshot(room);
                else await this.writeChains.get(room.id);
            } catch (error) {
                console.error('Could not save idle room before unloading it', room.id, error);
                continue;
            }
            if (!room.clients.size && now - room.lastActive >= this.idleMs) this.rooms.delete(room.id);
        }
    }

    /** Returns the new client, `null` when the room is full, or `undefined` when the room was unloaded meanwhile. */
    attach(room, socket, name) {
        if (this.rooms.get(room.id) !== room) return undefined;
        if (room.clients.size >= 2) return null;
        const used = new Set([...room.clients.values()].map(client => client.color));
        const client = {id: randomUUID(), socket, name: String(name || 'Guest').trim().slice(0, 24) || 'Guest', color: COLORS.find(color => !used.has(color)), lastPresence: 0, view: null};
        room.clients.set(client.id, client);
        room.lastActive = Date.now();
        return client;
    }

    participants(room) {
        return [...room.clients.values()].map(({id, name, color, view}) => ({id, name, color, view}));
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
        room.lastActive = Date.now();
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

    /** Stores a block event or a sprite operation, then confirms it to the sender and forwards it to the other participant. */
    async record(room, client, message, reply) {
        const {operationId} = message;
        if (typeof operationId !== 'string' || !operationId || operationId.length > 100) return reply({type: 'rejected', code: 'unsupportedEdit'});
        // A retry of an operation that is still being written waits for that write instead of storing it twice.
        // Await only when needed: any await here would let a concurrent retry slip past these checks.
        const pending = room.inflight.get(operationId);
        if (pending) await pending.catch(() => {});
        if (room.operations.has(operationId)) return reply({type: 'ack', version: room.operations.get(operationId), operationId});
        // Edits made before the project was replaced refer to blocks and sprites that no longer exist.
        if (message.epoch !== room.epoch) return reply({type: 'rejected', code: 'projectReplaced'});
        const owns = target => {
            const lock = room.locks.get(target);
            return !!lock && lock.owner === client.id && lock.until >= Date.now();
        };
        let item;
        let lockTarget;
        if (message.type === 'event') {
            const {event, target} = message;
            // Locks only exist for targets in the project, so this also validates the target.
            if (!owns(target)) return reply({type: 'rejected', code: 'busy'});
            if (!validEvent(event)) return reply({type: 'rejected', code: 'unsupportedEdit'});
            lockTarget = target;
            item = {target, event};
        } else {
            const {operation} = message;
            const check = checkOperation(room, operation);
            if (check.error) return reply({type: 'rejected', code: check.error});
            if (check.lock && !owns(check.lock)) return reply({type: 'rejected', code: 'busy'});
            lockTarget = check.lock;
            item = {operation};
        }
        // Versions are issued synchronously so concurrent writes never share one. A failed write leaves a gap, which is harmless.
        Object.assign(item, {operationId, actor: client.id, version: ++room.issued});
        // Apply sprite operations to the target list right away, so the next message is checked against them.
        if (item.operation) this.applyLocks(room, item.operation);
        if (item.operation) applyToTargets(room.targets, item.operation);
        const title = room.title;
        if (item.operation) applyToRoom(room, item.operation);
        const write = this.append(room, item);
        room.inflight.set(operationId, write);
        try {
            await write;
        } catch (error) {
            console.error('Could not persist room event', room.id, error);
            this.rebuildTargets(room);
            room.title = title;
            reply({type: 'error', code: 'saveFailed'});
            return;
        } finally {
            room.inflight.delete(operationId);
        }
        const lock = lockTarget && room.locks.get(item.operation?.type === 'sprite-rename' ? item.operation.name : lockTarget);
        if (lock) lock.until = Date.now() + LOCK_MS;
        this.broadcast(room, {type: 'event', ...item}, client.id);
        reply({type: 'ack', version: item.version, operationId, snapshot: room.events.length >= SNAPSHOT_AFTER});
        if (room.logged >= COMPACT_AFTER) this.snapshot(room).catch(error => console.error('Could not compact room log', room.id, error));
    }

    /** A deleted sprite loses its reservation, and a renamed one keeps it under the new name. */
    applyLocks(room, operation) {
        const lock = room.locks.get(operation.target);
        if (!lock || !['sprite-delete', 'sprite-rename'].includes(operation.type)) return;
        room.locks.delete(operation.target);
        if (operation.type === 'sprite-rename') room.locks.set(operation.name, lock);
        this.broadcast(room, {type: 'locks', locks: this.locks(room)});
    }

    /**
     * Replaces the room's project with one the client loaded from a file. Only while the other person is not editing,
     * and once every earlier edit is stored. The project starts a new epoch, so edits made against the old one are
     * rejected, and the other person reloads.
     */
    async import(room, client, message, reply) {
        const othersEditing = [...room.locks.values()].some(lock => lock.owner !== client.id && lock.until >= Date.now());
        if (othersEditing) return reply({type: 'rejected', code: 'importBusy'});
        if (room.issued !== room.version) return reply({type: 'rejected', code: 'importBusy'});
        const {project, title} = message;
        if (!validProject(project) || !validTitle(title) || Buffer.byteLength(JSON.stringify(project)) > MAX_PROJECT_BYTES) return reply({type: 'rejected', code: 'importInvalid'});
        const previous = {project: room.project, events: room.events, version: room.version, title: room.title, epoch: room.epoch};
        Object.assign(room, {project, events: [], version: ++room.issued, title, epoch: room.epoch + 1});
        this.rebuildTargets(room);
        room.locks.clear();
        try {
            await this.snapshot(room);
        } catch (error) {
            console.error('Could not save imported project', room.id, error);
            Object.assign(room, previous);
            room.issued = room.version;
            this.rebuildTargets(room);
            return reply({type: 'error', code: 'saveFailed'});
        }
        this.broadcast(room, {type: 'locks', locks: []});
        this.broadcast(room, {type: 'replaced', by: client.id}, client.id);
        reply({type: 'import-result', version: room.version, epoch: room.epoch});
    }

    async handle(room, client, message) {
        if (!message || typeof message.type !== 'string') return;
        room.lastActive = Date.now();
        const reply = payload => this.send(client, {...payload, requestId: message.requestId});
        if (message.type === 'init') {
            if (!room.project && validProject(message.project)) {
                room.project = message.project;
                this.rebuildTargets(room);
                await this.snapshot(room);
            }
            reply(this.state(room));
        } else if (message.type === 'import') {
            await this.import(room, client, message, reply);
        } else if (message.type === 'snapshot') {
            // The editing client sends its project at a version both sides agree on, so joiners replay fewer events.
            const othersEditing = [...room.locks.values()].some(lock => lock.owner !== client.id);
            const current = message.epoch === room.epoch && message.version === room.version && room.issued === room.version && room.events.length > 0;
            if (!current || othersEditing || !validProject(message.project)) return reply({type: 'snapshot-result', accepted: false});
            room.project = message.project;
            room.events = [];
            this.rebuildTargets(room);
            await this.snapshot(room);
            reply({type: 'snapshot-result', accepted: true});
        } else if (message.type === 'sync') {
            reply(this.state(room));
        } else if (message.type === 'lock') {
            this.expire(room);
            const target = message.target;
            if (typeof target !== 'string' || !room.targets.has(target)) return reply({type: 'error', code: 'invalidSprite'});
            const lock = room.locks.get(target);
            const granted = !lock || lock.owner === client.id;
            if (granted) room.locks.set(target, {owner: client.id, until: Date.now() + LOCK_MS});
            reply({type: 'lock-result', granted, target});
            this.broadcast(room, {type: 'locks', locks: this.locks(room)});
        } else if (message.type === 'unlock') {
            this.release(room, client, message.target);
        } else if (message.type === 'event' || message.type === 'operation') {
            await this.record(room, client, message, reply);
        } else if (message.type === 'view') {
            const view = cleanView(message);
            if (!view || (view.target === client.view?.target && view.tab === client.view?.tab)) return;
            client.view = view;
            this.broadcast(room, {type: 'participants', participants: this.participants(room)});
        } else if (message.type === 'presence') {
            const now = Date.now();
            if (now - client.lastPresence < 20 && message.presence) return;
            client.lastPresence = now;
            if (!message.presence) return this.broadcast(room, {type: 'presence', id: client.id, presence: null}, client.id);
            const presence = cleanPresence(message.presence);
            if (presence) this.broadcast(room, {type: 'presence', id: client.id, presence}, client.id);
        }
    }
}
