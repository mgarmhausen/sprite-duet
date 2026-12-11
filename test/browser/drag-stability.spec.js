import {test, expect} from '@playwright/test';

async function join(browser, path, name) {
    const context = await browser.newContext({locale: 'de-DE', viewport: {width: 1440, height: 1000}});
    const page = await context.newPage();
    await page.goto(path);
    await page.getByLabel('Dein Spitzname').fill(name);
    await page.getByRole('button', {name: 'Ab ins Projekt'}).click();
    await expect.poll(() => page.evaluate(() => !!window.spriteDuet?.client?.ready), {timeout: 45000}).toBe(true);
    return {context, page};
}

test('drag previews stay stable and move between network updates', async ({browser, request}) => {
    const room = await (await request.post('/api/rooms')).json();
    const source = await join(browser, room.path, 'Sender');
    const observer = await join(browser, room.path, 'Beobachter');
    const a = source.page;
    const b = observer.page;
    const point = await a.evaluate(() => {
        const r = window.spriteDuet.workspace.getBlockById('demo-flag').getSvgRoot().getBoundingClientRect();
        return {x: r.x + 35, y: r.y + 19};
    });
    await a.mouse.move(point.x, point.y);
    await a.mouse.down();
    await a.mouse.move(point.x + 35, point.y + 20, {steps: 8});
    await expect(b.locator('.remote-ghost')).toBeVisible();
    expect(await b.locator('.remote-ghost').getAttribute('width')).not.toBe('1');
    expect(await b.locator('.remote-ghost').getAttribute('height')).not.toBe('1');
    await b.evaluate(() => {
        const remote = [...window.spriteDuet.client.remotes.values()][0];
        const trace = window.dragTrace = {frames: [], replaced: 0, events: [], messages: []};
        const mutation = new MutationObserver(records => {trace.replaced += records.filter(record => record.type === 'childList').length;});
        mutation.observe(remote.ghost, {childList: true, subtree: true});
        const client = window.spriteDuet.client;
        const apply = client.applyEvent.bind(client);
        client.applyEvent = item => {trace.events.push(item.event.type); return apply(item);};
        const receive = client.receivePresence.bind(client);
        client.receivePresence = message => {trace.messages.push({time: performance.now(), drag: !!message.presence?.drag}); return receive(message);};
        let running = true;
        const sample = () => {
            if (!running) return;
            const rect = remote.ghost.getBoundingClientRect();
            trace.frames.push({time: performance.now(), x: rect.x, y: rect.y, display: getComputedStyle(remote.ghost).display});
            requestAnimationFrame(sample);
        };
        requestAnimationFrame(sample);
        window.stopDragTrace = () => {running = false; mutation.disconnect();};
    });
    // Deliberately slower packets make stepped rendering and preview replacement observable.
    for (let i = 1; i <= 25; i++) {
        await a.mouse.move(point.x + 35 + i * 5, point.y + 20 + i * 2);
        await a.waitForTimeout(65);
    }
    const trace = await b.evaluate(() => {window.stopDragTrace(); return window.dragTrace;});
    const movements = trace.frames.slice(1).filter((frame, i) => Math.abs(frame.x - trace.frames[i].x) > .02).length;
    console.log(JSON.stringify({frames: trace.frames.length, movements, messages: trace.messages.length, missing: trace.messages.filter(message => !message.drag).length, replaced: trace.replaced, events: trace.events}));
    expect(trace.replaced).toBe(0);
    expect(trace.frames.every(frame => frame.display !== 'none')).toBe(true);
    expect(movements).toBeGreaterThan(trace.messages.length * 1.5);
    await a.mouse.up();
    await expect(b.locator('.remote-ghost')).toBeHidden();
    await source.context.close();
    await observer.context.close();
});

