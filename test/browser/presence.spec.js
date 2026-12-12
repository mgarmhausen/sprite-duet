import {test, expect} from '@playwright/test';
import {join} from './helpers.js';

// Runs in the page: where the other person's pointer is drawn, relative to an element, as a fraction of its size.
const pointerIn = (page, selector) => page.evaluate(selector => {
    const pointer = document.querySelector('.remote-pointer');
    if (!pointer || pointer.hidden) return null;
    const at = pointer.getBoundingClientRect();
    const box = document.querySelector(selector).getBoundingClientRect();
    return {x: Math.round((at.left - box.left) / box.width * 100) / 100, y: Math.round((at.top - box.top) / box.height * 100) / 100};
}, selector);
// Moves the mouse to a fraction of an element's size, in a few steps so the pointer updates are sent.
async function moveTo(page, selector, x, y) {
    const box = await page.locator(selector).first().boundingBox();
    await page.mouse.move(box.x + box.width * x, box.y + box.height * y, {steps: 4});
}
const markText = (page, kind) => page.evaluate(kind => [...document.querySelectorAll(`.${kind}-mark`)].filter(mark => !mark.hidden).map(mark => mark.textContent), kind);
// Runs in the page: whether a visible mark sits on the given element.
const markOn = (page, kind, selector) => page.evaluate(([kind, selector]) => {
    const mark = [...document.querySelectorAll(`.${kind}-mark`)].find(item => !item.hidden);
    if (!mark) return false;
    const at = mark.getBoundingClientRect();
    const box = document.querySelector(selector).getBoundingClientRect();
    return at.left + 4 >= box.left && at.left <= box.right && at.bottom >= box.top && at.top <= box.bottom;
}, [kind, selector]);

const STAGE = '[class*="stage_stage-wrapper"]';
const PAINT = '[class*="paint-editor_canvas-container"]';

test('pointers show on the stage, the paint editor and the sprite list, and marks show the other person\'s sprite and tab', async ({browser, request}) => {
    const response = await request.post('/api/rooms');
    const room = await response.json();
    // Different window sizes: positions are shared as fractions of each place.
    const alice = await join(browser, room.path, 'PixelPilot');
    const bob = await join(browser, room.path, 'BlockExplorer', {viewport: {width: 1280, height: 900}});
    const a = alice.page;
    const b = bob.page;

    // Bob points at the stage: Alice sees his pointer at the same spot of her stage.
    await moveTo(b, STAGE, 0.25, 0.75);
    await expect.poll(() => pointerIn(a, STAGE)).toEqual({x: 0.25, y: 0.75});

    // The sprite list is the same for both, so the pointer shows there too.
    await moveTo(b, '[class*="target-pane_target-pane"]', 0.1, 0.5);
    await expect.poll(() => pointerIn(a, '[class*="target-pane_target-pane"]')).toEqual({x: 0.1, y: 0.5});

    // Both start on the Player sprite's code: Alice sees Bob's mark on that sprite and on the Code tab.
    await expect.poll(() => markText(a, 'sprite')).toEqual(['BlockExplorer']);
    expect(await markOn(a, 'sprite', '[class*="sprite-selector-item_sprite-selector-item"]')).toBe(true);
    expect(await markOn(a, 'tab', '[role="tab"]:nth-child(1)')).toBe(true);

    // Bob opens the costumes. The tab mark moves; his pointer over the paint editor only shows where it is open too.
    await b.getByRole('tab', {name: 'Costumes'}).click();
    await expect.poll(() => markOn(a, 'tab', '[role="tab"]:nth-child(2)')).toBe(true);
    await moveTo(b, PAINT, 0.5, 0.4);
    await expect.poll(() => a.evaluate(() => window.spriteDuet.client.remotes.values().next().value?.presence?.area)).toBe('paint');
    expect(await pointerIn(a, STAGE)).toBe(null);
    await a.getByRole('tab', {name: 'Costumes'}).click();
    await moveTo(b, PAINT, 0.6, 0.3);
    await expect.poll(() => pointerIn(a, PAINT)).toEqual({x: 0.6, y: 0.3});

    // Bob opens the stage: his sprite mark moves there, and Alice no longer sees a tab mark.
    await b.locator('[class*="stage-selector_stage-selector"]').click();
    await expect.poll(() => markOn(a, 'sprite', '[class*="stage-selector_stage-selector"]')).toBe(true);
    expect(await markText(a, 'tab')).toEqual([]);

    // When Bob leaves, his marks disappear.
    await bob.context.close();
    await expect.poll(() => markText(a, 'sprite')).toEqual([]);
    await alice.context.close();
});
