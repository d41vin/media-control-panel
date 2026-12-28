// Song-identification provider registry. One interface for every service:
//
//   recognize(samples, key) -> { title, artist, album, art, links }
//                           -> null            (no match)
//                           -> throws          (service error)
//
// samples are 16 kHz mono Int16Array PCM from the offscreen capture.
// Optional providers exported by lib/extra-providers.js are appended to the
// built-in list below.
//
// AudD: the official, keyed service (https://docs.audd.io). It receives a
// short WAV clip (12 s ≈ 384 KB, far under its 10 MB limit) and is never
// called automatically: it spends the user's quota.

import extraProviders from './extra-providers.js';
import { AUDD_ATTEMPTS, AUDD_KEY } from './identify.js';

const AUDD_API = 'https://api.audd.io/';

/** A provider request must never hang the identify run indefinitely. */
function requestFailure(service, error) {
  if (error?.name === 'TimeoutError' || error?.name === 'AbortError') {
    return new Error(`${service} request timed out`);
  }
  return new Error(`${service} network error: ${error?.message ?? error}`);
}

/** Only https URLs ever leave this module as links. */
function httpsOnly(url) {
  return typeof url === 'string' && url.startsWith('https://') ? url : null;
}

/** 16 kHz mono 16-bit PCM as a minimal RIFF/WAVE file. */
export function wavFromSamples(samples) {
  const rate = 16000;
  const data = samples.length * 2;
  const bytes = new Uint8Array(44 + data);
  const v = new DataView(bytes.buffer);
  const ascii = (offset, s) => {
    for (let i = 0; i < s.length; i++) v.setUint8(offset + i, s.charCodeAt(i));
  };
  ascii(0, 'RIFF');
  v.setUint32(4, 36 + data, true);
  ascii(8, 'WAVE');
  ascii(12, 'fmt ');
  v.setUint32(16, 16, true); // fmt chunk size
  v.setUint16(20, 1, true); // PCM
  v.setUint16(22, 1, true); // mono
  v.setUint32(24, rate, true);
  v.setUint32(28, rate * 2, true); // byte rate
  v.setUint16(32, 2, true); // block align
  v.setUint16(34, 16, true); // bits per sample
  ascii(36, 'data');
  v.setUint32(40, data, true);
  for (let i = 0; i < samples.length; i++) v.setInt16(44 + i * 2, samples[i], true);
  return bytes;
}

/**
 * One AudD standard-recognition request. The key is passed in and never
 * logged or stored here.
 * @param {Int16Array} samples
 * @param {string} apiToken
 */
export async function auddRecognize(samples, apiToken) {
  if (typeof apiToken !== 'string' || !apiToken) {
    throw new Error('AudD needs an API key (Settings → Song identification)');
  }
  const form = new FormData();
  form.append('api_token', apiToken);
  form.append('file', new Blob([wavFromSamples(samples)], { type: 'audio/wav' }), 'clip.wav');
  form.append('return', 'apple_music,spotify');
  let response;
  let body;
  try {
    response = await fetch(AUDD_API, {
      method: 'POST',
      body: form,
      signal: AbortSignal.timeout(10000),
    });
    body = await response.text();
  } catch (e) {
    throw requestFailure('AudD', e);
  }
  if (!response.ok) throw new Error(`AudD ${response.status}: ${body.slice(0, 300) || '(empty response)'}`);
  let data;
  try {
    data = JSON.parse(body);
  } catch {
    throw new Error(`AudD returned non-JSON: ${body.slice(0, 200)}`);
  }
  // "success" with result null is a no-match; anything else is a service error
  if (data?.status !== 'success') {
    const err = data?.error;
    throw new Error(
      `AudD error${err?.error_code ? ` ${err.error_code}` : ''}: ${err?.error_message ?? body.slice(0, 200)}`,
    );
  }
  if (!data.result) return null;
  const r = data.result;
  const links = {};
  const audd = httpsOnly(r.song_link);
  const appleMusic = httpsOnly(r.apple_music?.url);
  const spotify = httpsOnly(r.spotify?.external_urls?.spotify);
  if (audd) links.audd = audd;
  if (appleMusic) links.appleMusic = appleMusic;
  if (spotify) links.spotify = spotify;
  return {
    title: typeof r.title === 'string' ? r.title : null,
    artist: typeof r.artist === 'string' ? r.artist : null,
    album: typeof r.album === 'string' ? r.album : null,
    art:
      httpsOnly(r.apple_music?.artwork?.url?.replace('{w}x{h}', '300x300')) ??
      httpsOnly(r.spotify?.album?.images?.[0]?.url),
    links,
  };
}

const auddProvider = {
  id: 'audd',
  label: 'AudD',
  help: 'AudD needs your own API key. New accounts get 300 free requests; after that it is a paid service. A short audio clip is sent only when you ask, and the key stays in your browser.',
  needsKey: true,
  attempts: AUDD_ATTEMPTS,
  keyStorageKey: AUDD_KEY,
  recognize: (samples, key = '') => auddRecognize(samples, key),
};

/** Built-in providers, followed by optional entries from extra-providers.js. */
export const PROVIDERS = Object.freeze([auddProvider, ...extraProviders]);

export function getProvider(id) {
  return PROVIDERS.find((provider) => provider.id === id) ?? null;
}

/** The storage key holding a provider's API key (null when none is needed). */
export function providerKey(provider) {
  if (!provider?.needsKey) return null;
  return provider.keyStorageKey ?? `identifyKey_${provider.id}`;
}

/** Whether a provider can be used given a key-presence predicate. */
export function providerAvailable(provider, hasKey = () => false) {
  return !!provider && (!provider.needsKey || hasKey(provider) === true);
}

/** Providers that can be used right now. */
export function availableProviders(hasKey = () => false) {
  return PROVIDERS.filter((provider) => providerAvailable(provider, hasKey));
}

/**
 * Send samples to one registered provider. There is deliberately no default
 * service: callers must choose one explicitly.
 * @param {Int16Array} samples
 * @param {string | null | undefined} service
 * @param {string} [key]
 */
export async function recognize(samples, service, key = '') {
  const provider = getProvider(service);
  if (!provider) throw new Error(`Unknown song-identification service: ${service ?? '(none)'}`);
  return provider.recognize(samples, key);
}
