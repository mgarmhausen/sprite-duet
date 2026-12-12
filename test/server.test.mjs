import test from 'node:test';
import assert from 'node:assert/strict';
import {appendFile, mkdir, mkdtemp, readFile, readdir, rm, utimes, writeFile} from 'node:fs/promises';
import {createHash} from 'node:crypto';
import {tmpdir} from 'node:os';
import path from 'node:path';
import {Rooms, SNAPSHOT_AFTER, validProject} from '../server/rooms.mjs';
import {WebSocket} from 'ws';
import {once} from 'node:events';
import {createApp, createRateLimiter, createTokenBucket, missingBuildFiles} from '../server/index.mjs';

// Clients send the project epoch with every edit and snapshot. Tests that are not about epochs send the current one.
const handle = Rooms.prototype.handle;
Rooms.prototype.handle = function (room, client, message) {
    const edit = ['event', 'operation', 'snapshot'].includes(message?.type) && !Object.hasOwn(message, 'epoch');
    return handle.call(this, room, client, edit ? {...message, epoch: room.epoch} : message);
};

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
    await rooms.putAsset(old, `${md5('old')}.svg`, Buffer.from('old'));
    const before = await rooms.count();
    assert.deepEqual(await rooms.deleteExpired(30 * 24 * 60 * 60 * 1000), [old.id]);
    assert.equal(await rooms.get(old.id), null);
    assert.equal(await readdir(path.join(directory, 'assets', old.id)).catch(error => error.code), 'ENOENT');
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

const sprite = name => ({name, isStage: false, blocks: {}, variables: {}, costumes: [{name: 'c', assetId: 'a', md5ext: 'a.svg', dataFormat: 'svg'}], sounds: []});
const reply = (client, requestId) => client.socket.messages.find(message => message.requestId === requestId);

test('sprites can be added, renamed, reordered and deleted, and the target list survives a restart', async t => {
    const {rooms, room, first, second, directory} = await fixture(t);
    await rooms.handle(room, first, {type: 'operation', operationId: 'add', requestId: 'add', operation: {type: 'sprite-add', sprite: sprite('Cat')}});
    assert.equal(reply(first, 'add').type, 'ack');
    assert.equal(second.socket.messages.find(message => message.type === 'event').operation.type, 'sprite-add');
    // A second sprite with the same name would make names ambiguous.
    await rooms.handle(room, second, {type: 'operation', operationId: 'dup', requestId: 'dup', operation: {type: 'sprite-add', sprite: sprite('Cat')}});
    assert.equal(reply(second, 'dup').code, 'invalidSprite');
    // The new sprite can be reserved and edited.
    await rooms.handle(room, first, {type: 'lock', target: 'Cat', requestId: 'lock'});
    assert.equal(reply(first, 'lock').granted, true);
    // Renaming needs the reservation, which moves to the new name.
    await rooms.handle(room, second, {type: 'operation', operationId: 'steal', requestId: 'steal', operation: {type: 'sprite-rename', target: 'Cat', name: 'Dog'}});
    assert.equal(reply(second, 'steal').code, 'busy');
    await rooms.handle(room, first, {type: 'operation', operationId: 'rename', requestId: 'rename', operation: {type: 'sprite-rename', target: 'Cat', name: 'Dog'}});
    assert.equal(reply(first, 'rename').type, 'ack');
    assert.deepEqual(rooms.locks(room).map(lock => lock.target), ['Dog']);
    await rooms.handle(room, first, {type: 'operation', operationId: 'reorder', requestId: 'reorder', operation: {type: 'sprite-reorder', target: 'Dog', index: 1}});
    assert.equal(reply(first, 'reorder').type, 'ack');
    await rooms.handle(room, first, {type: 'operation', operationId: 'info', requestId: 'info', operation: {type: 'sprite-info', target: 'Dog', info: {x: 10, y: -5, visible: false, rotationStyle: 'left-right'}}});
    assert.equal(reply(first, 'info').type, 'ack');
    await rooms.handle(room, first, {type: 'operation', operationId: 'remove', requestId: 'remove', operation: {type: 'sprite-delete', target: 'Sprite1'}});
    assert.equal(reply(first, 'remove').code, 'busy');
    await rooms.handle(room, first, {type: 'lock', target: 'Sprite1'});
    await rooms.handle(room, first, {type: 'operation', operationId: 'remove2', requestId: 'remove2', operation: {type: 'sprite-delete', target: 'Sprite1'}});
    assert.equal(reply(first, 'remove2').type, 'ack');
    assert.deepEqual([...room.targets.keys()], ['Stage', 'Dog']);
    // Edits to a deleted sprite are refused.
    await rooms.handle(room, second, {type: 'lock', target: 'Sprite1', requestId: 'gone'});
    assert.equal(reply(second, 'gone').code, 'invalidSprite');
    const restored = await new Rooms(directory).get(room.id);
    assert.deepEqual([...restored.targets.keys()], ['Stage', 'Dog']);
    assert.equal(restored.events.filter(item => item.operation).length, 5);
});

