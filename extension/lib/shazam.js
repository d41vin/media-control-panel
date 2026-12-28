// Shazam song-identification provider. The endpoint is undocumented and
// unofficial (the one SongRec uses); it needs no key but may break,
// rate-limit or reject requests at any time. Only the fingerprint (a few KB
// of hashed peaks), fixed placeholder geolocation and a UTC timezone are
// sent — never real location data.

import { makeSignature } from './signature.js';

const SHAZAM_API = 'https://amp.shazam.com/discovery/v5/en/US/android/-/tag';

function requestFailure(error) {
  if (error?.name === 'TimeoutError' || error?.name === 'AbortError') {
    return new Error('Shazam request timed out');
  }
  return new Error(`Shazam network error: ${error?.message ?? error}`);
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
    throw requestFailure(e);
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

const shazamProvider = {
  id: 'shazam',
  label: 'Shazam',
  help: "Shazam needs no key. It uses an unofficial endpoint that may break, limit requests, or be against Shazam's terms. An audio fingerprint is sent, not the audio.",
  needsKey: false,
  recognize: shazamRecognize,
};

export default shazamProvider;
