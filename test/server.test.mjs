import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtemp, rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import path from 'node:path';
import {Rooms} from '../server/rooms.mjs';

const socket = () => ({readyState: 1, messages: [], send(data) {this.messages.push(JSON.parse(data));}});
const project = {targets: [{name: 'Bühne', isStage: true, blocks: {}}, {name: 'Figur1', isStage: false, blocks: {}}]};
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
    await rooms.handle(room, first, {type: 'lock', target: 'Figur1'});
    await rooms.handle(room, second, {type: 'lock', target: 'Figur1', requestId: 'other'});
    assert.equal(second.socket.messages.find(message => message.requestId === 'other').granted, false);
    await rooms.handle(room, second, {type: 'event', target: 'Figur1', operationId: 'forbidden', event: {type: 'move'}});
    assert.equal(room.events.length, 0);
    rooms.detach(room, first);
    await rooms.handle(room, second, {type: 'lock', target: 'Figur1', requestId: 'again'});
    assert.equal(second.socket.messages.find(message => message.requestId === 'again').granted, true);
});

test('acknowledged events survive a fresh server instance and retries are idempotent', async t => {
    const {rooms, room, first, second, directory} = await fixture(t);
    await rooms.handle(room, first, {type: 'lock', target: 'Figur1'});
    const message = {type: 'event', target: 'Figur1', operationId: 'unique-op', event: {type: 'move', blockId: 'block', newCoordinate: {x: 10, y: 20}}};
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
    const presence = {target: 'Figur1', x: 10, y: 20, scale: 1, scrollX: 0, scrollY: 0, drag: null};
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
    await rooms.handle(room, first, {type: 'lock', target: 'Figur1'});
    rooms.expire(room, Date.now() + 10000);
    assert.equal(room.locks.size, 0);
    assert.ok(second.socket.messages.some(message => message.type === 'presence' && message.presence === null));
    await rooms.handle(room, second, {type: 'lock', target: 'Figur1', requestId: 'new'});
    assert.equal(second.socket.messages.find(message => message.requestId === 'new').granted, true);
});
