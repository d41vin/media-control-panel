// User settings: device-level preferences under one chrome.storage.local
// key. Defaults are no-behavior-change, so someone who never opens the
// settings panel gets exactly the v2.0 popup. Both the popup and the
// background worker import this module.

import { PROVIDERS, getProvider, providerAvailable, providerKey } from './providers.js';

export const DEFAULT_SETTINGS = Object.freeze({
  // pause every playing tab when the popup opens (opt-in)
  autoPauseOnOpen: false,
  // toolbar badge shows the playing-tab count
  badge: true,
  // paused media tabs stay listed for this browser session
  recentTabs: true,
  // appearance: follow the OS/browser, or force light/dark
  theme: 'system',
  // song-identification service; no service is selected by default
  identifyService: null,
  // YouTube cleanup switches (all off by default)
  youtubeHideShorts: false,
  youtubeHideHome: false,
  youtubeHideRelated: false,
  youtubeHideEndScreens: false,
  // away timer (off by default): mode, preset minutes or 'custom', custom hours
  awayMode: 'off',
  awayDuration: 30,
  awayCustomHours: 1,
});

export const THEMES = ['system', 'light', 'dark'];
export const IDENTIFY_SERVICES = Object.freeze(PROVIDERS.map((provider) => provider.id));
export const AWAY_MODES = ['off', 'away', 'timer'];
export const AWAY_DURATIONS = [15, 30, 60];
export const AWAY_CUSTOM_HOURS_MIN = 0.5;
export const AWAY_CUSTOM_HOURS_MAX = 12;
export const AWAY_CUSTOM_HOURS_STEP = 0.5;

/** Custom hours must be 0.5–12 in 0.5-hour steps. */
export function validCustomHours(value) {
  if (typeof value !== 'number' && typeof value !== 'string') return false;
  if (typeof value === 'string' && value.trim() === '') return false;
  const n = Number(value);
  if (!Number.isFinite(n)) return false;
  if (n < AWAY_CUSTOM_HOURS_MIN || n > AWAY_CUSTOM_HOURS_MAX) return false;
  const steps = n / AWAY_CUSTOM_HOURS_STEP;
  return Math.abs(steps - Math.round(steps)) < 1e-9;
}

/** Effective away duration in minutes for a settings object. */
export function awayMinutes(raw) {
  const src = raw && typeof raw === 'object' ? raw : DEFAULT_SETTINGS;
  if (src.awayDuration === 'custom') {
    return validCustomHours(src.awayCustomHours)
      ? Number(src.awayCustomHours) * 60
      : DEFAULT_SETTINGS.awayCustomHours * 60;
  }
  const dur = Number(src.awayDuration);
  return AWAY_DURATIONS.includes(dur) ? dur : DEFAULT_SETTINGS.awayDuration;
}

const keyedProviders = () => PROVIDERS.filter((provider) => provider.needsKey);

function keyStorageKeys() {
  return [...new Set(keyedProviders().map((provider) => providerKey(provider)).filter(Boolean))];
}

function hasStoredKey(stored, provider) {
  const key = providerKey(provider);
  if (!key) return false;
  const value = stored?.[key];
  return typeof value === 'string' && value.trim() !== '';
}

function normalize(raw, hasKey = () => false) {
  const src = raw && typeof raw === 'object' ? raw : {};
  const out = {};
  for (const key of Object.keys(DEFAULT_SETTINGS)) {
    out[key] = typeof src[key] === 'boolean' ? src[key] : DEFAULT_SETTINGS[key];
  }
  out.theme = THEMES.includes(src.theme) ? src.theme : DEFAULT_SETTINGS.theme;
  const provider = getProvider(src.identifyService);
  out.identifyService = provider && providerAvailable(provider, hasKey) ? provider.id : null;
  out.awayMode = AWAY_MODES.includes(src.awayMode) ? src.awayMode : DEFAULT_SETTINGS.awayMode;
  if (src.awayDuration === 'custom') out.awayDuration = 'custom';
  else if (AWAY_DURATIONS.includes(Number(src.awayDuration))) out.awayDuration = Number(src.awayDuration);
  else out.awayDuration = DEFAULT_SETTINGS.awayDuration;
  out.awayCustomHours = validCustomHours(src.awayCustomHours)
    ? Number(src.awayCustomHours)
    : DEFAULT_SETTINGS.awayCustomHours;
  return out;
}

export async function loadSettings() {
  try {
    const keys = keyStorageKeys();
    const stored = await chrome.storage.local.get(['settings', ...keys]);
    return normalize(stored.settings, (provider) => hasStoredKey(stored, provider));
  } catch {
    return normalize(DEFAULT_SETTINGS); // storage unavailable; defaults govern
  }
}

/** Persist and return the normalized settings (the truth, not the input). */
export async function saveSettings(settings) {
  let stored = {};
  try {
    stored = await chrome.storage.local.get(keyStorageKeys());
  } catch {
    stored = {};
  }
  const clean = normalize(settings, (provider) => hasStoredKey(stored, provider));
  try {
    await chrome.storage.local.set({ settings: clean });
  } catch {
    // storage unavailable: the caller's in-memory copy still governs
  }
  return clean;
}
