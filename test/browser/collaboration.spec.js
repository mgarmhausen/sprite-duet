import {test, expect} from '@playwright/test';
import {WebSocket} from 'ws';
import {once} from 'node:events';

async function join(browser, path, name, viewport = {width: 1440, height: 1000}) {
    const context = await browser.newContext({viewport, locale: 'de-DE', acceptDownloads: true});
    const page = await context.newPage();
    page.on('pageerror', error => console.log(`[${name}] PAGE ERROR: ${error.message}`));
    page.on('console', message => {if (message.type() === 'error') console.log(`[${name}] ${message.text().slice(0, 350)}`);});
    // Record Content-Security-Policy violations so a test can assert that the editor works under the server's policy.
    await page.addInitScript(() => {
        window.cspViolations = [];
        document.addEventListener('securitypolicyviolation', event => window.cspViolations.push(`${event.violatedDirective} ${event.blockedURI}`));
    });
    await page.goto(path);
    await page.getByLabel('Dein Spitzname').fill(name);
    await page.getByRole('button', {name: 'Ab ins Projekt'}).click();
    await expect.poll(() => page.evaluate(() => !!window.spriteDuet?.client?.ready), {timeout: 45000}).toBe(true);
    return {page, context};
}

test('two browsers share real Scratch blocks, live cursor, ghost, reload and export', async ({browser, request}) => {
    const response = await request.post('/api/rooms');
    const room = await response.json();
    const alice = await join(browser, room.path, 'Pixelpilot');
    const bob = await join(browser, room.path, 'Blockforscher', {width: 1280, height: 900});
    const a = alice.page;
    const b = bob.page;
    await expect(a.locator('#participants')).toContainText('Blockforscher');
    await expect(b.locator('#participants')).toContainText('Pixelpilot');
    await expect.poll(() => a.evaluate(() => !!window.spriteDuet.workspace.getBlockById('demo-flag'))).toBe(true);
    await expect.poll(() => b.evaluate(() => !!window.spriteDuet.workspace.getBlockById('demo-flag'))).toBe(true);
    const point = await a.evaluate(() => {
        const rect = window.spriteDuet.workspace.getBlockById('demo-flag').getSvgRoot().getBoundingClientRect();
        return {x: rect.x + 35, y: rect.y + 19};
    });
    await a.mouse.move(point.x, point.y);
    await expect(b.locator('.remote-pointer')).toBeVisible();
    await expect(b.locator('.pointer-name')).toHaveText('Pixelpilot');
    await a.mouse.down();
    await a.mouse.move(point.x + 90, point.y + 70, {steps: 12});
    await expect(b.locator('.remote-ghost')).toBeVisible();
    await expect.poll(() => b.evaluate(() => [...window.spriteDuet.client.remotes.values()].some(remote => !!remote.presence?.drag))).toBe(true);
    await b.screenshot({path: 'test-results/live-drag.png'});
    await a.mouse.move(point.x + 170, point.y + 100, {steps: 8});
    await a.mouse.up();
    await expect(b.locator('.remote-ghost')).toBeHidden();
    await expect.poll(() => a.evaluate(() => window.spriteDuet.client.version)).toBeGreaterThan(0);
    await expect.poll(async () => {
        const first = await a.evaluate(() => window.spriteDuet.workspace.getBlockById('demo-flag').getRelativeToSurfaceXY());
        const second = await b.evaluate(() => window.spriteDuet.workspace.getBlockById('demo-flag').getRelativeToSurfaceXY());
        return Math.abs(first.x - second.x) + Math.abs(first.y - second.y);
    }).toBeLessThan(2);
    await expect(a.locator('#save-status')).toContainText('Gespeichert');
    await a.locator('button[class*="green-flag_green-flag-button"]').click();
    await expect.poll(() => a.evaluate(() => window.spriteDuet.vm.runtime.threads.some(thread => !thread.isKilled))).toBe(true);
    await a.evaluate(() => window.spriteDuet.vm.stopAll());

    // A committed field change must update both the visible block and the VM.
    await a.waitForTimeout(700);
    await a.evaluate(() => {
        const {workspace} = window.spriteDuet;
        const input = workspace.getBlockById('demo-move').getInputTargetBlock('STEPS');
        input.setFieldValue('25', 'NUM');
    });
    await expect.poll(() => b.evaluate(() => window.spriteDuet.workspace.getBlockById('demo-move').getInputTargetBlock('STEPS').getFieldValue('NUM'))).toBe('25');
    await expect.poll(() => b.evaluate(() => {
        const {vm, workspace} = window.spriteDuet;
        const id = workspace.getBlockById('demo-move').getInputTargetBlock('STEPS').id;
        return String(vm.editingTarget.blocks.getBlock(id).fields.NUM.value);
    })).toBe('25');
    await b.reload();
    await b.getByRole('button', {name: 'Ab ins Projekt'}).click();
    await expect.poll(() => b.evaluate(() => !!window.spriteDuet?.client?.ready), {timeout: 45000}).toBe(true);
    await expect.poll(() => b.evaluate(() => window.spriteDuet.workspace.getBlockById('demo-move').getInputTargetBlock('STEPS').getFieldValue('NUM'))).toBe('25');

    const downloadReady = b.waitForEvent('download');
    await b.locator('#download').click();
    const download = await downloadReady;
    expect(download.suggestedFilename()).toMatch(/\.sb3$/);
    await a.screenshot({path: 'test-results/studio.png'});
    expect(await a.evaluate(() => window.cspViolations)).toEqual([]);
    expect(await b.evaluate(() => window.cspViolations)).toEqual([]);
    await alice.context.close();
    await bob.context.close();
});

