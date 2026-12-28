// Optional song-identification providers appended to the built-in registry.
// Each entry: { id, label, help, needsKey, recognize(samples, key) }.

import shazam from './shazam.js';

export default [shazam];