for (const blockId of ['demo-turn', 'demo-move', 'demo-loop']) test(`extracting ${blockId} preserves nested connections without reset loops`, async ({browser, request}) => {
    const room = await (await request.post('/api/rooms')).json();
    const source = await join(browser, room.path, 'Sender');
    const observer = await join(browser, room.path, 'Beobachter');
    const a = source.page;
    const b = observer.page;
    await b.evaluate(() => {
        const {client} = window.spriteDuet;
        window.observerEffects = {restores: 0, events: [], toasts: [], sends: []};
        const restore = client.restore.bind(client);
        client.restore = state => {window.observerEffects.restores++; return restore(state);};
        const toast = client.toast;
        client.toast = message => {window.observerEffects.toasts.push(message); toast(message);};
        const send = client.send.bind(client);
        client.send = message => {
            if (message.type === 'event') window.observerEffects.sends.push(message.event);
            return send(message);
        };
        window.spriteDuet.workspace.addChangeListener(event => {
            if (event.type === 'move') window.observerEffects.events.push(event.toJson());
        });
    });
    const point = await a.evaluate(id => {
        const root = window.spriteDuet.workspace.getBlockById(id).getSvgRoot();
        const r = root.querySelector('.blocklyPath').getBoundingClientRect();
        return {x: r.x + 12, y: r.y + 14};
    }, blockId);
    await a.mouse.move(point.x, point.y);
    await a.mouse.down();
    await a.mouse.move(point.x + 65, point.y + 40, {steps: 12});
    await expect(b.locator('.remote-ghost')).toBeVisible();
    for (let i = 0; i < 32; i++) {
        await a.mouse.move(point.x + 65 + i * 3, point.y + 40 + Math.sin(i / 3) * 30);
        await a.waitForTimeout(45);
    }
    expect(await b.evaluate(() => window.observerEffects)).toEqual({restores: 0, events: [], toasts: [], sends: []});
    await b.screenshot({path: `test-results/nested-${blockId}.png`});
    await a.mouse.up();
    await expect(b.locator('.remote-ghost')).toBeHidden();
    await expect.poll(() => b.evaluate(id => window.spriteDuet.workspace.getBlockById(id).getParent()?.id || null, blockId)).toBe(null);
    const connections = () => {
        const {workspace, vm} = window.spriteDuet;
        return ['demo-flag', 'demo-loop', 'demo-move', 'demo-turn', 'demo-wait'].map(id => {
            const block = workspace.getBlockById(id);
            const model = vm.editingTarget.blocks.getBlock(id);
            return {id, parent: block.getParent()?.id || null, next: block.getNextBlock()?.id || null, modelParent: model.parent, modelNext: model.next};
        });
    };
    await expect.poll(() => a.evaluate(() => window.spriteDuet.client.locks.length)).toBe(0);
    await expect.poll(() => b.evaluate(connections)).toEqual(await a.evaluate(connections));
    await expect.poll(async () => {
        const position = id => {const p = window.spriteDuet.workspace.getBlockById(id).getRelativeToSurfaceXY(); return {x: p.x, y: p.y};};
        const first = await a.evaluate(position, blockId);
        const second = await b.evaluate(position, blockId);
        return Math.abs(first.x - second.x) + Math.abs(first.y - second.y);
    }).toBeLessThan(1);
    // The observer must still be able to become the author after the lease ends.
    const version = await b.evaluate(() => window.spriteDuet.client.version);
    await b.evaluate(id => window.spriteDuet.workspace.getBlockById(id).moveBy(40, 20, ['drag']), blockId);
    await expect.poll(() => b.evaluate(() => window.spriteDuet.client.version)).toBeGreaterThan(version);
    await expect.poll(() => b.evaluate(() => window.spriteDuet.client.locks.length)).toBe(0);
    await expect.poll(() => a.evaluate(connections)).toEqual(await b.evaluate(connections));
    await b.reload();
    await b.getByRole('button', {name: 'Ab ins Projekt'}).click();
    await expect.poll(() => b.evaluate(() => !!window.spriteDuet?.client?.ready), {timeout: 45000}).toBe(true);
    await expect.poll(() => b.evaluate(connections)).toEqual(await a.evaluate(connections));
    await expect.poll(async () => {
        const x = id => window.spriteDuet.workspace.getBlockById(id).getRelativeToSurfaceXY().x;
        return Math.abs(await a.evaluate(x, blockId) - await b.evaluate(x, blockId));
    }).toBeLessThan(1);
    await source.context.close();
    await observer.context.close();
});
