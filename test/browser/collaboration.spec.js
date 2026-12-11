import {test, expect} from '@playwright/test';
import {WebSocket} from 'ws';
import {once} from 'node:events';
import {readFile} from 'node:fs/promises';
import {join, rejoin} from './helpers.js';

test('two browsers share real Scratch blocks, live cursor, ghost, reload and export', async ({browser, request}) => {
    const response = await request.post('/api/rooms');
    const room = await response.json();
    const alice = await join(browser, room.path, 'PixelPilot');
    const bob = await join(browser, room.path, 'BlockExplorer', {viewport: {width: 1280, height: 900}});
    const a = alice.page;
    const b = bob.page;
    await expect(a.locator('#participants')).toContainText('BlockExplorer');
    await expect(b.locator('#participants')).toContainText('PixelPilot');
    await expect.poll(() => a.evaluate(() => !!window.spriteDuet.workspace.getBlockById('demo-flag'))).toBe(true);
    await expect.poll(() => b.evaluate(() => !!window.spriteDuet.workspace.getBlockById('demo-flag'))).toBe(true);
    const point = await a.evaluate(() => {
        const rect = window.spriteDuet.workspace.getBlockById('demo-flag').getSvgRoot().getBoundingClientRect();
        return {x: rect.x + 35, y: rect.y + 19};
    });
    await a.mouse.move(point.x, point.y);
    await expect(b.locator('.remote-pointer')).toBeVisible();
    await expect(b.locator('.pointer-name')).toHaveText('PixelPilot');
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
    await expect(a.locator('#save-status')).toContainText('Saved');
    await a.locator('button[class*="green-flag_green-flag-button"]').click();
    await expect.poll(() => a.evaluate(() => window.spriteDuet.vm.runtime.threads.some(thread => !thread.isKilled))).toBe(true);
    await a.evaluate(() => window.spriteDuet.vm.stopAll());

    // A committed field change must update both the visible block and the VM.
    // Wait until the reservation from the drag above has been released, so the change starts a fresh edit.
    await expect.poll(() => a.evaluate(() => window.spriteDuet.client.locks.length)).toBe(0);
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
    await rejoin(b);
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
    await expect(page.getByRole('heading', {name: /You have an idea/})).toBeVisible();
    await expect(page.getByRole('button', {name: /Start a shared project/})).toBeVisible();
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
    await page.screenshot({path: 'test-results/landing-mobile.png', fullPage: true});
});

test('source download is available and cross-origin room creation is rejected', async ({request, baseURL}) => {
    const source = await request.get('/source');
    expect(source.status()).toBe(200);
    expect(await source.text()).toContain('Download the complete source code');
    expect(await (await request.get('/source?lang=de')).text()).toContain('Vollständigen Quellcode');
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
    const {page: german, context: germanContext} = await join(browser, path, 'Mila', {locale: 'de-DE'});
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
    const bob = await join(browser, room.path, 'Finn', {viewport: {width: 1280, height: 900}});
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

test('a long session is folded into a project snapshot that restores correctly', async ({browser, request}) => {
    const room = await (await request.post('/api/rooms')).json();
    const alice = await join(browser, room.path, 'Mila');
    const bob = await join(browser, room.path, 'Finn');
    const a = alice.page;
    const b = bob.page;
    const edits = 230;
    await a.evaluate(count => {
        const input = window.spriteDuet.workspace.getBlockById('demo-move').getInputTargetBlock('STEPS');
        for (let value = 1; value <= count; value++) input.setFieldValue(String(value), 'NUM');
    }, edits);
    await expect.poll(() => a.evaluate(() => window.spriteDuet.client.version), {timeout: 30000}).toBeGreaterThanOrEqual(edits);
    // The server keeps the snapshot in <id>.json and newer edits in <id>.log.
    const stored = async () => {
        const file = name => readFile(new URL(`../../data/${room.id}.${name}`, import.meta.url), 'utf8').catch(() => '');
        const snapshot = JSON.parse(await file('json'));
        return snapshot.events.length + (await file('log')).split('\n').filter(Boolean).length;
    };
    await expect.poll(stored, {timeout: 15000}).toBeLessThan(edits - 150);
    const steps = page => page.evaluate(() => {
        const {workspace, vm} = window.spriteDuet;
        const input = workspace.getBlockById('demo-move').getInputTargetBlock('STEPS');
        return [input.getFieldValue('NUM'), String(vm.editingTarget.blocks.getBlock(input.id).fields.NUM.value)];
    });
    await expect.poll(() => steps(b)).toEqual([String(edits), String(edits)]);
    await b.reload();
    await rejoin(b);
    expect(await steps(b)).toEqual([String(edits), String(edits)]);
    expect(await b.evaluate(() => window.spriteDuet.workspace.getBlockById('demo-flag').getNextBlock()?.id)).toBe('demo-loop');
    await alice.context.close();
    await bob.context.close();
});
