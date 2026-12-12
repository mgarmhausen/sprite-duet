import {test, expect} from '@playwright/test';
import {join, rejoin} from './helpers.js';

// Runs in the page: every original target's blocks and variables, with keys sorted, so two browsers can be compared.
const state = page => page.evaluate(() => {
    const sorted = value => JSON.parse(JSON.stringify(value, (key, item) => item && typeof item === 'object' && !Array.isArray(item) ? Object.fromEntries(Object.entries(item).sort(([x], [y]) => x < y ? -1 : x > y ? 1 : 0)) : item));
    const result = {};
    for (const target of window.spriteDuet.vm.runtime.targets.filter(item => item.isOriginal)) {
        const blocks = Object.fromEntries(Object.entries(target.blocks._blocks).map(([id, block]) => [id, {
            // Fields created live and fields loaded from a project carry different extra keys (`id: null`,
            // `variableType`); value and ID are what the project means.
            opcode: block.opcode, parent: block.parent, next: block.next, mutation: block.mutation,
            fields: Object.fromEntries(Object.entries(block.fields).map(([name, field]) => [name, [field.value, field.id ?? null]])),
            inputs: Object.fromEntries(Object.entries(block.inputs).map(([name, input]) => [name, [input.block, input.shadow]]))
        }]));
        const variables = Object.values(target.variables).map(variable => `${variable.id}:${variable.name}:${variable.type}`).sort();
        result[target.getName()] = sorted({blocks, variables});
    }
    return result;
});
const idle = page => expect.poll(() => page.evaluate(() => window.spriteDuet.client.locks.length)).toBe(0);
const procCode = page => page.evaluate(() => Object.values(window.spriteDuet.vm.editingTarget.blocks._blocks).filter(block => block.opcode === 'procedures_prototype').map(block => block.mutation.proccode).join('|'));
// The parameter names the code area shows in the custom block's definition header.
const shownParameters = page => page.evaluate(() => {
    const prototype = window.spriteDuet.workspace.getAllBlocks(false).find(block => block.type === 'procedures_prototype');
    return prototype.getChildren(false).map(child => child.getFieldValue('VALUE')).sort().join(',');
});

async function editCustomBlock(page, addInput, name) {
    // Right-click the definition's own hat shape, after bringing it into view.
    const point = await page.evaluate(() => {
        const {workspace} = window.spriteDuet;
        const definition = workspace.getAllBlocks(false).find(block => block.type === 'procedures_definition');
        workspace.centerOnBlock(definition.id);
        const rect = definition.pathObject.svgPath.getBoundingClientRect();
        return {x: rect.x + 12, y: rect.y + rect.height / 2};
    });
    await page.mouse.click(point.x, point.y, {button: 'right'});
    await page.getByText('Edit', {exact: true}).click();
    await addInput(page).click();
    await fillDialogField(page, name);
    await page.getByRole('button', {name: 'OK'}).click();
}
/**
 * Fills the text field a dialog has focused. Dialogs focus their field shortly after opening: variable dialogs a plain
 * input, the custom block dialog a code-area text editor outside the dialog. Filling sets the whole text at once, where
 * typing could lose keystrokes on a slow machine while the field is still being set up.
 */
async function fillDialogField(page, text) {
    await page.waitForFunction(() => document.activeElement?.tagName === 'INPUT' && !!document.activeElement.closest('.ReactModalPortal, .blocklyWidgetDiv'));
    await page.locator('input:focus').fill(text);
}
const numberOrText = page => page.getByText('Add an input', {exact: false}).first();
const boolean = page => page.getByText('Add an input', {exact: false}).nth(1);

