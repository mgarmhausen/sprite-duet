// Shares sprite-level changes: adding, duplicating, deleting, renaming and reordering sprites, editing their position
// and size, and dropping blocks onto another sprite or the stage. It wraps the Scratch VM methods the editor calls for
// these actions, sends each one as an operation, and replays remote operations with the original methods.
// Targets are identified by name, because Scratch does not save target IDs. Every client applies the operations in the
// same order, so names stay consistent across browsers.

import {SHARED_EXTENSIONS} from './extensions.js';

const INFO_KEYS = ['x', 'y', 'direction', 'size', 'visible', 'draggable', 'rotationStyle'];
// Position changes while dragging a sprite on the stage arrive many times per second; send the final state.
const INFO_DELAY_MS = 250;

const fieldsOf = block => Object.fromEntries(Object.entries(block.fields).map(([name, field]) => [name, field.id ? [field.value, field.id] : [field.value]]));

/**
 * Scratch saves number, text and variable blocks in a compact form without their IDs, and gives them random IDs when
 * loading. Both browsers must use the same IDs for later edits to match, so this restores the full form with the IDs
 * from the sender's VM. `serialized` is one target of `vm.toJSON()`; it is changed in place.
 */
function keepBlockIds(target, serialized) {
    const {blocks} = serialized;
    const expand = (id, parent) => {
        const block = target.blocks.getBlock(id);
        if (!block) return false;
        blocks[id] = {opcode: block.opcode, next: null, parent, inputs: {}, fields: fieldsOf(block), shadow: block.shadow, topLevel: !parent};
        if (!parent) Object.assign(blocks[id], {x: Math.round(block.x || 0), y: Math.round(block.y || 0)});
        return true;
    };
    for (const [id, block] of Object.entries(blocks)) {
        // Variable and list reporters lying loose in the code area.
        if (Array.isArray(block)) {
            expand(id, null);
            continue;
        }
        for (const [name, input] of Object.entries(block.inputs || {})) {
            const live = target.blocks.getBlock(id)?.inputs[name];
            if (!live) continue;
            // An input is [kind, block, shadow]; position 1 is the block in it and position 2 a hidden shadow.
            [live.block, live.shadow].forEach((liveId, index) => {
                if (Array.isArray(input[index + 1]) && liveId && expand(liveId, id)) input[index + 1] = liveId;
            });
        }
    }
    return serialized;
}

/**
 * Loading a project or sprite removes the parameter blocks from each custom block's definition header: the code area
 * creates them again for display, and only if the VM has none of them. Edits put some of them back into the VM, but
 * only the ones the editing browser created, so the VM would then show an incomplete header after a reload and differ
 * between browsers. Every browser therefore removes them after each edit, as loading does. Returns whether any changed.
 */
export function stripLikeLoading(target) {
    const blocks = target.blocks._blocks;
    let changed = false;
    for (const block of Object.values(blocks)) {
        if (block.opcode !== 'procedures_prototype') continue;
        const definition = blocks[block.parent];
        if (!block.shadow && !Object.keys(block.inputs).length && !definition?.inputs.custom_block?.shadow) continue;
        changed = true;
        block.shadow = false;
        if (definition?.inputs.custom_block) definition.inputs.custom_block.shadow = null;
        for (const input of Object.values(block.inputs)) {
            if (input.block) delete blocks[input.block];
            if (input.shadow && input.shadow !== input.block) delete blocks[input.shadow];
        }
        block.inputs = {};
    }
    if (changed) target.blocks.resetCache();
    return changed;
}

/** Serializes one target, or the whole project, so that every browser loading it gets the same block IDs. */
export function serializeStable(vm, targetId) {
    const original = name => vm.runtime.targets.find(target => target.isOriginal && target.getName() === name);
    if (targetId) return keepBlockIds(vm.runtime.getTargetById(targetId), JSON.parse(vm.toJSON(targetId)));
    const project = JSON.parse(vm.toJSON());
    for (const serialized of project.targets) {
        const target = original(serialized.name);
        if (target) keepBlockIds(target, serialized);
    }
    return project;
}

