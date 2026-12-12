import {test, expect} from '@playwright/test';
import {join, rejoin} from './helpers.js';

// A 2×2 red PNG.
const PNG = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAIAAAACCAIAAAD91JpzAAAAFklEQVR4nGP8z8DAwMDAxMDAwMDAAAANHQEDK+mmyAAAAABJRU5ErkJggg==', 'base64');
const CIRCLE = '<svg xmlns="http://www.w3.org/2000/svg" width="40" height="40"><circle cx="20" cy="20" r="18" fill="#e33"/></svg>';

// Runs in the page: costume and sound names of a target, plus whether each file is loaded.
const assets = (page, name) => page.evaluate(targetName => {
    const target = window.spriteDuet.vm.runtime.targets.find(item => item.isOriginal && item.getName() === targetName);
    const describe = item => `${item.name}:${item.assetId}.${item.dataFormat}:${item.asset?.data?.length > 0 ? 'loaded' : 'missing'}`;
    return {costumes: target.getCostumes().map(describe), sounds: target.getSounds().map(describe)};
}, name);
const idle = page => expect.poll(() => page.evaluate(() => window.spriteDuet.client.locks.length)).toBe(0);
const saved = page => expect(page.locator('#save-status')).toContainText('Saved');

test('costumes, sounds and backdrops are shared through the room asset store', async ({browser, request}) => {
    const response = await request.post('/api/rooms');
    const room = await response.json();
    const alice = await join(browser, room.path, 'PixelPilot');
    const bob = await join(browser, room.path, 'BlockExplorer');
    const a = alice.page;
    const b = bob.page;

    // Alice opens the costume tab and uploads a picture as a new costume.
    await a.getByRole('tab', {name: 'Costumes'}).click();
    const upload = a.locator('[class*="gui_editor-wrapper"] input[type="file"][accept*=".png"]').first();
    await upload.setInputFiles({name: 'red.png', mimeType: 'image/png', buffer: PNG});
    await expect.poll(async () => (await assets(b, 'Player')).costumes.length).toBe(3);
    await expect.poll(async () => assets(b, 'Player')).toEqual(await assets(a, 'Player'));
    const png = (await assets(b, 'Player')).costumes[2];
    expect(png).toMatch(/\.png:loaded$/);

    // The file is in the room's store, served as data only.
    const file = await request.get(`/api/rooms/${room.id}/assets/${png.split(':')[1]}`);
    expect(file.status()).toBe(200);
    expect(file.headers()['content-type']).toBe('image/png');
    expect(file.headers()['content-security-policy']).toContain('sandbox');

    // Alice draws a rectangle on the first costume. While she holds the sprite, Bob cannot change its costumes.
    await idle(a);
    await a.locator('[class*="sprite-selector-item_sprite-selector-item"]').first().click();
    const unpainted = (await assets(a, 'Player')).costumes[0];
    await a.locator('[title="Rectangle"]').click();
    const canvas = await a.locator('[class*="paint-editor_canvas-container"] canvas').first().boundingBox();
    await a.mouse.move(canvas.x + 60, canvas.y + 60);
    await a.mouse.down();
    await a.mouse.move(canvas.x + 160, canvas.y + 140, {steps: 6});
    await b.getByRole('tab', {name: 'Costumes'}).click();
    await expect.poll(() => b.evaluate(() => window.spriteDuet.client.blocked()?.target)).toBe('Player');
    await a.mouse.up();
    await expect.poll(async () => (await assets(a, 'Player')).costumes[0]).not.toBe(unpainted);
    await expect.poll(async () => (await assets(b, 'Player')).costumes[0]).toBe((await assets(a, 'Player')).costumes[0]);

    // Changing a costume's file from code, renaming, duplicating and deleting are shared too.
    await idle(a);
    await a.evaluate(svg => window.spriteDuet.vm.updateSvg(0, svg, 20, 20), CIRCLE);
    await a.evaluate(() => window.spriteDuet.vm.renameCostume(2, 'Red square'));
    await a.evaluate(() => window.spriteDuet.vm.duplicateCostume(0));
    await a.evaluate(() => window.spriteDuet.vm.deleteCostume(1));
    await a.evaluate(() => window.spriteDuet.vm.duplicateSound(0));
    await a.evaluate(() => window.spriteDuet.vm.renameSound(1, 'Echo'));
    await saved(a);
    await expect.poll(async () => assets(b, 'Player')).toEqual(await assets(a, 'Player'));
    const shared = await assets(b, 'Player');
    expect(shared.costumes).toHaveLength(3);
    expect(shared.costumes[2]).toMatch(/^Red square:/);
    expect(shared.sounds.map(sound => sound.split(':')[0])).toContain('Echo');
    const painted = await b.evaluate(() => window.spriteDuet.vm.runtime.targets.find(item => item.getName() === 'Player').getCostumes()[0].asset.decodeText());
    expect(painted).toContain('circle');

    // Backdrops are the stage's costumes.
    await a.locator('[class*="stage-selector_stage-selector"]').click();
    await idle(a);
    await a.evaluate(svg => window.spriteDuet.vm.updateSvg(0, svg, 20, 20), CIRCLE);
    await a.evaluate(() => window.spriteDuet.vm.duplicateCostume(0));
    await saved(a);
    await expect.poll(async () => (await assets(b, 'Stage')).costumes.length).toBe(2);
    expect(await assets(b, 'Stage')).toEqual(await assets(a, 'Stage'));

    // Bob gets every file back from the room's store after a reload.
    const before = {player: await assets(a, 'Player'), stage: await assets(a, 'Stage')};
    await b.reload();
    await rejoin(b);
    expect(await assets(b, 'Player')).toEqual(before.player);
    expect(await assets(b, 'Stage')).toEqual(before.stage);
    expect(await a.evaluate(() => window.cspViolations)).toEqual([]);
    expect(await b.evaluate(() => window.cspViolations)).toEqual([]);
    await alice.context.close();
    await bob.context.close();
});