test('custom blocks can be made, used, edited and run by both, also after a snapshot', async ({browser, request}) => {
    test.setTimeout(120000);
    const response = await request.post('/api/rooms');
    const room = await response.json();
    const alice = await join(browser, room.path, 'PixelPilot');
    const bob = await join(browser, room.path, 'BlockExplorer');
    const a = alice.page;
    const b = bob.page;

    // Alice makes "jump (height)" and a green flag script that calls it with 10. The definition sets "my variable" to height.
    await a.getByRole('treeitem', {name: 'My Blocks'}).click();
    await a.getByText('Make a Block', {exact: true}).click();
    await fillDialogField(a, 'jump');
    await numberOrText(a).click();
    await fillDialogField(a, 'height');
    await a.getByRole('button', {name: 'OK'}).click();
    await expect.poll(() => procCode(b)).toBe('jump %s');
    await idle(a);
    await a.evaluate(() => {
        const {workspace, client} = window.spriteDuet;
        const Blockly = client.Blockly;
        const make = type => {
            const block = workspace.newBlock(type);
            block.initSvg();
            block.render();
            return block;
        };
        const definition = workspace.getAllBlocks(false).find(block => block.type === 'procedures_definition');
        const setVariable = make('data_setvariableto');
        setVariable.setFieldValue(workspace.getVariableMap().getVariablesOfType('')[0].getId(), 'VARIABLE');
        definition.nextConnection.connect(setVariable.previousConnection);
        const height = make('argument_reporter_string_number');
        height.setFieldValue('height', 'VALUE');
        setVariable.getInput('VALUE').connection.connect(height.outputConnection);
        const flyoutCall = workspace.getFlyout().getWorkspace().getAllBlocks(false).find(block => block.type === 'procedures_call');
        const call = Blockly.Xml.domToBlock(Blockly.Xml.blockToDom(flyoutCall), workspace);
        call.getChildren(false)[0].setFieldValue('10', 'TEXT');
        const flag = make('event_whenflagclicked');
        flag.moveBy(450, 350);
        flag.nextConnection.connect(call.previousConnection);
    });
    await idle(a);
    await expect.poll(async () => state(b)).toEqual(await state(a));

    // Alice adds a boolean input, then a number input. Editing twice used to fail in the editor itself.
    await editCustomBlock(a, boolean, 'fast');
    await expect.poll(() => procCode(b)).toBe('jump %s %b');
    await idle(a);
    await editCustomBlock(a, numberOrText, 'size');
    await expect.poll(() => procCode(b)).toBe('jump %s %b %s');
    await idle(a);
    await expect.poll(async () => state(b)).toEqual(await state(a));
    expect(await shownParameters(b)).toBe('fast,height,size');

    // Bob runs the project: the shared definition sets the variable on his side.
    const myVariable = page => page.evaluate(() => String(Object.values(window.spriteDuet.vm.runtime.getTargetForStage().variables).find(variable => variable.name === 'my variable').value));
    await b.evaluate(() => window.spriteDuet.vm.greenFlag());
    await expect.poll(() => myVariable(b)).toBe('10');
    await b.evaluate(() => window.spriteDuet.vm.stopAll());

    // After a project snapshot and reloads, Bob edits the block, and both still match.
    await a.evaluate(async () => {
        const {client} = window.spriteDuet;
        client.scheduleSnapshot();
        await client.queue;
    });
    await b.reload();
    await rejoin(b);
    await editCustomBlock(b, numberOrText, 'speed');
    await expect.poll(() => procCode(a)).toBe('jump %s %b %s %s');
    await idle(b);
    await expect.poll(async () => state(a)).toEqual(await state(b));
    expect(await shownParameters(a)).toBe('fast,height,size,speed');
    await a.reload();
    await rejoin(a);
    expect(await state(a)).toEqual(await state(b));
    expect(await shownParameters(a)).toBe('fast,height,size,speed');
    await alice.context.close();
    await bob.context.close();
});

test('variables and lists keep their scope: for this sprite only or for all sprites', async ({browser, request}) => {
    const response = await request.post('/api/rooms');
    const room = await response.json();
    const alice = await join(browser, room.path, 'PixelPilot');
    const bob = await join(browser, room.path, 'BlockExplorer');
    const a = alice.page;
    const b = bob.page;
    const names = (page, target) => page.evaluate(name => Object.values(window.spriteDuet.vm.runtime.targets.find(item => item.isOriginal && item.getName() === name).variables)
        .map(variable => `${variable.name}:${variable.type || 'variable'}`).sort(), target);

    for (const [button, name, local] of [['Make a Variable', 'lives', true], ['Make a Variable', 'score', false], ['Make a List', 'items', true], ['Make a List', 'highscores', false]]) {
        await a.getByRole('treeitem', {name: 'Variables'}).click();
        await a.getByText(button, {exact: true}).click();
        await fillDialogField(a, name);
        if (local) await a.getByText('For this sprite only').click();
        await a.getByRole('button', {name: 'OK'}).click();
        await idle(a);
    }
    await expect.poll(() => names(b, 'Player')).toEqual(['items:list', 'lives:variable']);
    expect(await names(b, 'Stage')).toEqual(['highscores:list', 'my variable:variable', 'score:variable']);
    expect(await state(b)).toEqual(await state(a));
    await alice.context.close();
    await bob.context.close();
});

test('undo reverts your own edits, and starts over once the other person changes the sprite', async ({browser, request}) => {
    const response = await request.post('/api/rooms');
    const room = await response.json();
    const alice = await join(browser, room.path, 'PixelPilot');
    const bob = await join(browser, room.path, 'BlockExplorer');
    const a = alice.page;
    const b = bob.page;
    // Adding and placing a block is one step, as when it is dragged from the palette.
    const add = (page, type) => page.evaluate(blockType => {
        const {Events} = window.spriteDuet.client.Blockly;
        Events.setGroup(true);
        const block = window.spriteDuet.workspace.newBlock(blockType);
        block.initSvg();
        block.render();
        block.moveBy(400, 100);
        Events.setGroup(false);
    }, type);
    const has = (page, type) => page.evaluate(blockType => Object.values(window.spriteDuet.vm.editingTarget.blocks._blocks).some(block => block.opcode === blockType), type);
    const undo = page => page.evaluate(() => window.spriteDuet.workspace.undo(false));

    // Alice adds a block and undoes it: it disappears for both.
    await add(a, 'looks_show');
    await expect.poll(() => has(b, 'looks_show')).toBe(true);
    await idle(a);
    await undo(a);
    await expect.poll(() => has(b, 'looks_show')).toBe(false);
    await idle(a);

    // Alice adds a block, then Bob edits the same sprite. Alice's undo history starts over, so undo changes nothing.
    await add(a, 'looks_hide');
    await expect.poll(() => has(b, 'looks_hide')).toBe(true);
    await idle(a);
    await add(b, 'looks_nextcostume');
    await expect.poll(() => has(a, 'looks_nextcostume')).toBe(true);
    await idle(b);
    await undo(a);
    await idle(a);
    expect(await has(a, 'looks_hide')).toBe(true);
    expect(await state(a)).toEqual(await state(b));
    await alice.context.close();
    await bob.context.close();
});
