import {test, expect} from '@playwright/test';
import {join, rejoin} from './helpers.js';

// Runs in the page: the names of the project's sprites and stage, in order.
const names = page => page.evaluate(() => window.spriteDuet.vm.runtime.targets.filter(target => target.isOriginal).map(target => target.getName()));
const showing = page => page.evaluate(() => window.spriteDuet.vm.editingTarget.getName());
// The steps value of a target's first "move" block, read from the VM.
const steps = (page, name) => page.evaluate(spriteName => {
    const target = window.spriteDuet.vm.runtime.targets.find(item => item.isOriginal && item.getName() === spriteName);
    const blocks = target.blocks._blocks;
    const move = Object.values(blocks).find(block => block.opcode === 'motion_movesteps');
    return String(blocks[move.inputs.STEPS.block].fields.NUM.value);
}, name);
const blockIds = (page, name) => page.evaluate(spriteName => {
    const target = window.spriteDuet.vm.runtime.targets.find(item => item.isOriginal && item.getName() === spriteName);
    return Object.keys(target.blocks._blocks).sort();
}, name);
// Changes the steps of the first "move" block in the code area, like typing a new number.
const setSteps = (page, value) => page.evaluate(number => {
    const move = window.spriteDuet.workspace.getAllBlocks(false).find(block => block.type === 'motion_movesteps');
    move.getInputTargetBlock('STEPS').setFieldValue(number, 'NUM');
}, value);
const spriteTile = (page, name) => page.locator('[class*="sprite-selector-item_sprite-selector-item"]').filter({has: page.getByText(name, {exact: true})});

test('sprites and the stage are shared: duplicate, parallel edits, rename, position, delete and reload', async ({browser, request}) => {
    const response = await request.post('/api/rooms');
    const room = await response.json();
    const alice = await join(browser, room.path, 'PixelPilot');
    const bob = await join(browser, room.path, 'BlockExplorer');
    const a = alice.page;
    const b = bob.page;
    await expect.poll(() => names(b)).toEqual(['Stage', 'Player']);

    // Alice duplicates the sprite from its context menu. Bob gets it with the same block IDs and keeps his view.
    await spriteTile(a, 'Player').click({button: 'right'});
    await a.getByText('duplicate', {exact: true}).click();
    await expect.poll(() => names(b)).toEqual(['Stage', 'Player', 'Player2']);
    expect(await names(a)).toEqual(['Stage', 'Player', 'Player2']);
    expect(await showing(a)).toBe('Player2');
    expect(await showing(b)).toBe('Player');
    expect(await blockIds(b, 'Player2')).toEqual(await blockIds(a, 'Player2'));

    // Each edits a different sprite at the same time.
    await expect.poll(() => a.evaluate(() => window.spriteDuet.client.locks.length)).toBe(0);
    await Promise.all([setSteps(a, '33'), setSteps(b, '42')]);
    for (const page of [a, b]) {
        await expect.poll(() => steps(page, 'Player2')).toBe('33');
        await expect.poll(() => steps(page, 'Player')).toBe('42');
    }

    // Bob renames his sprite in the sprite info panel.
    const nameField = b.locator('[class*="sprite-info_sprite-info"] input').first();
    await nameField.fill('Hero');
    await nameField.press('Enter');
    await expect.poll(() => names(a)).toEqual(['Stage', 'Hero', 'Player2']);

    // Alice moves her sprite by typing a new x position.
    await a.evaluate(() => window.spriteDuet.vm.postSpriteInfo({x: 77}));
    await expect.poll(() => b.evaluate(() => window.spriteDuet.vm.runtime.targets.find(item => item.getName() === 'Player2').x)).toBe(77);

    // Alice switches to the stage and adds a script there.
    await a.locator('[class*="stage-selector_stage-selector"]').click();
    await expect.poll(() => showing(a)).toBe('Stage');
    await a.evaluate(() => {
        const block = window.spriteDuet.workspace.newBlock('event_whenflagclicked');
        block.initSvg();
        block.render();
        block.moveBy(80, 80);
    });
    const stageScripts = page => page.evaluate(() => Object.values(window.spriteDuet.vm.runtime.getTargetForStage().blocks._blocks).filter(block => block.opcode === 'event_whenflagclicked').length);
    await expect.poll(() => stageScripts(b)).toBe(1);

    // Alice deletes the duplicate; Bob may still click the remaining sprite.
    await expect.poll(() => a.evaluate(() => window.spriteDuet.client.locks.length)).toBe(0);
    await spriteTile(a, 'Player2').click({button: 'right'});
    await a.getByText('delete', {exact: true}).click();
    await a.getByRole('button', {name: 'yes'}).click();
    await expect.poll(() => names(b)).toEqual(['Stage', 'Hero']);
    await spriteTile(b, 'Hero').click();

    // Everything survives a reload.
    await b.reload();
    await rejoin(b);
    expect(await names(b)).toEqual(['Stage', 'Hero']);
    expect(await steps(b, 'Hero')).toBe('42');
    expect(await stageScripts(b)).toBe(1);
    expect(await a.evaluate(() => window.cspViolations)).toEqual([]);
    await alice.context.close();
    await bob.context.close();
});
