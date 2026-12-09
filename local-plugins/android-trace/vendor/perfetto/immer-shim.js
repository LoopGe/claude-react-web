// Minimal stand-in for the three immer configuration calls the vendored
// Perfetto engine makes at initialization. The engine imports ONLY these
// (verified against engine.js); it never calls produce/applyPatches. Keeping
// the shim local avoids adding immer as a runtime dependency of a personal
// plugin whose service is bundled into one file.

export function enableMapSet() {}
export function enablePatches() {}
export function setAutoFreeze() {}