test('landing page is usable on a narrow screen', async ({page}) => {
    await page.setViewportSize({width: 390, height: 844});
    await page.goto('/');
    await expect(page.getByRole('heading', {name: /Du hast eine Idee/})).toBeVisible();
    await expect(page.getByRole('button', {name: /Gemeinsames Projekt starten/})).toBeVisible();
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
    await page.screenshot({path: 'test-results/landing-mobile.png', fullPage: true});
});

test('source download is available and cross-origin room creation is rejected', async ({request, baseURL}) => {
    const source = await request.get('/source?lang=de');
    expect(source.status()).toBe(200);
    expect(await source.text()).toContain('Vollständigen Quellcode');
    const archive = await request.get('/source.tar.gz');
    expect(archive.status()).toBe(200);
    expect((await archive.body()).subarray(0, 2).toString('hex')).toBe('1f8b');
    const forbidden = await request.post('/api/rooms', {headers: {Origin: 'https://unrelated.example'}});
    expect(forbidden.status()).toBe(403);
    const room = await (await request.post('/api/rooms')).json();
    const url = new URL(`/live?room=${room.id}&name=Validation`, baseURL);
    url.protocol = 'ws:';
    const socket = new WebSocket(url);
    await once(socket, 'open');
    socket.send('null');
    const [code] = await once(socket, 'close');
    expect(code).toBe(1007);
    expect((await request.get('/api/health')).status()).toBe(200);
});

test('each participant can choose a language and keep their room and saved edits', async ({browser, request}) => {
    const {path} = await (await request.post('/api/rooms')).json();
    const {page: german, context: germanContext} = await join(browser, path, 'Mila');
    const englishContext = await browser.newContext({locale: 'fr-FR'});
    const english = await englishContext.newPage();
    await english.goto(path);
    await expect(english.getByLabel('Your nickname')).toBeVisible();
    await english.getByLabel('Your nickname').fill('Finn');
    await english.locator('#join-dialog select').selectOption('de');
    await expect(english.getByLabel('Dein Spitzname')).toHaveValue('Finn');
    await english.locator('#join-dialog select').selectOption('en');
    await english.getByRole('button', {name: 'Join the project'}).click();
    await expect(english.locator('#save-status')).toContainText('Saved');
    await expect(english.getByRole('tab', {name: 'Code', exact: true})).toBeVisible();
    await expect(german.getByRole('tab', {name: 'Skripte', exact: true})).toBeVisible();

    await german.evaluate(() => {
        window.spriteDuet.workspace.getBlockById('demo-move').getInputTargetBlock('STEPS').setFieldValue('41', 'NUM');
    });
    const steps = page => page.evaluate(() => window.spriteDuet?.workspace.getBlockById('demo-move')?.getInputTargetBlock('STEPS').getFieldValue('NUM'));
    await expect.poll(() => steps(english)).toBe('41');
    await english.locator('.studio-header select').selectOption('de');
    await expect(english.locator('#save-status')).toContainText('Gespeichert');
    await expect(english.locator('#join-dialog')).toBeHidden();
    await expect(english.locator('#participants')).toContainText('Finn (du)');
    await expect(english.getByRole('tab', {name: 'Skripte', exact: true})).toBeVisible();
    expect(await steps(english)).toBe('41');
    expect(new URL(english.url()).pathname).toBe(path);
    await english.goto('/');
    await expect(english.getByRole('button', {name: 'Gemeinsames Projekt starten'})).toBeVisible();
    await germanContext.close();
    await englishContext.close();
});

