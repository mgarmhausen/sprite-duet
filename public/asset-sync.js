// Shares costumes, sounds and backdrops. The editor changes them in many ways: painting, uploading, recording, the
// libraries, duplicating, renaming, reordering and deleting. Instead of wrapping each, this compares every sprite's
// list of costumes and sounds with the last shared state after a change. When a list differs, it uploads new files to
// the room's asset store and sends the whole list. The other browser loads files it does not have yet from the store.

// Wait for edits to settle: painting changes the costume with every stroke.
const DETECT_DELAY_MS = 400;

const costumeState = costume => ({
    name: costume.name,
    assetId: costume.assetId,
    dataFormat: costume.dataFormat,
    md5ext: `${costume.assetId}.${costume.dataFormat}`,
    rotationCenterX: costume.rotationCenterX || 0,
    rotationCenterY: costume.rotationCenterY || 0,
    bitmapResolution: costume.bitmapResolution || 1
});
const soundState = sound => ({
    name: sound.name,
    assetId: sound.assetId,
    dataFormat: sound.dataFormat,
    md5ext: `${sound.assetId}.${sound.dataFormat}`,
    rate: sound.rate || 0,
    sampleCount: sound.sampleCount || 0,
    format: sound.format || ''
});
const stateOf = target => ({costumes: target.getCostumes().map(costumeState), sounds: target.getSounds().map(soundState)});
const sameCostume = (costume, wanted) => costume.assetId === wanted.assetId && costume.dataFormat === wanted.dataFormat &&
    (costume.rotationCenterX || 0) === wanted.rotationCenterX && (costume.rotationCenterY || 0) === wanted.rotationCenterY &&
    (costume.bitmapResolution || 1) === wanted.bitmapResolution;

export function installAssetSync(client) {
    const {vm} = client;
    const {storage} = vm.runtime;
    // Files already in the room's store, or available to both browsers some other way.
    const uploaded = new Set();
    // The last shared state of each target, by target ID.
    const baseline = new Map();
    let timer = null;

    // Look in the room's store before Scratch's asset service, which only has library files.
    storage.addWebStore([storage.AssetType.ImageVector, storage.AssetType.ImageBitmap, storage.AssetType.Sound],
        asset => `/api/rooms/${client.room}/assets/${asset.assetId}.${asset.dataFormat}`);
    storage.webHelper.stores.unshift(storage.webHelper.stores.pop());

    const originals = () => vm.runtime.targets.filter(target => target.isOriginal);
    const byName = name => originals().find(target => target.getName() === name);
    const signature = target => JSON.stringify(stateOf(target));

    /** The files of a target that the room's store may not have yet, with their data. */
    function pending(target) {
        const files = new Map();
        for (const item of [...target.getCostumes(), ...target.getSounds()]) {
            const name = `${item.assetId}.${item.dataFormat}`;
            if (!uploaded.has(name) && item.asset?.data) files.set(name, item.asset.data);
        }
        return files;
    }

    async function upload(files) {
        for (const [name, data] of files) {
            if (uploaded.has(name)) continue;
            const response = await fetch(`/api/rooms/${client.room}/assets/${name}`, {method: 'PUT', body: data});
            if (!response.ok) {
                const {code} = await response.json().catch(() => ({}));
                throw new Error(client.t(code === 'assetQuota' ? 'assetQuota' : 'assetUploadFailed'));
            }
            uploaded.add(name);
        }
    }

    function rebase(target) {
        baseline.set(target.id, signature(target));
    }

    function rebaseAll() {
        baseline.clear();
        for (const target of originals()) {
            rebase(target);
            for (const name of pending(target).keys()) uploaded.add(name);
        }
    }

    /** Sends the costumes and sounds of every target that changed here since they were last shared. */
    function flush() {
        clearTimeout(timer);
        timer = null;
        if (!client.ready || client.replaying) return;
        for (const target of originals()) {
            // Targets without a baseline were just added here and are shared with their sprite.
            if (!baseline.has(target.id) || baseline.get(target.id) === signature(target)) continue;
            rebase(target);
            const name = target.getName();
            const files = pending(target);
            client.sendOperation({type: 'target-assets', target: name, ...stateOf(target)}, name, () => upload(files));
        }
    }

    const schedule = () => {
        if (!client.ready || client.replaying) return;
        clearTimeout(timer);
        timer = setTimeout(flush, DETECT_DELAY_MS);
    };
    vm.on('targetsUpdate', schedule);
    vm.runtime.on('PROJECT_CHANGED', schedule);

    /** Loads a costume into the target and returns it. The caller puts it in its place in the list. */
    async function loadCostume(target, wanted) {
        const costume = {
            name: wanted.name, assetId: wanted.assetId, dataFormat: wanted.dataFormat, md5: wanted.md5ext,
            rotationCenterX: wanted.rotationCenterX, rotationCenterY: wanted.rotationCenterY, bitmapResolution: wanted.bitmapResolution
        };
        await vm.addCostume(wanted.md5ext, costume, target.id);
        return costume;
    }

    async function loadSound(target, wanted) {
        const sound = {
            name: wanted.name, assetId: wanted.assetId, dataFormat: wanted.dataFormat, md5: wanted.md5ext,
            rate: wanted.rate, sampleCount: wanted.sampleCount, format: wanted.format
        };
        await vm.addSound(sound, target.id);
        return sound;
    }

    /** Applies the other person's costumes and sounds, reusing loaded files where they match. */
    async function apply({target: name, costumes, sounds}) {
        const target = byName(name);
        if (!target) throw new Error(`Missing sprite: ${name}`);
        const shownIndex = target.currentCostume;
        const shown = target.getCostumes()[shownIndex];
        const costumePool = [...target.getCostumes()];
        const nextCostumes = [];
        for (const wanted of costumes) {
            const index = costumePool.findIndex(costume => sameCostume(costume, wanted));
            const costume = index >= 0 ? costumePool.splice(index, 1)[0] : await loadCostume(target, wanted);
            costume.name = wanted.name;
            nextCostumes.push(costume);
            uploaded.add(wanted.md5ext);
        }
        const soundPool = [...target.getSounds()];
        const nextSounds = [];
        for (const wanted of sounds) {
            const index = soundPool.findIndex(sound => sound.assetId === wanted.assetId && sound.dataFormat === wanted.dataFormat);
            const sound = index >= 0 ? soundPool.splice(index, 1)[0] : await loadSound(target, wanted);
            sound.name = wanted.name;
            nextSounds.push(sound);
            uploaded.add(wanted.md5ext);
        }
        target.sprite.costumes = nextCostumes;
        target.sprite.sounds = nextSounds;
        // Keep showing the same costume if it is still there. Which costume is shown is not shared.
        const keep = nextCostumes.indexOf(shown);
        target.setCostume(keep >= 0 ? keep : Math.min(shownIndex, nextCostumes.length - 1));
        vm.emitTargetsUpdate(false);
        rebase(target);
    }

    return {apply, flush, pending, upload, rebase, rebaseAll};
}
