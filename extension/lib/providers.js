// Song-identification providers. One interface for every service:
//
//   recognize(samples, { service, auddKey }) -> { title, artist, album, art, links }
//                                            -> null            (no match)
//                                            -> throws          (service error)
//
// samples are 16 kHz mono Int16Array PCM from the offscreen capture.
//
// Shazam: the endpoint is UNDOCUMENTED and unofficial (the one SongRec uses);
// it needs no key but may break, rate-limit or reject requests at any time.
// Only the fingerprint (a few KB of hashed peaks), the fixed placeholder
// geolocation and a UTC timezone are sent — never real location data.
//
// AudD: the official, keyed service (https://docs.audd.io). It receives a
// short WAV clip (12 s ≈ 384 KB, far under its 10 MB limit) and is never
// called automatically: it spends the user's quota.

import { makeSignature } from './signature.js';

const SHAZAM_API = 'https://amp.shazam.com/discovery/v5/en/US/android/-/tag';

/** A provider request must never hang the identify run indefinitely. */
function requestFailure(service, error) {
  if (error?.name === 'TimeoutError' || error?.name === 'AbortError') {
    return new Error(`${service} request timed out`);
  }
  return new Error(`${service} network error: ${error?.message ?? error}`);
}

function shazamUrl(uuid) {
  const params =
    'sync=true&webv3=true&sampling=true&connected=&shazamapiversion=v3&sharehub=true&video=v3';
  return `${SHAZAM_API}/${uuid.toUpperCase()}/${uuid}?${params}`;
}

/** The Album entry of the SONG section's metadata, if the track carries one. */
function albumOf(track) {
  for (const section of track.sections ?? []) {
    if (section?.type !== 'SONG') continue;
    for (const entry of section.metadata ?? []) {
      if (String(entry?.title ?? '').toLowerCase() === 'album') {
        return typeof entry.text === 'string' && entry.text ? entry.text : null;
      }
    }
  }
  return null;
}

/** Only https URLs ever leave this module as links. */
function httpsOnly(url) {
  return typeof url === 'string' && url.startsWith('https://') ? url : null;
}

function matchFrom(track) {
  const links = {};
  const shazam = httpsOnly(track.url) ?? (track.key ? httpsOnly(`https://www.shazam.com/track/${track.key}`) : null);
  if (shazam) links.shazam = shazam;
  return {
    title: typeof track.title === 'string' ? track.title : null,
    artist: typeof track.subtitle === 'string' ? track.subtitle : null,
    album: albumOf(track),
    art: typeof track.images?.coverart === 'string' ? track.images.coverart : null,
    links,
  };
}

/**
 * One Shazam tag request for the given samples.
 * @param {Int16Array} samples
 */
export async function shazamRecognize(samples) {
  const signature = makeSignature(samples);
  if (!signature.peaks) return null; // nothing audible: no request worth sending
  const uuid = crypto.randomUUID();
  const timestamp = Date.now();
  let response;
  let body;
  try {
    response = await fetch(shazamUrl(uuid), {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Accept: 'application/json',
        'Content-Language': 'en_US',
        'X-Shazam-Platform': 'IPHONE',
        'X-Shazam-AppVersion': '17.1.0',
      },
      body: JSON.stringify({
        // fixed placeholders, deliberately not the user's location
        geolocation: { altitude: 300, latitude: 45, longitude: 2 },
        signature: { samplems: signature.sampleMs, timestamp, uri: signature.uri },
        timestamp,
        timezone: 'UTC',
      }),
      signal: AbortSignal.timeout(10000),
    });
    body = await response.text();
  } catch (e) {
    throw requestFailure('Shazam', e);
  }
  if (!response.ok) {
    throw new Error(`Shazam ${response.status}: ${body.slice(0, 300) || '(empty response)'}`);
  }
  let data;
  try {
    data = JSON.parse(body);
  } catch {
    throw new Error(`Shazam returned non-JSON: ${body.slice(0, 200)}`);
  }
  const track = data?.track ?? data?.matches?.[0]?.track;
  return track ? matchFrom(track) : null;
}

/**
 * The one entry point the worker uses.
 * @param {Int16Array} samples
 * @param {{ service?: 'shazam' | 'audd', auddKey?: string }} options
 */
export async function recognize(samples, { service = 'shazam', auddKey = '' } = {}) {
  return service === 'audd' ? auddRecognize(samples, auddKey) : shazamRecognize(samples);
}

const AUDD_API = 'https://api.audd.io/';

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