test('blocks can be shared to the stage while holding its reservation', async t => {
    const {rooms, room, first} = await fixture(t);
    const operation = {type: 'blocks-share', target: 'Stage', blocks: [{id: 'b1', opcode: 'event_whenflagclicked'}], variables: {target: [], stage: [{id: 'v', name: 'score', type: '', value: 0}]}};
    await rooms.handle(room, first, {type: 'operation', operationId: 'share', requestId: 'share', operation});
    assert.equal(reply(first, 'share').code, 'busy');
    await rooms.handle(room, first, {type: 'lock', target: 'Stage'});
    await rooms.handle(room, first, {type: 'operation', operationId: 'share2', requestId: 'share2', operation});
    assert.equal(reply(first, 'share2').type, 'ack');
});

test('invalid sprite operations are rejected', async t => {
    const {rooms, room, first} = await fixture(t);
    const cases = {
        stage: {type: 'sprite-add', sprite: {...sprite('Stage2'), isStage: true}},
        reserved: {type: 'sprite-add', sprite: sprite('_mouse_')},
        noCostume: {type: 'sprite-add', sprite: {...sprite('Bare'), costumes: []}},
        deleteStage: {type: 'sprite-delete', target: 'Stage'},
        renameMissing: {type: 'sprite-rename', target: 'Nobody', name: 'X'},
        badIndex: {type: 'sprite-reorder', target: 'Sprite1', index: 0},
        badInfo: {type: 'sprite-info', target: 'Sprite1', info: {x: 'far'}},
        extraInfo: {type: 'sprite-info', target: 'Sprite1', info: {costume: 3}},
        unknown: {type: 'sprite-explode', target: 'Sprite1'},
        huge: {type: 'sprite-add', sprite: {...sprite('Huge'), blocks: {x: 'x'.repeat(800 * 1024)}}}
    };
    await rooms.handle(room, first, {type: 'lock', target: 'Sprite1'});
    await rooms.handle(room, first, {type: 'operation', operationId: 'rename', requestId: 'rename', operation: {type: 'sprite-rename', target: 'Sprite1', name: '_stage_'}});
    assert.equal(reply(first, 'rename').code, 'invalidSprite');
    for (const [requestId, operation] of Object.entries(cases)) {
        await rooms.handle(room, first, {type: 'operation', operationId: requestId, requestId, operation});
        assert.equal(reply(first, requestId).type, 'rejected', requestId);
    }
    assert.equal(room.events.length, 0);
    assert.deepEqual([...room.targets.keys()], ['Stage', 'Sprite1']);
});

const md5 = data => createHash('md5').update(data).digest('hex');
const costume = (name, data, format = 'svg') => ({name, assetId: md5(data), dataFormat: format, md5ext: `${md5(data)}.${format}`, rotationCenterX: 10, rotationCenterY: 10, bitmapResolution: 1});

