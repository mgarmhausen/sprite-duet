import {test, expect} from '@playwright/test';
import {join, rejoin, text} from './helpers.js';

const loaded = (page, id) => page.evaluate(extension => window.spriteDuet.vm.extensionManager.isExtensionLoaded(extension), id);
const penBlocks = page => page.evaluate(() => Object.values(window.spriteDuet.vm.editingTarget.blocks._blocks).filter(block => block.opcode === 'pen_clear').length);

test('extensions are loaded in both browsers, and unshared ones are not offered', async ({browser, request}) => {
    const response = await request.post('/api/rooms');
    const room = await response.json();
    const alice = await join(browser, room.path, 'PixelPilot');
    const bob = await join(browser, room.path, 'BlockExplorer');
    const a = alice.page;
    const b = bob.page;

    // Alice opens the extension library. Extensions that use the camera, online services or hardware are hidden.
    await a.locator('[class*="extension-button_extension-button-container"] button').click();
    await expect(a.locator('button#pen')).toBeVisible();
    for (const hidden of ['videoSensing', 'faceSensing', 'text2speech', 'translate', 'microbit', 'ev3']) await expect(a.locator(`button#${hidden}`)).toBeHidden();
    await a.locator('button#pen').click();
    await expect.poll(() => loaded(b, 'pen')).toBe(true);
    expect(await loaded(b, 'music')).toBe(false);

    // Bob's palette has the pen blocks, and a pen block Alice adds reaches him.
    await expect.poll(() => b.evaluate(() => window.spriteDuet.workspace.getFlyout().getWorkspace().getAllBlocks(false).some(block => block.type === 'pen_clear'))).toBe(true);
    await expect.poll(() => a.evaluate(() => window.spriteDuet.client.locks.length)).toBe(0);
    await a.evaluate(() => {
        const block = window.spriteDuet.workspace.newBlock('pen_clear');
        block.initSvg();
        block.render();
        block.moveBy(300, 60);
    });
    await expect.poll(() => penBlocks(b)).toBe(1);

    // An extension that is not shared is refused with a message instead of loading.
    const refused = await a.evaluate(() => window.spriteDuet.vm.extensionManager.loadExtensionURL('videoSensing').then(() => 'loaded', error => error.message));
    expect(refused).toContain('not shared');
    await expect(a.getByText(text('en-US', 'extensionUnavailable'))).toBeVisible();
    expect(await loaded(b, 'videoSensing')).toBe(false);

    // After a reload the extension and its block are still there.
    await b.reload();
    await rejoin(b);
    expect(await loaded(b, 'pen')).toBe(true);
    expect(await penBlocks(b)).toBe(1);
    expect(await a.evaluate(() => window.cspViolations)).toEqual([]);
    await alice.context.close();
    await bob.context.close();
});
