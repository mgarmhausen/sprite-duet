import test from 'node:test';
import assert from 'node:assert/strict';
import {appendFile, mkdir, mkdtemp, readFile, rm, utimes, writeFile} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import path from 'node:path';
import {Rooms, SNAPSHOT_AFTER} from '../server/rooms.mjs';
import {WebSocket} from 'ws';
import {once} from 'node:events';
import {createApp, createRateLimiter, createTokenBucket, missingBuildFiles} from '../server/index.mjs';

const socket = () => ({readyState: 1, messages: [], send(data) {this.messages.push(JSON.parse(data));}});
const project = {targets: [{name: 'Stage', isStage: true, blocks: {}}, {name: 'Sprite1', isStage: false, blocks: {}}]};
async function fixture(t) {
    const directory = await mkdtemp(path.join(tmpdir(), 'sprite-duet-'));
    t.after(() => rm(directory, {recursive: true, force: true}));
    const rooms = new Rooms(directory);
    const room = await rooms.create();
    const first = rooms.attach(room, socket(), 'Alice');
    const second = rooms.attach(room, socket(), 'Bob');
    await rooms.handle(room, first, {type: 'init', project});
    return {rooms, room, first, second, directory};
}

test('rooms have unguessable IDs, a two-person limit and separate participant colors', async t => {
    const {rooms, room, first, second} = await fixture(t);
    assert.match(room.id, /^[a-zA-Z0-9_-]{24}$/);
    assert.notEqual(first.color, second.color);
    assert.equal(rooms.attach(room, socket(), 'Third'), null);
    assert.equal(await rooms.get('../outside'), null);
});

test('a target reservation rejects another editor and disconnect releases it', async t => {
    const {rooms, room, first, second} = await fixture(t);
    await rooms.handle(room, first, {type: 'lock', target: 'Sprite1'});
    await rooms.handle(room, second, {type: 'lock', target: 'Sprite1', requestId: 'other'});
    assert.equal(second.socket.messages.find(message => message.requestId === 'other').granted, false);
    await rooms.handle(room, second, {type: 'event', target: 'Sprite1', operationId: 'forbidden', event: {type: 'move'}});
    assert.equal(room.events.length, 0);
    rooms.detach(room, first);
    await rooms.handle(room, second, {type: 'lock', target: 'Sprite1', requestId: 'again'});
    assert.equal(second.socket.messages.find(message => message.requestId === 'again').granted, true);
});

test('acknowledged events survive a fresh server instance and retries are idempotent', async t => {
    const {rooms, room, first, second, directory} = await fixture(t);
    await rooms.handle(room, first, {type: 'lock', target: 'Sprite1'});
    const message = {type: 'event', target: 'Sprite1', operationId: 'unique-op', event: {type: 'move', blockId: 'block', newCoordinate: {x: 10, y: 20}}};
    await rooms.handle(room, first, message);
    await rooms.handle(room, first, message);
    assert.equal(room.events.length, 1);
    assert.equal(room.version, 1);
    assert.equal(second.socket.messages.filter(message => message.type === 'event').length, 1);
    const restored = await new Rooms(directory).get(room.id);
    assert.equal(restored.events[0].operationId, 'unique-op');
    assert.deepEqual(restored.project, project);
});

test('cursor updates bypass project history and cannot leak into another room', async t => {
    const {rooms, room, first, second} = await fixture(t);
    const otherRoom = await rooms.create();
    const outsider = rooms.attach(otherRoom, socket(), 'Outsider');
    const presence = {target: 'Sprite1', x: 10, y: 20, scale: 1, scrollX: 0, scrollY: 0, drag: null};
    await rooms.handle(room, first, {type: 'presence', presence});
    assert.equal(second.socket.messages.at(-1).type, 'presence');
    assert.equal(outsider.socket.messages.length, 0);
    assert.equal(room.events.length, 0);
    assert.equal(room.version, 0);
    await rooms.handle(room, first, {type: 'presence', presence: null});
    assert.equal(second.socket.messages.at(-1).presence, null);
});