test('assets are stored under their MD5, once, and served as data only', async t => {
    const directory = await mkdtemp(path.join(tmpdir(), 'sprite-duet-'));
    const {server, rooms} = createApp({dataDir: directory});
    await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
    t.after(async () => {
        await new Promise(resolve => server.close(resolve));
        await rm(directory, {recursive: true, force: true});
    });
    const base = `http://127.0.0.1:${server.address().port}`;
    const room = await (await fetch(`${base}/api/rooms`, {method: 'POST'})).json();
    const svg = Buffer.from('<svg xmlns="http://www.w3.org/2000/svg"><script>alert(1)</script></svg>');
    const url = `${base}/api/rooms/${room.id}/assets/${md5(svg)}.svg`;
    assert.equal((await fetch(url)).status, 404);
    assert.equal((await fetch(url, {method: 'PUT', body: svg})).status, 201);
    assert.equal((await fetch(url, {method: 'PUT', body: svg})).status, 204);
    const served = await fetch(url);
    assert.equal(served.status, 200);
    assert.equal(served.headers.get('content-type'), 'image/svg+xml');
    assert.match(served.headers.get('content-security-policy'), /sandbox/);
    assert.match(served.headers.get('content-security-policy'), /default-src 'none'/);
    assert.deepEqual(Buffer.from(await served.arrayBuffer()), svg);
    // The name must match the content and a known file type.
    const wrong = await fetch(`${base}/api/rooms/${room.id}/assets/${'0'.repeat(32)}.svg`, {method: 'PUT', body: svg});
    assert.equal(wrong.status, 400);
    assert.equal((await wrong.json()).code, 'assetMismatch');
    assert.equal((await fetch(`${base}/api/rooms/${room.id}/assets/${md5(svg)}.html`, {method: 'PUT', body: svg})).status, 400);
    assert.equal((await fetch(`${base}/api/rooms/${room.id}/assets/${md5(svg)}.svg`, {method: 'PUT', body: svg, headers: {Origin: 'https://elsewhere.example'}})).status, 403);
    assert.equal((await fetch(`${base}/api/rooms/${room.id}/assets/x.svg`, {method: 'DELETE'})).status, 405);
    assert.equal((await fetch(`${base}/api/rooms/${'a'.repeat(24)}/assets/${md5(svg)}.svg`)).status, 404);
    const loaded = await rooms.get(room.id);
    const huge = Buffer.alloc(10 * 1024 * 1024 + 1);
    assert.equal(await rooms.putAsset(loaded, `${md5(huge)}.png`, huge), 'invalidAsset');
    // Concurrent uploads of one file are counted once.
    const png = Buffer.from('not really a png');
    const results = await Promise.all([1, 2, 3].map(() => rooms.putAsset(loaded, `${md5(png)}.png`, png)));
    assert.deepEqual(results.sort(), ['exists', 'exists', 'stored']);
    assert.equal(await rooms.assetBytes(loaded), svg.length + png.length);
    assert.deepEqual((await readdir(path.join(directory, 'assets', room.id))).sort(), [`${md5(png)}.png`, `${md5(svg)}.svg`].sort());
});

test('costume and sound lists are shared while holding the reservation and checked', async t => {
    const {rooms, room, first, second} = await fixture(t);
    const operation = {type: 'target-assets', target: 'Sprite1', costumes: [costume('cat', 'a'), costume('dog', 'b', 'png')], sounds: [{name: 'meow', assetId: md5('c'), dataFormat: 'wav', md5ext: `${md5('c')}.wav`, rate: 48000, sampleCount: 100}]};
    await rooms.handle(room, first, {type: 'operation', operationId: 'free', requestId: 'free', operation});
    assert.equal(reply(first, 'free').code, 'busy');
    await rooms.handle(room, first, {type: 'lock', target: 'Sprite1'});
    await rooms.handle(room, first, {type: 'operation', operationId: 'set', requestId: 'set', operation});
    assert.equal(reply(first, 'set').type, 'ack');
    assert.deepEqual(second.socket.messages.find(message => message.type === 'event').operation, operation);
    const bad = {
        empty: {...operation, costumes: []},
        format: {...operation, costumes: [{...costume('x', 'x'), dataFormat: 'html'}]},
        id: {...operation, costumes: [{...costume('x', 'x'), assetId: '../../etc'}]},
        center: {...operation, costumes: [{...costume('x', 'x'), rotationCenterX: 'middle'}]},
        soundFormat: {...operation, sounds: [{...operation.sounds[0], dataFormat: 'svg'}]},
        many: {...operation, costumes: Array.from({length: 501}, (_, index) => costume(`c${index}`, String(index)))}
    };
    for (const [requestId, value] of Object.entries(bad)) {
        await rooms.handle(room, first, {type: 'operation', operationId: requestId, requestId, operation: value});
        assert.equal(reply(first, requestId).type, 'rejected', requestId);
    }
    assert.equal(room.events.length, 1);
});