test('new blocks from the palette, zoom, reverse editing and reconnect preserve the shared project', async ({browser, request}) => {
    const room = await (await request.post('/api/rooms')).json();
    const alice = await join(browser, room.path, 'Mila');
    const bob = await join(browser, room.path, 'Finn', {width: 1280, height: 900});
    const a = alice.page;
    const b = bob.page;
    await b.evaluate(() => {const w = window.spriteDuet.workspace; w.setScale(.65); w.scroll(-35, -20);});
    const before = await a.evaluate(() => window.spriteDuet.workspace.getTopBlocks(false).length);
    const block = await a.evaluate(() => {
        const candidate = window.spriteDuet.workspace.getFlyout().getWorkspace().getTopBlocks(false).find(block => block.type === 'motion_movesteps');
        const rect = candidate.getSvgRoot().getBoundingClientRect();
        return {x: rect.x, y: rect.y, width: rect.width, height: rect.height};
    });
    const destination = await a.evaluate(() => {
        const rect = window.spriteDuet.workspace.getParentSvg().getBoundingClientRect();
        return {x: rect.x + rect.width - 190, y: rect.y + 360};
    });
    await a.mouse.move(block.x + 30, block.y + 17);
    await a.mouse.down();
    await a.mouse.move(destination.x, destination.y, {steps: 18});
    await expect(b.locator('.remote-ghost')).toBeVisible();
    await a.mouse.up();
    await expect.poll(() => b.evaluate(() => window.spriteDuet.workspace.getTopBlocks(false).length)).toBe(before + 1);
    const newId = await a.evaluate(() => window.spriteDuet.workspace.getTopBlocks(false).find(block => block.id !== 'demo-flag').id);
    await expect.poll(() => b.evaluate(id => !!window.spriteDuet.vm.editingTarget.blocks.getBlock(id), newId)).toBe(true);
    await expect.poll(() => a.evaluate(() => window.spriteDuet.client.locks.length)).toBe(0);
    // Editing back in the other direction must carry the generated shadow IDs.
    await b.evaluate(id => window.spriteDuet.workspace.getBlockById(id).getInputTargetBlock('STEPS').setFieldValue('42', 'NUM'), newId);
    await expect.poll(() => a.evaluate(id => window.spriteDuet.workspace.getBlockById(id).getInputTargetBlock('STEPS').getFieldValue('NUM'), newId)).toBe('42');
    await expect.poll(() => b.evaluate(() => window.spriteDuet.client.locks.length)).toBe(0);
    const point = await a.evaluate(id => {const r = window.spriteDuet.workspace.getBlockById(id).getSvgRoot().getBoundingClientRect(); return {x: r.x + 20, y: r.y + 15};}, newId);
    await a.mouse.move(point.x, point.y);
    await a.mouse.down();
    await a.mouse.move(point.x - 70, point.y + 45, {steps: 8});
    await expect(b.locator('.remote-ghost')).toBeVisible();
    await a.evaluate(() => window.spriteDuet.client.socket.close());
    await expect(b.locator('.remote-ghost')).toHaveCount(0);
    await expect.poll(() => a.evaluate(() => !!window.spriteDuet.client.ready)).toBe(true);
    await a.mouse.up();
    await expect.poll(() => a.evaluate(id => window.spriteDuet.workspace.getBlockById(id).getInputTargetBlock('STEPS').getFieldValue('NUM'), newId)).toBe('42');
    await alice.context.close();
    await bob.context.close();
});
