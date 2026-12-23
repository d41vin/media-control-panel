// SPDX-License-Identifier: GPL-3.0-or-later
// Shazam-compatible audio signature. JavaScript port of the Python
// implementation in SongRec (https://github.com/marin-m/SongRec, GPL-3.0),
// © its authors. Input: 16 kHz mono signed 16-bit samples.

const N = 2048;
const BINS = 1025;
const HOP = 128;
// Hanning window without the zero end points (numpy.hanning(2050)[1:-1])
const WINDOW = Float64Array.from({ length: N }, (_, i) => 0.5 - 0.5 * Math.cos((2 * Math.PI * (i + 1)) / (N + 1)));
const COS = Float64Array.from({ length: N / 2 }, (_, i) => Math.cos((-2 * Math.PI * i) / N));
const SIN = Float64Array.from({ length: N / 2 }, (_, i) => Math.sin((-2 * Math.PI * i) / N));
const REV = Uint16Array.from({ length: N }, (_, i) => {
  let r = 0;
  for (let b = 0; b < 11; b++) r |= ((i >> b) & 1) << (10 - b);
  return r;
});

function powerSpectrum(frame, out) {
  const re = new Float64Array(N);
  const im = new Float64Array(N);
  for (let i = 0; i < N; i++) re[REV[i]] = frame[i] * WINDOW[i];
  for (let len = 2; len <= N; len <<= 1) {
    const half = len >> 1;
    const step = N / len;
    for (let i = 0; i < N; i += len) {
      for (let j = 0; j < half; j++) {
        const a = i + j;
        const b = a + half;
        const tr = re[b] * COS[j * step] - im[b] * SIN[j * step];
        const ti = re[b] * SIN[j * step] + im[b] * COS[j * step];
        re[b] = re[a] - tr;
        im[b] = im[a] - ti;
        re[a] += tr;
        im[a] += ti;
      }
    }
  }
  for (let k = 0; k < BINS; k++) out[k] = Math.max((re[k] * re[k] + im[k] * im[k]) / 131072, 1e-10);
}

const magnitude = (v) => Math.log(Math.max(1 / 64, v)) * 1477.3 + 6144;
const NEAR_BINS = [-10, -7, -4, -3, 1, 2, 5, 8];
const OTHER_FRAMES = [-53, -45, 165, 172, 179, 186, 193, 200, 214, 221, 228, 235, 242, 249];

function bandOf(hz) {
  if (hz < 250) return -1;
  if (hz < 520) return 0;
  if (hz < 1450) return 1;
  if (hz < 3500) return 2;
  return hz <= 5500 ? 3 : -1;
}

/** @returns {[number, number, number][][]} peaks per band: [frame, magnitude, bin*64] */
export function findPeaks(samples) {
  const ring = new Float64Array(N);
  const frame = new Float64Array(N);
  const ffts = Array.from({ length: 256 }, () => new Float64Array(BINS));
  const spread = Array.from({ length: 256 }, () => new Float64Array(BINS));
  const bands = [[], [], [], []];
  const at = (i) => ((i % 256) + 256) % 256;
  let ringPos = 0;
  let pos = 0;
  let written = 0;

  for (let start = 0; start + HOP <= samples.length; start += HOP) {
    for (let i = 0; i < HOP; i++) ring[ringPos + i] = samples[start + i];
    ringPos = (ringPos + HOP) % N;
    for (let i = 0; i < N; i++) frame[i] = ring[(ringPos + i) % N];
    powerSpectrum(frame, ffts[pos]);

    // spread each peak over 3 bins, and back over 1, 3 and 6 earlier frames
    const spreadNow = Float64Array.from(ffts[pos]);
    for (let k = 0; k < BINS; k++) {
      if (k < 1023) spreadNow[k] = Math.max(spreadNow[k], spreadNow[k + 1], spreadNow[k + 2]);
      let max = spreadNow[k];
      for (const back of [1, 3, 6]) {
        const former = spread[at(pos - back)];
        former[k] = max = Math.max(former[k], max);
      }
    }
    spread[pos] = spreadNow;
    pos = (pos + 1) % 256;
    written++;
    if (written < 46) continue;

    const fft46 = ffts[at(pos - 46)];
    const spread49 = spread[at(pos - 49)];
    for (let bin = 10; bin < 1015; bin++) {
      const v = fft46[bin];
      if (v < 1 / 64 || v < spread49[bin - 1]) continue;
      let max = 0;
      for (const o of NEAR_BINS) max = Math.max(max, spread49[bin + o]);
      if (v <= max) continue;
      for (const o of OTHER_FRAMES) max = Math.max(max, spread[at(pos + o)][bin - 1]);
      if (v <= max) continue;

      const mag = magnitude(v);
      const before = magnitude(fft46[bin - 1]);
      const after = magnitude(fft46[bin + 1]);
      const curve = mag * 2 - before - after;
      if (curve <= 0) continue;
      const corrected = bin * 64 + ((after - before) * 32) / curve;
      const band = bandOf(corrected * (16000 / 2 / 1024 / 64));
      if (band >= 0) bands[band].push([written - 46, Math.trunc(mag), Math.trunc(corrected)]);
    }
  }
  return bands;
}

const CRC_TABLE = Uint32Array.from({ length: 256 }, (_, n) => {
  let c = n;
  for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
  return c >>> 0;
});
function crc32(bytes) {
  let c = 0xffffffff;
  for (const b of bytes) c = CRC_TABLE[(c ^ b) & 255] ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}
const u32 = (n) => [n & 255, (n >>> 8) & 255, (n >>> 16) & 255, (n >>> 24) & 255];
const u16 = (n) => [n & 255, (n >>> 8) & 255];

export function encodeSignature(bands, sampleCount) {
  const body = [];
  bands.forEach((peaks, band) => {
    if (!peaks.length) return;
    const data = [];
    let last = 0;
    for (const [frame, mag, bin] of peaks) {
      if (frame - last >= 255) {
        data.push(255, ...u32(frame));
        last = frame;
      }
      data.push(frame - last, ...u16(mag), ...u16(bin));
      last = frame;
    }
    body.push(...u32(0x60030040 + band), ...u32(data.length), ...data);
    while (body.length % 4) body.push(0);
  });
  const size = body.length + 8;
  const out = Uint8Array.from([
    ...u32(0xcafe2580), ...u32(0), ...u32(size), ...u32(0x94119c00),
    ...u32(0), ...u32(0), ...u32(0), ...u32(3 << 27), ...u32(0), ...u32(0),
    ...u32(Math.trunc(sampleCount + 16000 * 0.24)), ...u32((15 << 19) + 0x40000),
    ...u32(0x40000000), ...u32(size), ...body,
  ]);
  out.set(u32(crc32(out.subarray(8))), 4);
  return out;
}

/** @param {Int16Array} samples */
export function makeSignature(samples) {
  const bands = findPeaks(samples);
  const peaks = bands.reduce((n, b) => n + b.length, 0);
  const used = samples.length - (samples.length % HOP);
  const bytes = encodeSignature(bands, used);
  let bin = '';
  for (const b of bytes) bin += String.fromCharCode(b);
  return { peaks, bytes, uri: `data:audio/vnd.shazam.sig;base64,${btoa(bin)}`, sampleMs: Math.round(used / 16) };
}