test('only shared extensions can be added, and projects may only list shared extensions', async t => {
    const {rooms, room, first, second} = await fixture(t);
    await rooms.handle(room, first, {type: 'operation', operationId: 'pen', requestId: 'pen', operation: {type: 'extension-add', id: 'pen'}});
    assert.equal(reply(first, 'pen').type, 'ack');
    assert.equal(second.socket.messages.find(message => message.type === 'event').operation.id, 'pen');
    for (const id of ['videoSensing', 'text2speech', 'https://example.com/extension.js', undefined]) {
        await rooms.handle(room, first, {type: 'operation', operationId: String(id), requestId: String(id), operation: {type: 'extension-add', id}});
        assert.equal(reply(first, String(id)).code, 'unsupportedEdit', String(id));
    }
    assert.equal(room.events.length, 1);
    assert.equal(validProject({...project, extensions: ['pen', 'music']}), true);
    assert.equal(validProject({...project, extensions: ['videoSensing']}), false);
    assert.equal(validProject({...project, extensions: 'pen'}), false);
});

test('the project title is shared, checked and kept', async t => {
    const {rooms, room, first, second, directory} = await fixture(t);
    assert.equal(room.title, null);
    await rooms.handle(room, first, {type: 'operation', operationId: 'title', requestId: 'title', operation: {type: 'project-title', title: 'Space race'}});
    assert.equal(reply(first, 'title').type, 'ack');
    assert.equal(second.socket.messages.find(message => message.type === 'event').operation.title, 'Space race');
    for (const title of ['', '   ', 'a\nb', 'x'.repeat(101), 42]) {
        await rooms.handle(room, first, {type: 'operation', operationId: `bad-${title}`, requestId: `bad-${title}`, operation: {type: 'project-title', title}});
        assert.equal(reply(first, `bad-${title}`).code, 'unsupportedEdit', JSON.stringify(title));
    }
    assert.equal(room.title, 'Space race');
    // The title survives a restart from the log, and a snapshot that folds the log in.
    const restarted = new Rooms(directory);
    assert.equal((await restarted.get(room.id)).title, 'Space race');
    await rooms.snapshot(room);
    const again = new Rooms(directory);
    const loaded = await again.get(room.id);
    assert.equal(loaded.title, 'Space race');
    const client = again.attach(loaded, socket(), 'Carol');
    await again.handle(loaded, client, {type: 'sync', requestId: 'sync'});
    assert.equal(reply(client, 'sync').title, 'Space race');
});

const imported = {targets: [{name: 'Stage', isStage: true, blocks: {}}, {name: 'Hero', isStage: false, blocks: {}}]};

test('an imported project replaces the room for both and refuses edits to the old one', async t => {
    const {rooms, room, first, second, directory} = await fixture(t);
    await rooms.handle(room, first, {type: 'lock', target: 'Sprite1', requestId: 'lock'});
    await rooms.handle(room, first, moveEvent('old'));
    await rooms.handle(room, first, {type: 'import', requestId: 'import', project: imported, title: 'Hero game'});
    const result = reply(first, 'import');
    assert.equal(result.type, 'import-result');
    assert.equal(result.epoch, 1);
    assert.deepEqual(room.events, []);
    assert.deepEqual([...room.targets.keys()], ['Stage', 'Hero']);
    assert.equal(room.title, 'Hero game');
    assert.equal(room.locks.size, 0);
    assert.ok(second.socket.messages.some(message => message.type === 'replaced' && message.by === first.id));

    // An edit or snapshot made against the old project is refused, even for a sprite name the new project has.
    await rooms.handle(room, second, {type: 'lock', target: 'Hero', requestId: 'hero'});
    await rooms.handle(room, second, {type: 'event', target: 'Hero', operationId: 'stale', requestId: 'stale', epoch: 0, event: {type: 'move', blockId: 'b', newCoordinate: {x: 1, y: 2}}});
    assert.equal(reply(second, 'stale').code, 'projectReplaced');
    await rooms.handle(room, second, {type: 'event', target: 'Hero', operationId: 'fresh', requestId: 'fresh', epoch: 1, event: {type: 'move', blockId: 'b', newCoordinate: {x: 1, y: 2}}});
    assert.equal(reply(second, 'fresh').type, 'ack');
    await rooms.handle(room, second, {type: 'snapshot', requestId: 'snap', version: room.version, epoch: 0, project: imported});
    assert.equal(reply(second, 'snap').accepted, false);

    const loaded = await new Rooms(directory).get(room.id);
    assert.deepEqual(loaded.project, imported);
    assert.equal(loaded.epoch, 1);
    assert.equal(loaded.title, 'Hero game');
    assert.deepEqual(loaded.events.map(item => item.operationId), ['fresh']);
});