test('expired reservations clear drag presence and permit another editor', async t => {
    const {rooms, room, first, second} = await fixture(t);
    await rooms.handle(room, first, {type: 'lock', target: 'Sprite1'});
    rooms.expire(room, Date.now() + 10000);
    assert.equal(room.locks.size, 0);
    assert.ok(second.socket.messages.some(message => message.type === 'presence' && message.presence === null));
    await rooms.handle(room, second, {type: 'lock', target: 'Sprite1', requestId: 'new'});
    assert.equal(second.socket.messages.find(message => message.requestId === 'new').granted, true);
});

const moveEvent = operationId => ({type: 'event', target: 'Sprite1', operationId, event: {type: 'move', blockId: 'block', newCoordinate: {x: 1, y: 2}}});

test('events are appended to a log, survive a restart, and fold into the snapshot', async t => {
    const {rooms, room, first, directory} = await fixture(t);
    await rooms.handle(room, first, {type: 'lock', target: 'Sprite1'});
    for (let index = 0; index < 3; index++) await rooms.handle(room, first, moveEvent(`op-${index}`));
    const log = await readFile(path.join(directory, `${room.id}.log`), 'utf8');
    assert.equal(log.trim().split('\n').length, 3);
    // A crash can leave a partial, unacknowledged last line.
    await appendFile(path.join(directory, `${room.id}.log`), '{"target":"Fig');
    const restored = await new Rooms(directory).get(room.id);
    assert.deepEqual(restored.events.map(item => item.operationId), ['op-0', 'op-1', 'op-2']);
    assert.equal(restored.version, 3);
    await rooms.snapshot(room);
    await assert.rejects(readFile(path.join(directory, `${room.id}.log`)), {code: 'ENOENT'});
    const compacted = await new Rooms(directory).get(room.id);
    assert.equal(compacted.version, 3);
    assert.equal(compacted.events.length, 3);
});

test('a log entry already folded into the snapshot is not applied twice', async t => {
    const {rooms, room, first, directory} = await fixture(t);
    await rooms.handle(room, first, {type: 'lock', target: 'Sprite1'});
    await rooms.handle(room, first, moveEvent('op-1'));
    const log = await readFile(path.join(directory, `${room.id}.log`), 'utf8');
    await rooms.snapshot(room);
    // Simulates a crash after writing the snapshot but before removing the log.
    await writeFile(path.join(directory, `${room.id}.log`), log);
    const restored = await new Rooms(directory).get(room.id);
    assert.equal(restored.events.length, 1);
});

test('concurrent retries of one operation are stored once', async t => {
    const {rooms, room, first} = await fixture(t);
    await rooms.handle(room, first, {type: 'lock', target: 'Sprite1'});
    await Promise.all([rooms.handle(room, first, moveEvent('same')), rooms.handle(room, first, moveEvent('same'))]);
    assert.equal(room.events.length, 1);
    assert.equal(first.socket.messages.filter(message => message.type === 'ack' && message.version === 1).length, 2);
});

test('idle rooms are unloaded from memory and reload from disk', async t => {
    const {rooms, room, first, second} = await fixture(t);
    await rooms.handle(room, first, {type: 'lock', target: 'Sprite1'});
    await rooms.handle(room, first, moveEvent('kept'));
    await rooms.evictIdle(Date.now() + rooms.idleMs + 1);
    assert.ok(rooms.rooms.has(room.id), 'rooms with participants stay loaded');
    rooms.detach(room, first);
    rooms.detach(room, second);
    await rooms.evictIdle(Date.now() + rooms.idleMs + 1);
    assert.equal(rooms.rooms.has(room.id), false);
    assert.equal(rooms.attach(room, socket(), 'Late'), undefined, 'an unloaded room object cannot be joined');
    const reloaded = await rooms.get(room.id);
    assert.notEqual(reloaded, room);
    assert.equal(reloaded.events[0].operationId, 'kept');
});

