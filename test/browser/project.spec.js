import {test, expect} from '@playwright/test';
import {join, rejoin} from './helpers.js';

// A 2×2 red PNG.
const PNG = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAIAAAACCAIAAAD91JpzAAAAFklEQVR4nGP8z8DAwMDAxMDAwMDAAAANHQEDK+mmyAAAAABJRU5ErkJggg==', 'base64');

// Runs in the page: each original target's name, costume files and block opcodes.
const project = page => page.evaluate(() => window.spriteDuet.vm.runtime.targets.filter(target => target.isOriginal).map(target => ({
    name: target.getName(),
    costumes: target.getCostumes().map(costume => `${costume.assetId}.${costume.dataFormat}:${costume.asset?.data?.length > 0}`),
    blocks: Object.values(target.blocks._blocks).map(block => block.opcode).sort()
})));
const idle = page => expect.poll(() => page.evaluate(() => window.spriteDuet.client.locks.length)).toBe(0);
const title = page => page.locator('#project-title');

test('the project title can be changed by both and is kept', async ({browser, request}) => {
    const response = await request.post('/api/rooms');
    const room = await response.json();
    const alice = await join(browser, room.path, 'PixelPilot');
    const bob = await join(browser, room.path, 'BlockExplorer');
    const a = alice.page;
    const b = bob.page;
    await expect(title(b)).toHaveValue('Our first adventure');

    await title(a).fill('Space race');
    await title(a).press('Enter');
    await expect(title(b)).toHaveValue('Space race');
    await expect(b).toHaveTitle('SpriteDuet · Space race');

    // Escape keeps the stored title.
    await title(b).fill('Nope');
    await title(b).press('Escape');
    await expect(title(b)).toHaveValue('Space race');

    // The download is named after the title.
    const download = b.waitForEvent('download');
    await b.locator('#download').click();
    expect((await download).suggestedFilename()).toBe('Space race.sb3');

    await a.reload();
    await rejoin(a);
    await expect(title(a)).toHaveValue('Space race');
    await alice.context.close();
    await bob.context.close();
});