export function installSpriteSync(client) {
    const {vm} = client;
    const original = {};
    for (const name of ['addSprite', 'duplicateSprite', 'deleteSprite', 'renameSprite', 'reorderTarget', 'postSpriteInfo', 'shareBlocksToTarget', 'setEditingTarget']) {
        original[name] = vm[name].bind(vm);
    }
    // While a sprite is being installed, the VM renames it internally to keep names unique. Each entry holds the target
    // IDs that existed before an install started, so renames of the new target are recognized as internal.
    const installs = new Set();
    const infoTimers = new Map();
    let lastSwitch = null;

    const byName = name => vm.runtime.targets.find(target => target.isOriginal && target.getName() === name);
    const lockedByOther = name => client.locks.some(lock => lock.target === name && lock.owner !== client.id);
    const local = () => client.ready && !client.replaying;
    const internal = targetId => [...installs].some(before => !before.has(targetId));
    const targetIds = () => new Set(vm.runtime.targets.map(target => target.id));
    const plain = value => JSON.parse(JSON.stringify(value));
    const refuse = key => {client.toast(client.t(key)); return false;};
    /** Checks that a local sprite action may run now. Shows why not otherwise. */
    const allowed = name => {
        if (!client.ready) return refuse('waitConnection');
        if (name && lockedByOther(name)) return refuse('busy');
        return true;
    };

    /** Runs an install and returns the new original target. */
    async function install(run) {
        const before = targetIds();
        installs.add(before);
        try {
            await run();
        } finally {
            installs.delete(before);
        }
        return vm.runtime.targets.find(target => target.isOriginal && !before.has(target.id));
    }

    async function shareAddedSprite(run) {
        const target = await install(run);
        if (!target) return;
        // A painted or uploaded sprite has files only this browser has; upload them before sharing the sprite.
        const files = client.assets.pending(target);
        client.assets.rebase(target);
        client.sendOperation({type: 'sprite-add', sprite: serializeStable(vm, target.id)}, null, () => client.assets.upload(files));
        stripLikeLoading(target);
    }

    // The editor, sprite loading and block sharing all load extensions through this method.
    const {extensionManager} = vm;
    const loadExtension = extensionManager.loadExtensionURL.bind(extensionManager);
    extensionManager.loadExtensionURL = id => {
        if (!SHARED_EXTENSIONS.has(id)) {
            if (local()) client.toast(client.t('extensionUnavailable'));
            return Promise.reject(new Error(`Extension is not shared: ${id}`));
        }
        if (!local() || extensionManager.isExtensionLoaded(id)) return loadExtension(id);
        return loadExtension(id).then(() => client.sendOperation({type: 'extension-add', id}));
    };

    vm.setEditingTarget = targetId => {
        lastSwitch = targetId;
        return original.setEditingTarget(targetId);
    };

    // Used for the sprite library and "Surprise", and when restoring a deleted sprite.
    vm.addSprite = input => {
        if (!local()) return original.addSprite(input);
        if (!allowed()) return Promise.resolve();
        return shareAddedSprite(() => original.addSprite(input));
    };

    vm.duplicateSprite = targetId => {
        if (!local()) return original.duplicateSprite(targetId);
        if (!allowed()) return Promise.resolve();
        return shareAddedSprite(() => original.duplicateSprite(targetId));
    };

    vm.deleteSprite = targetId => {
        const target = vm.runtime.getTargetById(targetId);
        if (!local() || !target) return original.deleteSprite(targetId);
        const name = target.getName();
        // The editor offers the returned function as "restore sprite".
        if (!allowed(name)) return () => Promise.resolve();
        const restore = original.deleteSprite(targetId);
        client.sendOperation({type: 'sprite-delete', target: name}, name);
        return restore;
    };

    vm.renameSprite = (targetId, newName) => {
        const target = vm.runtime.getTargetById(targetId);
        if (!local() || !target?.sprite || internal(targetId)) return original.renameSprite(targetId, newName);
        const name = target.sprite.name;
        if (!allowed(name)) return;
        original.renameSprite(targetId, newName);
        if (target.sprite.name !== name) client.sendOperation({type: 'sprite-rename', target: name, name: target.sprite.name}, name);
    };

    vm.reorderTarget = (targetIndex, newIndex) => {
        const {targets} = vm.runtime;
        const moved = targets[Math.max(0, Math.min(targets.length - 1, targetIndex))];
        const changed = original.reorderTarget(targetIndex, newIndex);
        if (changed && local() && moved && !moved.isStage) {
            client.sendOperation({type: 'sprite-reorder', target: moved.getName(), index: vm.runtime.targets.indexOf(moved)});
        }
        return changed;
    };

    vm.postSpriteInfo = data => {
        const target = vm._dragTarget || vm.editingTarget;
        original.postSpriteInfo(data);
        if (!local() || !target?.isOriginal || target.isStage) return;
        clearTimeout(infoTimers.get(target));
        infoTimers.set(target, setTimeout(() => {
            infoTimers.delete(target);
            if (!vm.runtime.targets.includes(target)) return;
            const info = Object.fromEntries(INFO_KEYS.map(key => [key, target[key]]));
            client.sendOperation({type: 'sprite-info', target: target.getName(), info});
        }, INFO_DELAY_MS));
    };

    // Called when blocks are dropped on another sprite or the stage in the sprite list.
    vm.shareBlocksToTarget = async (blocks, targetId, fromTargetId) => {
        const target = vm.runtime.getTargetById(targetId);
        if (!local() || !target) return original.shareBlocksToTarget(blocks, targetId, fromTargetId);
        const name = target.getName();
        if (!allowed(name)) return;
        try {
            await client.acquire(name);
        } catch (error) {
            client.toast(error.message);
            return;
        }
        // The VM gives copied blocks random IDs, so send the blocks and variables it actually created.
        const stage = vm.runtime.getTargetForStage();
        const blocksBefore = new Set(Object.keys(target.blocks._blocks));
        const variablesBefore = owner => new Set(Object.keys(owner.variables));
        const before = {target: variablesBefore(target), stage: variablesBefore(stage)};
        await original.shareBlocksToTarget(blocks, targetId, fromTargetId);
        const added = Object.values(target.blocks._blocks).filter(block => !blocksBefore.has(block.id)).map(plain);
        const newVariables = (owner, key) => Object.values(owner.variables).filter(variable => !before[key].has(variable.id))
            .map(({id, name: variableName, type, value, isCloud}) => ({id, name: variableName, type, value: plain(value), isCloud: !!isCloud}));
        if (!added.length) return;
        const variables = {target: target.isStage ? [] : newVariables(target, 'target'), stage: newVariables(stage, 'stage')};
        client.sendOperation({type: 'blocks-share', target: name, blocks: added, variables}, name);
    };

    /** Adds a remote sprite without switching away from the sprite this browser is showing. */
    async function applyAdd(sprite) {
        const before = targetIds();
        const showing = vm.editingTarget?.id;
        lastSwitch = null;
        // Installing selects the new sprite and updates the editor. Hold those updates back, then send one at the end
        // for the sprite this browser should show: a quick switch there and back would leave the editor out of step.
        const prototype = Object.getPrototypeOf(vm);
        vm.emitWorkspaceUpdate = () => {};
        vm.emitTargetsUpdate = () => {};
        try {
            await install(() => original.addSprite(JSON.stringify(sprite)));
        } finally {
            delete vm.emitWorkspaceUpdate;
            delete vm.emitTargetsUpdate;
        }
        // A local switch during the install wins; otherwise stay on the sprite shown before.
        const back = vm.runtime.getTargetById(lastSwitch) || vm.runtime.getTargetById(showing);
        if (back && vm.editingTarget !== back) {
            vm.editingTarget = back;
            vm.runtime.setEditingTarget(back);
            prototype.emitTargetsUpdate.call(vm, false);
        } else {
            prototype.emitTargetsUpdate.call(vm, false);
            if (vm.editingTarget && !before.has(vm.editingTarget.id)) prototype.emitWorkspaceUpdate.call(vm);
        }
    }

    function addVariables(owner, variables) {
        for (const {id, name, type, value, isCloud} of variables) {
            if (owner.variables[id]) continue;
            owner.createVariable(id, name, type, isCloud);
            owner.variables[id].value = plain(value);
        }
    }

    /** Applies a remote operation using the VM's original methods, so it is not sent again. */
    return async function applyOperation(operation) {
        if (operation.type === 'sprite-add') return applyAdd(operation.sprite);
        if (operation.type === 'extension-add') return loadExtension(operation.id);
        const target = byName(operation.target);
        if (!target) throw new Error(`Missing sprite: ${operation.target}`);
        if (operation.type === 'sprite-delete') original.deleteSprite(target.id);
        else if (operation.type === 'sprite-rename') original.renameSprite(target.id, operation.name);
        else if (operation.type === 'sprite-reorder') original.reorderTarget(vm.runtime.targets.indexOf(target), operation.index);
        else if (operation.type === 'sprite-info') {
            const {x = target.x, y = target.y, direction, size, visible, draggable, rotationStyle} = operation.info;
            target.setXY(x, y, true);
            if (direction !== undefined) target.setDirection(direction);
            if (size !== undefined) target.setSize(size);
            if (visible !== undefined) target.setVisible(visible);
            if (draggable !== undefined) target.setDraggable(draggable);
            if (rotationStyle !== undefined) target.setRotationStyle(rotationStyle);
            vm.emitTargetsUpdate(false);
        } else if (operation.type === 'blocks-share') {
            addVariables(vm.runtime.getTargetForStage(), operation.variables.stage);
            addVariables(target, operation.variables.target);
            for (const block of operation.blocks) if (!target.blocks.getBlock(block.id)) target.blocks.createBlock(plain(block));
            target.blocks.updateTargetSpecificBlocks(target.isStage);
            // The sender holds this target's reservation, so this browser is at most watching it.
            if (target === vm.editingTarget) vm.emitWorkspaceUpdate();
        } else throw new Error(`Unknown operation: ${operation.type}`);
    };
}
