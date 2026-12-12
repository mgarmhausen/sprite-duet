import {installSpriteSync, serializeStable, stripLikeLoading} from './sprite-sync.js';
import {installAssetSync} from './asset-sync.js';

const SHARED_EVENTS = new Set(['create', 'delete', 'move', 'change', 'var_create', 'var_delete', 'var_rename', 'comment_create', 'comment_delete', 'comment_change', 'comment_move', 'comment_resize']);
const SVG_NS = 'http://www.w3.org/2000/svg';
const ALLOWED_TAGS = new Set(['g', 'path', 'rect', 'text', 'tspan', 'circle', 'ellipse', 'polygon', 'polyline', 'line']);
const ALLOWED_ATTRS = new Set(['d', 'x', 'y', 'x1', 'x2', 'y1', 'y2', 'width', 'height', 'rx', 'ry', 'r', 'cx', 'cy', 'points', 'transform', 'fill', 'stroke', 'stroke-width', 'opacity', 'class', 'font-size', 'font-family', 'font-weight', 'text-anchor', 'dominant-baseline']);

// Rebuild a restricted SVG tree; received SVG never becomes arbitrary HTML.
export function safeSvg(source) {
    const parsed = new DOMParser().parseFromString(`<svg xmlns="${SVG_NS}">${source}</svg>`, 'image/svg+xml');
    const copy = node => {
        if (node.nodeType === Node.TEXT_NODE) return document.createTextNode(node.textContent);
        if (node.nodeType !== Node.ELEMENT_NODE || !ALLOWED_TAGS.has(node.localName)) return null;
        const result = document.createElementNS(SVG_NS, node.localName);
        for (const {name, value} of node.attributes) if (ALLOWED_ATTRS.has(name) && !/url\s*\(|javascript:|data:|https?:/i.test(value)) result.setAttribute(name, value);
        for (const child of node.childNodes) { const clean = copy(child); if (clean) result.appendChild(clean); }
        return result;
    };
    const group = document.createElementNS(SVG_NS, 'g');
    for (const child of parsed.documentElement.childNodes) { const clean = copy(child); if (clean) group.appendChild(clean); }
    return group;
}

const TABS = ['code', 'costumes', 'sounds'];
/**
 * Places outside the code area where the other person's pointer is shown, most specific first. A pointer position is
 * sent as a fraction of the place's size, so it lands on the same spot when the two windows differ in size.
 * The paint canvas, the waveform and the stage keep their proportions; the others are approximate.
 */
const AREAS = [
    ['paint', '[class*="paint-editor_canvas-container"]'],
    ['waveform', '[class*="sound-editor_waveform-container"]'],
    ['assets', '[class*="asset-panel_wrapper"]'],
    ['stage', '[class*="stage_stage-wrapper"]'],
    ['targets', '[class*="target-pane_target-pane"]']
];
// Places that show the same thing to both people whichever sprite and tab they have open.
const SHARED_AREAS = new Set(['stage', 'targets']);

export class LiveClient {
    constructor({room, name, vm, workspace, Blockly, onStatus, onParticipants, onActivity, onFollowChange, onTitle, toast, t}) {
        Object.assign(this, {room, name, vm, workspace, Blockly, onStatus, onParticipants, onActivity, onFollowChange, onTitle, toast, t});
        this.pending = new Map();
        this.lockRequests = new Map();
        this.participants = [];
        this.locks = [];
        this.remotes = new Map();
        // Marks showing which sprite and tab the other person has open, by participant ID.
        this.views = new Map();
        this.requests = 0;
        this.version = 0;
        // Counts project imports. Edits made before the project was replaced are refused by the server.
        this.epoch = 0;
        this.title = null;
        this.ready = false;
        this.replaying = false;
        this.pointer = null;
        this.down = false;
        this.drag = null;
        this.queue = Promise.resolve();
        this.incoming = Promise.resolve();
        this.layer = document.querySelector('#presence-layer');
        this.shell = document.querySelector('#editor-shell');
        this.onLocalEvent = this.onLocalEvent.bind(this);
        workspace.addChangeListener(this.onLocalEvent);
        this.assets = installAssetSync(this);
        this.applyOperation = installSpriteSync(this);
        this.installPointers();
        this.frame = requestAnimationFrame(() => this.animate());
        this.pulse = setInterval(() => {
            if (this.ready && this.pointer) this.sendPresence(true);
            if (this.ready && (this.down || this.editingField())) this.acquire().catch(error => this.fail(error));
            else if (this.ready && this.ownedLock()) this.scheduleRelease();
        }, 1500);
        document.addEventListener('visibilitychange', () => {if (document.hidden) this.clearLocalPresence();});
        window.addEventListener('blur', () => this.clearLocalPresence());
    }

    target() { return this.vm.editingTarget?.getName() || ''; }
    /** The editor tab this browser shows: code, costumes or sounds. */
    tab() {
        const tabs = [...document.querySelectorAll('[class*="gui_tab-list"] [role="tab"]')];
        return TABS[tabs.findIndex(tab => tab.getAttribute('aria-selected') === 'true')] || 'code';
    }
    setFollowing(value) {this.following = value; this.onFollowChange(value);}
    editingField() { return !!document.querySelector('.blocklyWidgetDiv input:focus, .blocklyDropDownDiv input:focus, [class*="gui_editor-wrapper"] input:focus'); }
    ownedLock() { return this.locks.some(lock => lock.owner === this.id); }
    blocked() { return this.locks.find(lock => lock.target === this.target() && lock.owner !== this.id); }

    connect() {
        this.onStatus(this.t('connecting'));
        this.ready = false;
        this.socket = new WebSocket(`${location.protocol === 'https:' ? 'wss:' : 'ws:'}//${location.host}/live?room=${this.room}&name=${encodeURIComponent(this.name)}`);
        this.socket.addEventListener('message', event => {
            const message = JSON.parse(event.data);
            if (message.type === 'presence') {this.receivePresence(message); return;}
            this.incoming = this.incoming.then(() => this.receive(message)).catch(error => this.fail(error));
        });
        this.socket.addEventListener('close', event => {
            this.ready = false;
            this.down = false;
            this.drag = null;
            this.workspace.cancelCurrentGesture();
            this.locks = [];
            for (const remote of this.remotes.values()) remote.pointer.remove();
            for (const remote of this.remotes.values()) remote.ghost.remove();
            this.remotes.clear();
            for (const {reject, timer} of this.pending.values()) {clearTimeout(timer); reject(new Error(this.t('disconnected')));}
            this.pending.clear();
            if (event.code === 4003) return;
            this.onStatus(this.t('reconnecting'), false);
            this.onActivity(this.t('editingPaused'));
            setTimeout(() => this.connect(), 1800);
        });
    }

    send(message) {
        if (this.socket.readyState !== WebSocket.OPEN) return false;
        this.socket.send(JSON.stringify(message));
        return true;
    }

    request(message) {
        const requestId = `${++this.requests}`;
        return new Promise((resolve, reject) => {
            const timer = setTimeout(() => {this.pending.delete(requestId); reject(new Error(this.t('serverTimeout')));}, 10000);
            this.pending.set(requestId, {resolve, reject, timer});
            if (!this.send({...message, requestId})) {clearTimeout(timer); this.pending.delete(requestId); reject(new Error(this.t('noConnection')));}
        });
    }

    async receive(message) {
        if (message.requestId && this.pending.has(message.requestId)) {
            const {resolve, reject, timer} = this.pending.get(message.requestId);
            clearTimeout(timer);
            this.pending.delete(message.requestId);
            if (['error', 'rejected'].includes(message.type)) reject(new Error(message.code ? this.t(message.code) : message.error));
            else resolve(message);
            return;
        }
        if (message.type === 'welcome') {
            this.id = message.id;
            this.sentView = null;
            this.setParticipants(message.participants);
            this.locks = message.locks;
            // Requests resolve outside this receive chain to avoid blocking their replies.
            this.initialize().catch(error => this.fail(error));
        } else if (message.type === 'participants' || message.type === 'left') {
            this.setParticipants(message.participants);
            if (message.id) this.removeRemote(message.id);
        } else if (message.type === 'locks') {
            this.locks = message.locks;
            const lock = this.blocked();
            if (lock) {
                const person = this.participants.find(person => person.id === lock.owner);
                this.onActivity(this.t('watching', {name: person?.name || this.t('friend')}));
            } else this.onActivity(this.participants.length === 2 ? this.t('bothHere') : this.t('autosaveHint'));
        } else if (message.type === 'event') {
            if (!this.ready) {this.buffered ||= []; this.buffered.push(message); return;}
            await this.applyItem(message);
            this.version = Math.max(this.version, message.version);
        } else if (message.type === 'replaced') {
            // The other person loaded a project file. Everything here refers to the old project.
            const person = this.participants.find(item => item.id === message.by);
            this.toast(this.t('projectReplacedBy', {name: person?.name || this.t('friend')}));
            this.ready = false;
            // Not awaited: the reload's requests are answered through this receive chain.
            this.queue = this.queue.catch(() => {}).then(() => this.resync());
        } else if (message.type === 'full') {
            this.onStatus(this.t('full'), false);
            const detail = this.t('roomFull');
            this.onActivity(detail);
            this.toast(detail);
            document.querySelector('#loading').hidden = true;
        } else if (message.type === 'error') this.fail(new Error(message.code ? this.t(message.code) : message.error));
    }

    async initialize() {
        const initial = serializeStable(this.vm);
        const sprite = initial.targets.find(target => !target.isStage);
        // Only the first visitor's seed is accepted by the server.
        if (!Object.keys(sprite.blocks).length) {
            sprite.name = 'Player';
            sprite.blocks = {
                'demo-flag': {opcode: 'event_whenflagclicked', next: 'demo-loop', parent: null, inputs: {}, fields: {}, shadow: false, topLevel: true, x: 100, y: 90},
                'demo-loop': {opcode: 'control_forever', next: null, parent: 'demo-flag', inputs: {SUBSTACK: [2, 'demo-move']}, fields: {}, shadow: false, topLevel: false},
                'demo-move': {opcode: 'motion_movesteps', next: 'demo-turn', parent: 'demo-loop', inputs: {STEPS: [1, 'demo-steps']}, fields: {}, shadow: false, topLevel: false},
                'demo-turn': {opcode: 'motion_turnright', next: 'demo-wait', parent: 'demo-move', inputs: {DEGREES: [1, 'demo-degrees']}, fields: {}, shadow: false, topLevel: false},
                'demo-wait': {opcode: 'control_wait', next: null, parent: 'demo-turn', inputs: {DURATION: [1, 'demo-duration']}, fields: {}, shadow: false, topLevel: false},
                'demo-steps': {opcode: 'math_number', next: null, parent: 'demo-move', inputs: {}, fields: {NUM: ['10']}, shadow: true, topLevel: false},
                'demo-degrees': {opcode: 'math_number', next: null, parent: 'demo-turn', inputs: {}, fields: {NUM: ['15']}, shadow: true, topLevel: false},
                'demo-duration': {opcode: 'math_positive_number', next: null, parent: 'demo-wait', inputs: {}, fields: {NUM: ['0.1']}, shadow: true, topLevel: false}
            };
        }
        const state = await this.request({type: 'init', project: initial});
        await this.restore(state);
        this.onActivity(this.participants.length === 2 ? this.t('bothHere') : this.t('inviteHint'));
    }

    async restore(state) {
        this.ready = false;
        this.replaying = true;
        try {
            this.workspace.cancelCurrentGesture();
            this.vm.stopAll();
            await this.vm.loadProject(JSON.stringify(state.project));
            // Workspace updates load XML and flush asynchronously.
            await new Promise(resolve => requestAnimationFrame(() => setTimeout(resolve, 60)));
            this.epoch = state.epoch;
            this.setTitle(state.title);
            for (const event of state.events) await this.applyItem(event);
            this.version = state.version;
            for (const event of this.buffered || []) if (event.version > state.version) {await this.applyItem(event); this.version = event.version;}
            this.buffered = [];
            this.assets.rebaseAll();
            this.workspace.clearUndo();
            this.ready = true;
            this.onStatus(this.t('saved'));
            document.querySelector('#loading').hidden = true;
        } finally {this.replaying = false;}
    }

    async resync() {
        try {await this.restore(await this.request({type: 'sync'}));} catch (error) {this.fail(error);}
    }

    setTitle(title) {
        this.title = title;
        this.onTitle?.(title);
    }

    /** Renames the project for both. */
    renameProject(title) {
        this.setTitle(title);
        this.sendOperation({type: 'project-title', title});
    }

    /**
     * Replaces the project for both with a Scratch file. The file is loaded here first, its costumes and sounds are
     * uploaded, and the server stores the result only if the other person is not editing. Either way this browser then
     * loads the room's project again, as joining does, so the shown project is the stored one.
     */
    async importProject(file) {
        const title = file.name.replace(/\.sb3$/i, '').replace(/[\r\n]+/g, ' ').trim().slice(0, 100) || this.t('projectTitle');
        const data = await file.arrayBuffer();
        const run = this.queue.catch(() => {}).then(async () => {
            if (!this.ready) throw new Error(this.t('waitConnection'));
            if (this.locks.some(lock => lock.owner !== this.id)) throw new Error(this.t('importBusy'));
            this.ready = false;
            this.replaying = true;
            try {
                this.workspace.cancelCurrentGesture();
                this.vm.stopAll();
                try {
                    await this.vm.loadProject(data);
                } catch (error) {
                    // Loading fails before replacing anything when the file needs an extension that is not shared.
                    throw new Error(this.t(String(error?.message ?? error).startsWith('Extension is not shared') ? 'importExtensions' : 'importInvalid'));
                }
                await new Promise(resolve => requestAnimationFrame(() => setTimeout(resolve, 60)));
                const project = serializeStable(this.vm);
                for (const target of this.vm.runtime.targets) if (target.isOriginal) await this.assets.upload(this.assets.pending(target));
                await this.request({type: 'import', project, title});
            } finally {this.replaying = false;}
        });
        this.queue = run.catch(() => {}).then(() => this.resync());
        try {
            await run;
            this.toast(this.t('imported', {name: title}));
        } catch (error) {
            this.toast(error.message);
        }
        await this.queue;
    }

    setParticipants(participants) {
        this.participants = participants;
        this.onParticipants(participants, this.id);
        for (const id of this.remotes.keys()) if (!participants.some(person => person.id === id)) this.removeRemote(id);
    }

    /** Reserves a sprite (or the stage) for editing. Defaults to the one shown in the editor. */
    async acquire(target = this.target()) {
        if (this.lockRequests.has(target)) return this.lockRequests.get(target);
        const request = this.request({type: 'lock', target}).then(result => {
            if (!result.granted) throw new Error(this.t('busy'));
            return result;
        }).finally(() => this.lockRequests.delete(target));
        this.lockRequests.set(target, request);
        return request;
    }

    scheduleRelease() {
        clearTimeout(this.releaseTimer);
        this.releaseTimer = setTimeout(() => {
            if (!this.down && !this.editingField()) this.queue.then(() => {if (!this.down) this.send({type: 'unlock'});});
        }, 550);
    }

    onLocalEvent(event) {
        if (event.type === this.Blockly.Events.BLOCK_DRAG || event.type === 'drag') {
            if (event.isStart) {
                const block = this.workspace.getBlockById(event.blockId);
                if (block) this.drag = {block, svg: this.serializeBlock(block)};
            } else {this.drag = null; this.sendPresence(true);}
            return;
        }
        if (!this.ready || this.replaying || event.isUiEvent || !SHARED_EVENTS.has(event.type)) return;
        if (event.type === 'change' && event.element === 'mutation' && !event.blockId) return;
        // The VM has already applied this event; this listener is added after the VM's.
        if (this.vm.editingTarget) stripLikeLoading(this.vm.editingTarget);
        const target = this.target();
        this.save({type: 'event', target, operationId: crypto.randomUUID(), event: event.toJson()}, target);
    }

    /**
     * Sends a sprite operation. `lockTarget` names the sprite it needs reserved, if any.
     * `prepare` runs first in the save queue, for example to upload the files the operation refers to.
     */
    sendOperation(operation, lockTarget, prepare) {
        this.save({type: 'operation', operationId: crypto.randomUUID(), operation}, lockTarget, prepare);
    }

    /** Saves edits in order. A refused edit means this browser is out of step, so it reloads the room's state. */
    save(payload, lockTarget, prepare) {
        // The project the edit was made in, so the server can refuse it once that project was replaced.
        payload = {...payload, epoch: this.epoch};
        this.onStatus(this.t('saving'));
        this.queue = this.queue.then(async () => {
            if (!this.ready) throw new Error(this.t('waitConnection'));
            if (lockTarget) await this.acquire(lockTarget);
            if (prepare) await prepare();
            const ack = await this.request(payload);
            this.version = Math.max(this.version, ack.version);
            this.onStatus(this.t('saved'));
            if (ack.snapshot) this.scheduleSnapshot();
        }).catch(async error => {
            this.toast(error.message);
            this.ready = false;
            this.down = false;
            this.drag = null;
            await this.resync();
        });
        this.scheduleRelease();
    }

    /**
     * Sends the project once queued edits are saved, so the server can drop the events it replaces.
     * The server only accepts it if no newer edit exists, so a stale snapshot is simply ignored.
     */
    scheduleSnapshot() {
        if (this.snapshotPending) return;
        this.snapshotPending = true;
        this.queue = this.queue.then(async () => {
            if (!this.ready) return;
            const project = serializeStable(this.vm);
            const result = await this.request({type: 'snapshot', version: this.version, epoch: this.epoch, project});
            // Everyone who joins now loads this snapshot; match what loading it does.
            if (result.accepted) for (const target of this.vm.runtime.targets) if (target.isOriginal) stripLikeLoading(target);
        }).catch(error => console.warn('Project snapshot was not saved', error)).finally(() => {this.snapshotPending = false;});
    }

    /** Applies a stored block event or sprite operation from the other participant or the room's history. */
    async applyItem(item) {
        if (!item.operation) return this.applyEvent(item);
        // Send costume changes made here before the other person's change arrives, so neither is lost.
        this.assets.flush();
        const replaying = this.replaying;
        this.replaying = true;
        try {
            if (item.operation.type === 'project-title') this.setTitle(item.operation.title);
            else if (item.operation.type === 'target-assets') await this.assets.apply(item.operation);
            else {
                await this.applyOperation(item.operation);
                this.assets.rebaseAll();
            }
        } finally {this.replaying = replaying;}
    }

    applyEvent(item) {
        const {workspace, Blockly, vm} = this;
        const event = Blockly.Events.fromJson({...item.event, recordUndo: false}, workspace);
        const target = vm.runtime.targets.find(target => target.isOriginal && target.getName() === item.target);
        if (!target) throw new Error(`Missing sprite: ${item.target}`);
        // The VM is the shared state: it receives exactly the events the author's VM received, in the same order.
        // The code area only shows it. Some edits cannot be replayed there step by step: when a custom block's
        // definition changes, Scratch Blocks rebuilds the affected blocks itself after already reporting each step.
        // Those edits, and any edit that fails in the code area, update only the VM, and the code area reloads from it.
        if (target === vm.editingTarget) {
            // Undo works on this browser's own history. Once the other person has changed this sprite, undoing an
            // older step could target blocks that changed since, so the history starts over.
            if (!this.replaying) workspace.clearUndo();
            if (this.reloadPending || this.rebuildsBlocks(event)) this.scheduleReload();
            else {
                try {
                    this.runInWorkspace(event);
                } catch (error) {
                    console.warn('Reloading the code area after an edit it could not apply', error);
                    this.scheduleReload();
                }
            }
        }
        Blockly.Events.disable();
        try {
            target.blocks.blocklyListen(event);
        } finally {
            Blockly.Events.enable();
        }
        stripLikeLoading(target);
    }

    /** Whether Scratch Blocks rebuilds blocks itself for this event: a changed custom block definition. */
    rebuildsBlocks(event) {
        if (event.type !== 'change' || event.element !== 'mutation') return false;
        return /^procedures_/.test(this.workspace.getBlockById(event.blockId)?.type || '');
    }

    /** Reloads the code area from the VM once the current incoming edits are applied. */
    scheduleReload() {
        this.reloadPending = true;
        if (this.reloadTimer) return;
        this.reloadTimer = setTimeout(() => {
            this.reloadTimer = null;
            this.incoming = this.incoming.then(() => {
                this.reloadPending = false;
                this.workspace.cancelCurrentGesture();
                this.vm.emitWorkspaceUpdate();
            }).catch(error => this.fail(error));
        });
    }

    runInWorkspace(event) {
        const {workspace, Blockly} = this;
        const bumpMethods = new Map();
        const suppressCollisionLayout = () => {
            for (const block of workspace.getAllBlocks(false)) {
                if (bumpMethods.has(block)) continue;
                bumpMethods.set(block, Object.getOwnPropertyDescriptor(block, 'bumpNeighbours'));
                block.bumpNeighbours = () => {};
            }
        };
        Blockly.Events.disable();
        try {
            if (event.type === 'create' && workspace.getBlockById(event.blockId)) return;
            // The authoring browser owns collision layout. A spectator must
            // not bump an unplugged block away and send that as a new edit.
            suppressCollisionLayout();
            event.run(true);
            // Creates can add blocks; include them before flushing renders.
            suppressCollisionLayout();
            // Rendering otherwise runs later, after Events.enable(), and
            // emits asynchronous bump events from the remote operation.
            Blockly.renderManagement.triggerQueuedRenders(workspace);
        } finally {
            for (const [block, descriptor] of bumpMethods) {
                if (descriptor) Object.defineProperty(block, 'bumpNeighbours', descriptor);
                else delete block.bumpNeighbours;
            }
            Blockly.Events.enable();
        }
    }

    installPointers() {
        document.addEventListener('pointerdown', event => {
            if (!this.shell.contains(event.target)) return;
            this.setFollowing(false);
            // Only the editor panel (code, costumes, sounds) belongs to the shown sprite; the stage and sprite list stay usable.
            if (!event.target.closest('.injectionDiv, [class*="gui_editor-wrapper"]')) {
                if (!this.ready) {event.preventDefault(); event.stopImmediatePropagation(); this.toast(this.t('connecting'));}
                return;
            }
            if (!this.ready || this.blocked()) {
                event.preventDefault();
                event.stopImmediatePropagation();
                this.toast(this.ready ? this.t('busy') : this.t('connecting'));
                return;
            }
            this.down = true;
            clearTimeout(this.releaseTimer);
            this.pointer = {x: event.clientX, y: event.clientY, element: event.target};
            this.downInCode = !!event.target.closest('.injectionDiv');
            this.acquire().catch(error => {
                this.workspace.cancelCurrentGesture();
                this.down = false;
                this.drag = null;
                this.toast(error.message);
            });
            this.sendPresence(true);
        }, true);
        document.addEventListener('pointermove', event => {
            if (this.shell.contains(event.target) || this.down) {
                this.pointer = {x: event.clientX, y: event.clientY, element: event.target};
                // Blockly updates the dragged block later in this pointer event.
                // Sample after its handlers so cursor and block describe the same frame.
                if (!this.presenceFrame) this.presenceFrame = requestAnimationFrame(() => {
                    this.presenceFrame = null;
                    this.sendPresence();
                });
            } else if (this.pointer) {this.pointer = null; this.hidePresence();}
        }, true);
        document.addEventListener('pointerup', () => {
            this.down = false;
            this.drag = null;
            this.sendPresence(true);
            this.scheduleRelease();
        }, true);
        document.addEventListener('pointercancel', () => this.clearLocalPresence(), true);
        document.addEventListener('keydown', event => {
            if (event.target instanceof HTMLInputElement || event.target instanceof HTMLTextAreaElement) return;
            if (['z', 'y', 'Delete', 'Backspace'].includes(event.key) && (!this.ready || this.blocked())) {event.preventDefault(); event.stopImmediatePropagation();}
        }, true);
    }

    clearLocalPresence() {
        this.workspace.cancelCurrentGesture();
        this.down = false;
        this.pointer = null;
        this.drag = null;
        this.hidePresence();
        this.scheduleRelease();
    }

    hidePresence() {
        this.presenceShown = false;
        this.send({type: 'presence', presence: null});
    }

    /** The place under the pointer, or null outside them. A drag that started in the code area stays there. */
    areaAt(pointer) {
        const element = pointer.element;
        if ((this.down && this.downInCode) || element?.closest?.('.injectionDiv')) return {name: 'code'};
        for (const [name, selector] of AREAS) {
            const found = element?.closest?.(selector);
            if (found) return {name, element: found};
        }
        return null;
    }

    serializeBlock(block) {
        // Scratch Blocks 2 nests connected blocks under the top block's SVG.
        const clone = block.getSvgRoot().cloneNode(true);
        clone.setAttribute('transform', 'translate(0,0)');
        clone.classList.remove('blocklyDragging', 'blocklySelected');
        return new XMLSerializer().serializeToString(clone);
    }

    workspacePoint(x, y) {
        const point = new DOMPoint(x, y);
        return point.matrixTransform(this.workspace.getCanvas().getScreenCTM().inverse());
    }

    sendPresence(force = false) {
        if (!this.ready || !this.pointer) return;
        const now = performance.now();
        if (!force && now - (this.lastSent || 0) < 40) return;
        this.lastSent = now;
        const area = this.areaAt(this.pointer);
        if (!area) {
            if (this.presenceShown) this.hidePresence();
            return;
        }
        this.presenceShown = true;
        const place = {target: this.target(), tab: this.tab(), area: area.name, down: this.down};
        if (area.name !== 'code') {
            const rect = area.element.getBoundingClientRect();
            this.send({type: 'presence', presence: {...place, x: (this.pointer.x - rect.left) / rect.width, y: (this.pointer.y - rect.top) / rect.height}});
            return;
        }
        const {workspace} = this;
        const xy = this.workspacePoint(this.pointer.x, this.pointer.y);
        // Drag-start UI events may be delayed until the next event flush.
        if (this.down && !this.drag && workspace.isDragging()) {
            const block = workspace.getAllBlocks(false).find(block => block.getSvgRoot()?.classList.contains('blocklyDragging') && !block.getParent());
            if (block) this.drag = {block, svg: this.serializeBlock(block)};
        }
        let drag = null;
        if (this.drag && this.down) {
            const position = this.drag.block.getRelativeToSurfaceXY();
            drag = {id: this.drag.block.id, svg: this.drag.svg, x: position.x, y: position.y};
        }
        this.send({type: 'presence', presence: {...place, x: xy.x, y: xy.y, drag, scale: workspace.scale, scrollX: workspace.scrollX, scrollY: workspace.scrollY}});
    }

    receivePresence({id, presence}) {
        if (id === this.id) return;
        if (!presence) {this.removeRemote(id); return;}
        let remote = this.remotes.get(id);
        if (!remote) {
            const person = this.participants.find(person => person.id === id);
            if (!person) return;
            const pointer = document.createElement('div');
            pointer.className = 'remote-pointer';
            pointer.dataset.person = person.name;
            pointer.style.color = person.color;
            pointer.innerHTML = `<svg viewBox="0 0 24 30"><path d="M2 2 L3 24 L9 18 L14 28 L19 25 L14 16 L23 15 Z" fill="currentColor" stroke="white" stroke-width="2" stroke-linejoin="round"/></svg>`;
            const label = document.createElement('span');
            label.className = 'pointer-name';
            label.textContent = person.name;
            label.style.background = person.color;
            pointer.appendChild(label);
            const ghost = document.createElementNS(SVG_NS, 'svg');
            ghost.classList.add('remote-ghost');
            ghost.setAttribute('width', '1');
            ghost.setAttribute('height', '1');
            this.layer.append(ghost, pointer);
            remote = {pointer, ghost, person};
            this.remotes.set(id, remote);
        }
        remote.presence = presence;
        remote.updated = performance.now();
        if (presence.drag && remote.lastSvg !== presence.drag.svg) {
            remote.lastSvg = presence.drag.svg;
            remote.ghost.replaceChildren(safeSvg(presence.drag.svg));
            remote.ghost.style.display = '';
            const bounds = remote.ghost.getBBox();
            // Give the browser an actual drawing surface instead of compositing
            // a large overflowing block through a one-pixel SVG viewport.
            remote.ghost.setAttribute('width', Math.ceil(Math.max(1, bounds.x + bounds.width)));
            remote.ghost.setAttribute('height', Math.ceil(Math.max(1, bounds.y + bounds.height)));
        }
        if (this.following && this.ready && presence.area === 'code') {
            this.workspace.setScale(presence.scale);
            this.workspace.scroll(presence.scrollX, presence.scrollY);
        }
    }

    removeRemote(id) {
        const remote = this.remotes.get(id);
        remote?.pointer.remove();
        remote?.ghost.remove();
        this.remotes.delete(id);
    }

    animate() {
        const now = performance.now();
        const elapsed = Math.min(64, now - (this.lastRenderTime ?? now - 16.67));
        const blend = 1 - Math.exp(-elapsed / 40);
        this.lastRenderTime = now;
        const rect = this.shell.getBoundingClientRect();
        const target = this.target();
        const tab = this.tab();
        const matrix = tab === 'code' ? this.workspace.getCanvas()?.getScreenCTM() : null;
        for (const remote of this.remotes.values()) {
            const p = remote.presence;
            const point = p && now - remote.updated < 6000 ? this.screenPoint(p, {target, tab, matrix}) : null;
            remote.pointer.hidden = !point;
            remote.ghost.style.display = point && p.drag ? '' : 'none';
            if (!point) continue;
            const x = point.x - rect.left;
            const y = point.y - rect.top;
            // A pointer that moves to another place jumps there instead of gliding across the screen.
            const jump = remote.x === undefined || remote.area !== p.area;
            remote.area = p.area;
            remote.x = jump ? x : remote.x + (x - remote.x) * blend;
            remote.y = jump ? y : remote.y + (y - remote.y) * blend;
            remote.pointer.style.transform = `translate(${remote.x}px,${remote.y}px)`;
            remote.pointer.classList.toggle('pressed', p.down);
            if (p.drag) {
                const origin = new DOMPoint(p.drag.x, p.drag.y).matrixTransform(matrix);
                const x = origin.x - rect.left;
                const y = origin.y - rect.top;
                if (remote.dragId !== p.drag.id) {
                    remote.dragId = p.drag.id;
                    remote.ghostX = x;
                    remote.ghostY = y;
                } else {
                    remote.ghostX += (x - remote.ghostX) * blend;
                    remote.ghostY += (y - remote.ghostY) * blend;
                }
                remote.ghost.style.transform = `translate(${remote.ghostX}px,${remote.ghostY}px) scale(${this.workspace.scale})`;
            } else remote.dragId = null;
        }
        this.renderViews(rect, target, tab);
        this.frame = requestAnimationFrame(() => this.animate());
    }

    /**
     * Where a remote pointer is on this screen, or null when this browser does not show that place. Code, costumes
     * and sounds belong to one sprite, so they only show a pointer to someone on the same sprite and tab.
     */
    screenPoint(p, {target, tab, matrix}) {
        const area = p.area || 'code';
        if (!SHARED_AREAS.has(area) && (p.target !== target || (p.tab || 'code') !== tab)) return null;
        if (area === 'code') return matrix ? new DOMPoint(p.x, p.y).matrixTransform(matrix) : null;
        const selector = AREAS.find(([name]) => name === area)?.[1];
        const element = selector && document.querySelector(selector);
        if (!element) return null;
        const box = element.getBoundingClientRect();
        if (!box.width || !box.height) return null;
        return {x: box.left + p.x * box.width, y: box.top + p.y * box.height};
    }

    /** Tells the other person which sprite and tab this browser shows, when that changes. */
    sendView(target, tab) {
        if (!this.ready || (this.sentView?.target === target && this.sentView?.tab === tab)) return;
        if (this.send({type: 'view', target, tab})) this.sentView = {target, tab};
    }

    /** The sprite list entry that shows a sprite or the stage. */
    tileFor(name) {
        if (name === this.vm.runtime.getTargetForStage()?.getName()) return document.querySelector('[class*="stage-selector_stage-selector"]');
        for (const tile of document.querySelectorAll('[class*="sprite-selector-item_sprite-selector-item"]')) {
            if (tile.querySelector('[class*="sprite-selector-item_sprite-name"]')?.textContent === name) return tile;
        }
        return null;
    }

    /**
     * Marks the sprite the other person has open with their name, and, when it is the sprite shown here, the tab
     * they have open. The marks are drawn over the editor, so they follow scrolling without changing its elements.
     */
    renderViews(rect, target, tab) {
        this.sendView(target, tab);
        const list = document.querySelector('[class*="sprite-selector_scroll-wrapper"]')?.getBoundingClientRect();
        const tabs = [...document.querySelectorAll('[class*="gui_tab-list"] [role="tab"]')];
        const stage = this.vm.runtime.getTargetForStage()?.getName();
        const others = this.ready ? this.participants.filter(person => person.id !== this.id && person.view) : [];
        for (const [id, marks] of this.views) {
            if (others.some(person => person.id === id)) continue;
            marks.sprite.remove();
            marks.tab.remove();
            this.views.delete(id);
        }
        for (const person of others) {
            let marks = this.views.get(person.id);
            if (!marks) {
                marks = {sprite: document.createElement('span'), tab: document.createElement('span')};
                marks.sprite.className = 'view-mark sprite-mark';
                marks.tab.className = 'view-mark tab-mark';
                for (const mark of [marks.sprite, marks.tab]) {
                    mark.style.setProperty('--person-color', person.color);
                    mark.textContent = person.name;
                    this.layer.appendChild(mark);
                }
                this.views.set(person.id, marks);
            }
            const tile = this.tileFor(person.view.target)?.getBoundingClientRect();
            // Sprites scrolled out of the list have no visible entry to mark.
            const shown = !!tile && (person.view.target === stage || (!!list && tile.top >= list.top - 1 && tile.bottom <= list.bottom + 1));
            marks.sprite.hidden = !shown;
            if (shown) marks.sprite.style.transform = `translate(${tile.left - rect.left + 2}px,${tile.top - rect.top - 8}px)`;
            const tabBox = person.view.target === target ? tabs[TABS.indexOf(person.view.tab)]?.getBoundingClientRect() : null;
            marks.tab.hidden = !tabBox;
            if (tabBox) marks.tab.style.transform = `translate(${tabBox.right - rect.left - 14}px,${tabBox.top - rect.top - 8}px)`;
        }
    }

    fail(error) {
        console.error('SpriteDuet collaboration failed', error);
        this.onStatus(this.t('checkConnection'), false);
        this.toast(error.message);
    }
}
