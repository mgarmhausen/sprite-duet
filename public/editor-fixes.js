// Fixes for bugs in the bundled Scratch editor that SpriteDuet runs into. Each is applied once the editor has loaded.

/**
 * Blockly 12.5.1's `Connection.getShadowDom(true)` reads the connected block without checking that there is one.
 * Scratch Blocks 2.2.10 calls it for every input of a custom block's callers when the definition is edited, so
 * editing a custom block that has an empty boolean input on a caller fails. Without a connected block, the current
 * shadow is the saved one, so return that.
 */
function guardShadowDom(Blockly) {
    const {prototype} = Blockly.Connection;
    const getShadowDom = prototype.getShadowDom;
    prototype.getShadowDom = function (returnCurrent) {
        return getShadowDom.call(this, returnCurrent && !!this.targetBlock());
    };
}

export function applyEditorFixes(Blockly) {
    guardShadowDom(Blockly);
}