test('an import is refused while the other person edits, and invalid imports are refused', async t => {
    const {rooms, room, first, second} = await fixture(t);
    await rooms.handle(room, second, {type: 'lock', target: 'Sprite1', requestId: 'lock'});
    await rooms.handle(room, first, {type: 'import', requestId: 'busy', project: imported, title: 'Hero game'});
    assert.equal(reply(first, 'busy').code, 'importBusy');
    rooms.release(room, second);
    const cases = {
        project: [{targets: []}, null, {...imported, extensions: ['videoSensing']}],
        title: ['', 'a\nb', undefined]
    };
    for (const [index, project] of cases.project.entries()) {
        await rooms.handle(room, first, {type: 'import', requestId: `project-${index}`, project, title: 'ok'});
        assert.equal(reply(first, `project-${index}`).code, 'importInvalid');
    }
    for (const [index, title] of cases.title.entries()) {
        await rooms.handle(room, first, {type: 'import', requestId: `title-${index}`, project: imported, title});
        assert.equal(reply(first, `title-${index}`).code, 'importInvalid');
    }
    const large = {targets: [{name: 'Stage', isStage: true, blocks: {}, padding: 'x'.repeat(4 * 1024 * 1024)}]};
    await rooms.handle(room, first, {type: 'import', requestId: 'large', project: large, title: 'ok'});
    assert.equal(reply(first, 'large').code, 'importInvalid');
    assert.equal(room.epoch, 0);
    assert.deepEqual(room.project, project);
});

test('pointers outside the code area are shared as fractions of a known place', async t => {
    const {rooms, room, first, second} = await fixture(t);
    const sent = async presence => {
        first.lastPresence = 0;
        const before = second.socket.messages.length;
        await rooms.handle(room, first, {type: 'presence', presence});
        return second.socket.messages.length > before ? second.socket.messages.at(-1).presence : undefined;
    };
    assert.deepEqual(await sent({target: 'Sprite1', tab: 'costumes', area: 'paint', x: 0.5, y: 0.25, down: true, scale: 9, drag: {svg: '<svg/>', x: 1, y: 1}}),
        {target: 'Sprite1', tab: 'costumes', down: true, area: 'paint', x: 0.5, y: 0.25});
    assert.equal((await sent({target: 'Stage', area: 'stage', x: 0.1, y: 0.9})).tab, 'code');
    // Older clients send no place: the code area.
    assert.equal((await sent({target: 'Sprite1', x: 10, y: 20, scale: 1, scrollX: 0, scrollY: 0, drag: null})).area, 'code');
    for (const presence of [
        {target: 'Sprite1', area: 'menu', x: 0.5, y: 0.5},
        {target: 'Sprite1', area: 'stage', x: 5, y: 0.5},
        {target: 'Sprite1', area: 'code', x: 1, y: 2}
    ]) assert.equal(await sent(presence), undefined, JSON.stringify(presence));
});

test('participants share which sprite and tab they have open', async t => {
    const {rooms, room, first, second} = await fixture(t);
    await rooms.handle(room, first, {type: 'view', target: 'Sprite1', tab: 'sounds'});
    const update = second.socket.messages.at(-1);
    assert.equal(update.type, 'participants');
    assert.deepEqual(update.participants.find(person => person.id === first.id).view, {target: 'Sprite1', tab: 'sounds'});
    // Repeats and invalid views send nothing.
    const count = second.socket.messages.length;
    await rooms.handle(room, first, {type: 'view', target: 'Sprite1', tab: 'sounds'});
    await rooms.handle(room, first, {type: 'view', target: 'Sprite1', tab: 'blocks'});
    await rooms.handle(room, first, {type: 'view', target: 42, tab: 'code'});
    assert.equal(second.socket.messages.length, count);
    assert.deepEqual(first.view, {target: 'Sprite1', tab: 'sounds'});
});