test('a Scratch file replaces the project for both', async ({browser, request}) => {
    test.setTimeout(120000);
    // Carol makes a project in a room of her own: a sprite called Hero with an uploaded costume and a script.
    const other = await (await request.post('/api/rooms')).json();
    const carol = await join(browser, other.path, 'Carol');
    const c = carol.page;
    await c.getByRole('tab', {name: 'Costumes'}).click();
    await c.locator('[class*="gui_editor-wrapper"] input[type="file"][accept*=".png"]').first().setInputFiles({name: 'red.png', mimeType: 'image/png', buffer: PNG});
    await expect.poll(async () => (await project(c))[1].costumes.length).toBe(3);
    await c.evaluate(() => {
        const {vm} = window.spriteDuet;
        vm.renameSprite(vm.editingTarget.id, 'Hero');
    });
    await idle(c);
    const file = Buffer.from(await c.evaluate(async () => [...new Uint8Array(await (await window.spriteDuet.vm.saveProjectSb3()).arrayBuffer())]));
    const expected = await project(c);
    await carol.context.close();

    const response = await request.post('/api/rooms');
    const room = await response.json();
    const alice = await join(browser, room.path, 'PixelPilot');
    const bob = await join(browser, room.path, 'BlockExplorer');
    const a = alice.page;
    const b = bob.page;

    // While Bob holds a sprite, Alice's import is refused and her project stays.
    await b.evaluate(() => window.spriteDuet.client.acquire());
    await expect.poll(() => a.evaluate(() => window.spriteDuet.client.locks.length)).toBe(1);
    await a.locator('#import-file').setInputFiles({name: 'Hero game.sb3', mimeType: 'application/x.scratch.sb3', buffer: file});
    await a.getByRole('button', {name: 'Replace'}).click();
    await expect(a.locator('#toast')).toContainText('Your friend is editing');
    await expect.poll(() => a.evaluate(() => window.spriteDuet.client.ready)).toBe(true);
    expect((await project(a))[1].name).toBe('Player');
    await b.evaluate(() => window.spriteDuet.client.send({type: 'unlock'}));
    await idle(a);

    // Cancelling the dialog changes nothing.
    await a.locator('#import-file').setInputFiles({name: 'Hero game.sb3', mimeType: 'application/x.scratch.sb3', buffer: file});
    await a.getByRole('button', {name: 'Cancel'}).click();
    expect((await project(a))[1].name).toBe('Player');

    await a.locator('#import-file').setInputFiles({name: 'Hero game.sb3', mimeType: 'application/x.scratch.sb3', buffer: file});
    await a.getByRole('button', {name: 'Replace'}).click();
    await expect(a.locator('#toast')).toContainText('“Hero game” is loaded.');
    await expect(b.locator('#toast')).toContainText('PixelPilot loaded a different project.');
    // Loading a file cleans its SVG costumes, which can change their IDs, so compare everything else with the file.
    const withoutSvg = targets => targets.map(target => ({...target, costumes: target.costumes.filter(costume => !costume.includes('.svg'))}));
    await expect.poll(async () => withoutSvg(await project(b))).toEqual(withoutSvg(expected));
    await expect.poll(() => project(b)).toEqual(await project(a));
    const imported = await project(a);
    await expect(title(b)).toHaveValue('Hero game');

    // Both keep editing the new project.
    await b.evaluate(() => {
        const {vm} = window.spriteDuet;
        vm.renameSprite(vm.editingTarget.id, 'Hero 2');
    });
    await expect.poll(async () => (await project(a))[1].name).toBe('Hero 2');

    // The uploaded costume comes from the room's store after a reload.
    await idle(b);
    await a.reload();
    await rejoin(a);
    expect((await project(a))[1].costumes).toEqual(imported[1].costumes);
    await alice.context.close();
    await bob.context.close();
});

test('files that are not Scratch 3 projects, or need other extensions, are refused', async ({browser, request}) => {
    const response = await request.post('/api/rooms');
    const room = await response.json();
    const alice = await join(browser, room.path, 'PixelPilot');
    const a = alice.page;
    const before = await project(a);
    await a.locator('#import-file').setInputFiles({name: 'notes.sb3', mimeType: 'application/x.scratch.sb3', buffer: Buffer.from('not a project')});
    await a.getByRole('button', {name: 'Replace'}).click();
    await expect(a.locator('#toast')).toContainText('This file cannot be loaded');
    await expect.poll(() => a.evaluate(() => window.spriteDuet.client.ready)).toBe(true);
    expect(await project(a)).toEqual(before);

    // A project that needs an extension SpriteDuet does not offer is refused before anything is replaced.
    const json = await a.evaluate(() => JSON.parse(window.spriteDuet.vm.toJSON()));
    // The editor loads extensions for the blocks a project uses.
    json.extensions = ['videoSensing'];
    json.targets[1].name = 'Watcher';
    json.targets[1].blocks.camera = {opcode: 'videoSensing_videoToggle', next: null, parent: null, inputs: {}, fields: {VIDEO_STATE: ['on', null]}, shadow: false, topLevel: true, x: 0, y: 0};
    await a.locator('#import-file').setInputFiles({name: 'camera.sb3', mimeType: 'application/x.scratch.sb3', buffer: Buffer.from(JSON.stringify(json))});
    await a.getByRole('button', {name: 'Replace'}).click();
    await expect(a.locator('#toast')).toContainText('uses an extension SpriteDuet does not offer');
    await expect.poll(() => a.evaluate(() => window.spriteDuet.client.ready)).toBe(true);
    expect(await project(a)).toEqual(before);
    expect(await a.evaluate(() => window.spriteDuet.vm.extensionManager.isExtensionLoaded('videoSensing'))).toBe(false);
    await alice.context.close();
});
