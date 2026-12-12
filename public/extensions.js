// Scratch extensions both browsers load together. Used by the server and the client.
// Left out: video and face sensing turn on the camera when loaded, so sharing them would turn on the other
// person's camera; text to speech and translate need Scratch's online services; the hardware extensions need
// Scratch Link on each computer.
export const SHARED_EXTENSIONS = new Set(['pen', 'music', 'makeymakey']);