test('invalid projects, events and presence data are rejected', async t => {
    const directory = await mkdtemp(path.join(tmpdir(), 'sprite-duet-'));
    t.after(() => rm(directory, {recursive: true, force: true}));
    const rooms = new Rooms(directory);
    const room = await rooms.create();
    const client = rooms.attach(room, socket(), 'Alice');
    const peer = rooms.attach(room, socket(), 'Bob');
    for (const bad of [{targets: []}, {targets: [{name: 'A'}]}, {targets: [{name: 'A', blocks: {}}, {name: 'A', blocks: {}}]}, {targets: 'x'}]) {
        await rooms.handle(room, client, {type: 'init', project: bad});
        assert.equal(room.project, null);
    }
    await rooms.handle(room, client, {type: 'init', project});
    await rooms.handle(room, client, {type: 'lock', target: 'Sprite1'});
    await rooms.handle(room, client, {type: 'event', target: 'Sprite1', operationId: 'big', requestId: 'big', event: {type: 'create', xml: 'x'.repeat(300 * 1024)}});
    await rooms.handle(room, client, {type: 'event', target: 'Sprite1', operationId: 'odd', requestId: 'odd', event: {type: 'ui'}});
    await rooms.handle(room, client, {type: 'event', target: 'Sprite1', requestId: 'noid', event: {type: 'move'}});
    assert.equal(room.events.length, 0);
    for (const requestId of ['big', 'odd', 'noid']) assert.equal(client.socket.messages.find(message => message.requestId === requestId).code, 'unsupportedEdit');
    const presence = {target: 'Sprite1', x: 1, y: 2, scale: 1, scrollX: 0, scrollY: 0, drag: {id: 'b', svg: '<g/>', x: 3, y: 4, extra: 'dropped'}, extra: true};
    await rooms.handle(room, client, {type: 'presence', presence});
    const forwarded = peer.socket.messages.at(-1).presence;
    assert.deepEqual(forwarded.drag, {id: 'b', svg: '<g/>', x: 3, y: 4});
    assert.equal(forwarded.extra, undefined);
});

async function listen(t, options) {
    const directory = await mkdtemp(path.join(tmpdir(), 'sprite-duet-'));
    const {server} = createApp({dataDir: directory, ...options});
    await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
    t.after(async () => {
        await new Promise(resolve => server.close(resolve));
        await rm(directory, {recursive: true, force: true});
    });
    return `http://127.0.0.1:${server.address().port}`;
}

test('room creation is limited per address and in total', async t => {
    const base = await listen(t, {roomsPerAddress: 2, maxRooms: 1000});
    const create = () => fetch(`${base}/api/rooms`, {method: 'POST'});
    assert.equal((await create()).status, 201);
    assert.equal((await create()).status, 201);
    const limited = await create();
    assert.equal(limited.status, 429);
    assert.ok(Number(limited.headers.get('retry-after')) > 0);
    assert.equal((await limited.json()).code, 'tooManyRooms');

    const full = await listen(t, {roomsPerAddress: 100, maxRooms: 1});
    assert.equal((await fetch(`${full}/api/rooms`, {method: 'POST'})).status, 201);
    assert.equal((await fetch(`${full}/api/rooms`, {method: 'POST'})).status, 503);
});

test('HTTP responses set security headers and reject malformed requests', async t => {
    const base = await listen(t);
    const health = await fetch(`${base}/api/health`);
    assert.match(health.headers.get('content-security-policy'), /frame-ancestors 'none'/);
    assert.equal((await fetch(`${base}/%E0%A4%A`)).status, 400);
    assert.equal((await fetch(`${base}/api/rooms`)).status, 405);
    assert.equal((await fetch(`${base}/index.html`, {method: 'DELETE'})).status, 405);
    assert.equal((await fetch(`${base}/api/rooms`, {method: 'POST', headers: {Origin: 'null'}})).status, 403);
});

test('the rate limiter forgets old hits', () => {
    const limiter = createRateLimiter({limit: 1, windowMs: 1000});
    assert.equal(limiter.take('a', 0), 0);
    assert.equal(limiter.take('a', 500), 1);
    assert.equal(limiter.take('a', 1000), 0);
});

test('missing build output is reported', async t => {
    const directory = await mkdtemp(path.join(tmpdir(), 'sprite-duet-'));
    t.after(() => rm(directory, {recursive: true, force: true}));
    assert.deepEqual(missingBuildFiles(directory), ['dist/editor/scratch-gui-standalone.js', 'dist/source.tar.gz']);
    await mkdir(path.join(directory, 'dist'), {recursive: true});
    await writeFile(path.join(directory, 'dist/source.tar.gz'), '');
    assert.deepEqual(missingBuildFiles(directory), ['dist/editor/scratch-gui-standalone.js']);
});

const edited = {targets: [{name: 'Stage', isStage: true, blocks: {}}, {name: 'Sprite1', isStage: false, blocks: {moved: {opcode: 'motion_movesteps'}}}]};

