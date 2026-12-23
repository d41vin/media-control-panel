// Signature regression: the Shazam-compatible fingerprint of
// lib/signature.js must stay byte-identical to the verified port.
//
//   npm test  (runs after scripts/check.mjs)

import { createHash } from 'node:crypto';
import { makeSignature } from '../extension/lib/signature.js';

// deterministic 8 s test signal: a new three-tone chord every 250 ms
let seed = 1;
const rand = () => (seed = (seed * 48271) % 2147483647) / 2147483647;
const s = new Int16Array(128000);
for (let a = 0; a < s.length; a += 4000) {
  const hz = [rand(), rand(), rand()].map((r) => 260 + r * 5140);
  for (let i = a; i < a + 4000; i++) s[i] = Math.round(hz.reduce((v, f) => v + 3000 * Math.sin((2 * Math.PI * f * i) / 16000), 0));
}

const EXPECTED_PEAKS = 89;
const EXPECTED_SHA256 = 'd7cfc30f1a6078b47e9a3be939bdd3bbc7cbac10ecf408507498b9b988c82abb';

const { peaks, bytes } = makeSignature(s);
const sha256 = createHash('sha256').update(bytes).digest('hex');

let failures = 0;
const check = (name, actual, expected) => {
  if (actual === expected) {
    console.log(`ok   signature: ${name} (${actual})`);
  } else {
    failures++;
    console.error(`FAIL signature: ${name} — expected ${expected}, got ${actual}`);
  }
};
check('peaks', peaks, EXPECTED_PEAKS);
check('sha256', sha256, EXPECTED_SHA256);

if (failures) process.exit(1);
