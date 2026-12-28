// Song-identification model shared by the worker (which records history) and
// the popup (which renders and exports it). No chrome.* calls here: storage
// stays with the callers, so every rule below stays pure and testable.

/** storage.session: per-tab running state / last result (the popup's source). */
export const IDENTIFY_KEY = 'identify';
/** storage.local: newest first, capped. */
export const HISTORY_KEY = 'songHistory';
/** storage.local: AudD token on its own key (settings.normalize drops it). */
export const AUDD_KEY = 'auddKey';
/** storage.local: last service outcome, shown in Settings. */
export const STATUS_KEY = 'identifyStatus';
/** storage.session: timestamp of the last shortcut-started identification. */
export const SHORTCUT_KEY = 'identifyShortcutAt';

export const HISTORY_MAX = 1000;
export const HISTORY_DEDUPE_MS = 10 * 60 * 1000;
export const NOTE_MAX = 500;
/** Seconds of audio at which a recognition attempt runs. */
export const IDENTIFY_ATTEMPTS = [4, 8, 12];
/** AudD charges per request: one attempt only, at the longest window. */
export const AUDD_ATTEMPTS = [12];

const text = (v) => (typeof v === 'string' ? v.trim() : '');

/** Normalize a plain-text song note: trimmed, capped, null when empty. */
export function normalizeNote(value) {
  if (typeof value !== 'string') return null;
  const trimmed = value.trim();
  if (!trimmed) return null;
  return trimmed.slice(0, NOTE_MAX);
}

/** The note string for display/export ('', never null). */
export function noteText(entry) {
  return typeof entry?.note === 'string' ? entry.note : '';
}

/** Stable identity for "the same song from the same tab". */
export function songKey(entry) {
  return [text(entry.title).toLowerCase(), text(entry.artist).toLowerCase(), entry.sourceUrl ?? ''].join('\n');
}

/**
 * Insert a history entry newest-first. The same song from the same tab within
 * HISTORY_DEDUPE_MS updates the existing entry (keeping its id) instead of
 * adding a duplicate.
 */
export function addHistoryEntry(history, entry) {
  const list = Array.isArray(history) ? history : [];
  const at = Number.isFinite(entry.at) ? entry.at : Date.now();
  const key = songKey(entry);
  const existing = list.find((e) => e && songKey(e) === key && at - (e.at ?? 0) < HISTORY_DEDUPE_MS);
  const rest = list.filter((e) => e !== existing);
  const id = existing?.id ?? entry.id ?? crypto.randomUUID();
  // A re-identification updates the entry but keeps the user's note.
  const note = normalizeNote(existing?.note) ?? normalizeNote(entry.note);
  const merged = { ...entry, id, at };
  if (note) merged.note = note;
  else delete merged.note;
  return [merged, ...rest].slice(0, HISTORY_MAX);
}

/** Set or remove one history entry's note (pure; returns a new list). */
export function setHistoryNote(history, id, value) {
  const list = Array.isArray(history) ? history : [];
  const note = normalizeNote(value);
  return list.map((e) => {
    if (!e || e.id !== id) return e;
    const next = { ...e };
    if (note) next.note = note;
    else delete next.note;
    return next;
  });
}

/** The exact public field set an entry (and every export) may carry. */
export function publicEntry(e) {
  return {
    id: e.id ?? null,
    title: e.title ?? null,
    artist: e.artist ?? null,
    album: e.album ?? null,
    art: e.art ?? null,
    links: e.links && typeof e.links === 'object' ? e.links : {},
    service: e.service ?? null,
    sourceUrl: e.sourceUrl ?? null,
    tabTitle: e.tabTitle ?? null,
    positionSec: e.positionSec ?? null,
    at: e.at ?? null,
    note: normalizeNote(e.note),
  };
}

const httpsOnly = (url) => (typeof url === 'string' && url.startsWith('https://') ? url : null);

/** Search links for the actions that do not need a service-specific id. */
export function searchLinks(title, artist) {
  const q = [text(artist), text(title)].filter(Boolean).join(' ').trim();
  if (!q) return {};
  return {
    youtube: `https://www.youtube.com/results?search_query=${encodeURIComponent(q)}`,
    spotify: `https://open.spotify.com/search/${encodeURIComponent(q)}`,
    appleMusic: `https://music.apple.com/search?term=${encodeURIComponent(q)}`,
  };
}

/** "Artist – Title" for copy actions (the task's en dash). */
export function songLine(entry) {
  const artist = text(entry.artist);
  const title = text(entry.title) || 'Untitled';
  return artist ? `${artist} – ${title}` : title;
}

/** The source page, at the identified position for YouTube. */
export function sourceWithTime(url, positionSec) {
  if (!httpsOnly(url)) return null;
  const t = Math.max(0, Math.floor(Number(positionSec) || 0));
  if (!t) return url;
  try {
    const u = new URL(url);
    if (/(^|\.)youtube\.com$|(^|\.)youtu\.be$/.test(u.hostname)) u.searchParams.set('t', `${t}s`);
    return u.href;
  } catch {
    return url;
  }
}

/** A cheap silence guard so no service request is made for a silent tap. */
export function hasAudibleSamples(samples) {
  if (!samples || typeof samples.length !== 'number') return false;
  let peak = 0;
  for (let i = 0; i < samples.length; i++) {
    const v = samples[i] < 0 ? -samples[i] : samples[i];
    if (v > peak) {
      peak = v;
      if (peak >= 8) return true;
    }
  }
  return false;
}

/** The best single link an entry has, for the CSV Link column. */
export function primaryLink(entry) {
  const links = entry?.links && typeof entry.links === 'object' ? entry.links : {};
  for (const value of Object.values(links)) {
    const url = httpsOnly(value);
    if (url) return url;
  }
  return (
    httpsOnly(entry?.sourceUrl) ??
    searchLinks(entry?.title, entry?.artist).youtube ??
    ''
  );
}

/**
 * One CSV field. Always quoted; a value starting with a spreadsheet formula
 * character is prefixed with an apostrophe so it can never execute.
 */
export function csvCell(value) {
  let s = value === null || value === undefined ? '' : String(value);
  if (/^[=+\-@]/.test(s)) s = `'${s}`;
  return `"${s.replace(/"/g, '""')}"`;
}

export function exportCsv(entries) {
  const rows = [['Title', 'Artist', 'Album', 'Identified at', 'Source URL', 'Link', 'Note']];
  for (const e of entries) {
    rows.push([
      e.title,
      e.artist,
      e.album,
      e.at ? new Date(e.at).toISOString() : '',
      e.sourceUrl,
      primaryLink(e),
      noteText(e),
    ]);
  }
  // UTF-8 BOM so Excel reads non-Latin titles correctly
  return '\uFEFF' + rows.map((r) => r.map(csvCell).join(',')).join('\r\n');
}

export function exportJson(entries) {
  return JSON.stringify(entries.map(publicEntry), null, 2);
}

export function exportText(entries) {
  return entries
    .map((e) => {
      const line = songLine(e);
      const album = text(e.album);
      const link = primaryLink(e);
      const note = noteText(e);
      return `${line}${album ? ` (${album})` : ''}${link ? `\r\n${link}` : ''}${note ? `\r\n${note}` : ''}`;
    })
    .join('\r\n\r\n');
}