test('the editing client can replace the event history with a project snapshot', async t => {
    const {rooms, room, first, directory} = await fixture(t);
    await rooms.handle(room, first, {type: 'lock', target: 'Sprite1'});
    for (let index = 0; index < 3; index++) await rooms.handle(room, first, moveEvent(`op-${index}`));
    await rooms.handle(room, first, {type: 'snapshot', requestId: 'stale', version: 2, project: edited});
    await rooms.handle(room, first, {type: 'snapshot', requestId: 'invalid', version: 3, project: {targets: []}});
    assert.equal(room.events.length, 3);
    await rooms.handle(room, first, {type: 'snapshot', requestId: 'ok', version: 3, project: edited});
    const result = id => first.socket.messages.find(message => message.requestId === id).accepted;
    assert.deepEqual([result('stale'), result('invalid'), result('ok')], [false, false, true]);
    assert.equal(room.events.length, 0);
    assert.equal(room.version, 3);
    await assert.rejects(readFile(path.join(directory, `${room.id}.log`)), {code: 'ENOENT'});
    const restored = await new Rooms(directory).get(room.id);
    assert.deepEqual(restored.project, edited);
    assert.equal(restored.version, 3);
    // Duplicate detection still recognizes operations folded into the snapshot.
    await rooms.handle(room, first, moveEvent('op-1'));
    assert.equal(room.version, 3);
});

test('a snapshot is refused while the other participant holds a reservation', async t => {
    const {rooms, room, first, second} = await fixture(t);
    await rooms.handle(room, first, {type: 'lock', target: 'Sprite1'});
    await rooms.handle(room, first, moveEvent('op'));
    await rooms.handle(room, first, {type: 'unlock', target: 'Sprite1'});
    await rooms.handle(room, second, {type: 'lock', target: 'Sprite1'});
    await rooms.handle(room, first, {type: 'snapshot', requestId: 'busy', version: 1, project: edited});
    assert.equal(first.socket.messages.find(message => message.requestId === 'busy').accepted, false);
    assert.equal(room.events.length, 1);
});

test('acknowledgements ask for a snapshot once the history is long', async t => {
    const {rooms, room, first} = await fixture(t);
    await rooms.handle(room, first, {type: 'lock', target: 'Sprite1'});
    for (let index = 1; index <= SNAPSHOT_AFTER; index++) await rooms.handle(room, first, moveEvent(`op-${index}`));
    const acks = first.socket.messages.filter(message => message.type === 'ack');
    assert.equal(acks.at(-2).snapshot, false);
    assert.equal(acks.at(-1).snapshot, true);
});

test('rooms unchanged for the retention period are deleted, loaded rooms are kept', async t => {
    const {rooms, room, directory} = await fixture(t);
    const old = await rooms.create();
    rooms.rooms.delete(old.id);
    const longAgo = new Date(Date.now() - 40 * 24 * 60 * 60 * 1000);
    for (const id of [room.id, old.id]) await utimes(path.join(directory, `${id}.json`), longAgo, longAgo);
    const before = await rooms.count();
    assert.deepEqual(await rooms.deleteExpired(30 * 24 * 60 * 60 * 1000), [old.id]);
    assert.equal(await rooms.get(old.id), null);
    assert.ok(await rooms.get(room.id));
    assert.equal(await rooms.count(), before - 1);
});

test('the token bucket allows bursts and then a steady rate', () => {
    const bucket = createTokenBucket({capacity: 2, perSecond: 10}, 0);
    assert.deepEqual([bucket.take(0), bucket.take(0), bucket.take(0)], [true, true, false]);
    assert.equal(bucket.take(100), true);
    assert.equal(bucket.take(100), false);
});

test('a connection that floods messages is closed', async t => {
    const base = await listen(t, {messageRate: {capacity: 20, perSecond: 1}});
    const {id} = await (await fetch(`${base}/api/rooms`, {method: 'POST'})).json();
    const socket = new WebSocket(`${base.replace('http', 'ws')}/live?room=${id}&name=Flood`);
    await once(socket, 'open');
    for (let index = 0; index < 50; index++) socket.send(JSON.stringify({type: 'sync', requestId: String(index)}));
    const [code] = await once(socket, 'close');
    assert.equal(code, 1008);
});
