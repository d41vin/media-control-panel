// Static checks that need no browser: module syntax for every JS file the
// extension loads, manifest sanity, and icon presence/sizes.
//
//   npm test

import { spawnSync } from 'node:child_process';
import { readFileSync, readdirSync, existsSync, statSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
// the repo keeps the extension in extension/; the packaged archive has it at
// its root (manifest at the archive root) — resolve whichever this is
const ext = existsSync(join(root, 'extension', 'manifest.json')) ? join(root, 'extension') : root;
let failures = 0;

const fail = (msg) => {
  failures++;
  console.error(`FAIL ${msg}`);
};
const ok = (msg) => console.log(`ok   ${msg}`);

// 1. every JS file parses as a module (including optional branch providers)
for (const rel of [
  'popup.js',
  'background.js',
  ...readdirSync(join(ext, 'lib'))
    .filter((name) => name.endsWith('.js'))
    .sort()
    .map((name) => `lib/${name}`),
  'offscreen.js',
  'content-youtube.js',
]) {
  const file = join(ext, rel);
  const r = spawnSync(process.execPath, ['--input-type=module', '--check'], {
    input: readFileSync(file),
    encoding: 'utf8',
  });
  if (r.status !== 0) fail(`${rel}: ${r.stderr}`);
  else ok(`${rel} parses`);
}
for (const rel of ['test/mock-chrome.js', 'scripts/make-icons.mjs']) {
  const r = spawnSync(process.execPath, ['--input-type=module', '--check'], {
    input: readFileSync(join(root, rel)),
    encoding: 'utf8',
  });
  if (r.status !== 0) fail(`${rel}: ${r.stderr}`);
  else ok(`${rel} parses`);
}

// 2. manifest sanity
const manifest = JSON.parse(readFileSync(join(ext, 'manifest.json'), 'utf8'));
if (manifest.manifest_version !== 3) fail('manifest_version must be 3');
else ok('manifest_version 3');
for (const key of ['permissions', 'host_permissions', 'action', 'background', 'commands']) {
  if (!(key in manifest)) fail(`manifest missing ${key}`);
}
ok('manifest keys present');
for (const p of ['scripting', 'storage', 'activeTab', 'tabCapture', 'offscreen', 'webNavigation', 'idle', 'alarms']) {
  if (!manifest.permissions.includes(p)) fail(`manifest missing ${p} permission`);
}
ok('speed/boost/navigation/idle/alarm permissions present (scripting, storage, activeTab, tabCapture, offscreen, webNavigation, idle, alarms)');
if (manifest.permissions.includes('tabs')) fail('tabs permission should not be needed');
else ok('no tabs permission');
if (manifest.permissions.includes('sidePanel')) fail('sidePanel permission should be gone');
else ok('no sidePanel permission');
const contentScripts = Array.isArray(manifest.content_scripts) ? manifest.content_scripts : [];
const youtubeScript = contentScripts.find(
  (entry) =>
    Array.isArray(entry.matches) &&
    entry.matches.includes('*://www.youtube.com/*') &&
    Array.isArray(entry.js) &&
    entry.js.includes('content-youtube.js'),
);
if (!youtubeScript) fail('YouTube cleanup content script for *://www.youtube.com/* missing');
else {
  if (youtubeScript.run_at !== 'document_start') fail('YouTube cleanup content script must run at document_start');
  else ok('YouTube cleanup content script declared at document_start');
  if (!Array.isArray(youtubeScript.css) || !youtubeScript.css.includes('youtube-cleanup.css')) {
    fail('YouTube cleanup content script must load youtube-cleanup.css');
  } else ok('YouTube cleanup static stylesheet declared');
}
const otherContentScripts = contentScripts.filter((entry) => entry !== youtubeScript);
if (otherContentScripts.length) fail('unexpected content scripts beyond the YouTube cleanup script');
else ok('only the YouTube cleanup content script is persistent');
if (manifest.action.default_popup !== 'popup.html') fail('action popup path');
const pkg = JSON.parse(readFileSync(join(root, 'package.json'), 'utf8'));
if (pkg.version !== manifest.version) fail(`package.json version ${pkg.version} != manifest version ${manifest.version}`);
else ok(`version ${manifest.version} matches package.json`);
// 3. referenced files exist
for (const p of [
  manifest.action.default_popup,
  manifest.background.service_worker,
  'offscreen.html',
  ...contentScripts.flatMap((entry) => [...(entry.js ?? []), ...(entry.css ?? [])]),
]) {
  if (!existsSync(join(ext, p))) fail(`missing file: ${p}`);
  else ok(`exists: ${p}`);
}
const offscreenHtml = readFileSync(join(ext, 'offscreen.html'), 'utf8');
if (!offscreenHtml.includes('offscreen.js')) fail('offscreen.html must load offscreen.js');
else ok('offscreen.html references offscreen.js');
for (const size of ['16', '32', '48', '128']) {
  const icon = join(ext, 'icons', `icon${size}.png`);
  if (!existsSync(icon)) {
    fail(`missing icon${size}.png`);
    continue;
  }
  const buf = readFileSync(icon);
  const isPng =
    buf[0] === 0x89 && buf[1] === 0x50 && buf[2] === 0x4e && buf[3] === 0x47;
  if (!isPng) fail(`icon${size}.png is not a PNG`);
  else ok(`icon${size}.png valid (${statSync(icon).size} bytes)`);
}

// 4. popup.html references resolve
const html = readFileSync(join(ext, 'popup.html'), 'utf8');
for (const ref of ['popup.css', 'popup.js']) {
  if (!html.includes(ref)) fail(`popup.html missing reference to ${ref}`);
  else ok(`popup.html references ${ref}`);
  if (!existsSync(join(ext, ref))) fail(`missing file: ${ref}`);
}
for (const theme of ['system', 'light', 'dark']) {
  if (!html.includes(`data-theme-value="${theme}"`)) fail(`appearance selector missing "${theme}"`);
}
ok('appearance selector offers System, Light and Dark');
if (!html.includes('id="service-choices"')) fail('popup.html missing provider service choices container');
if (/data-service-value=/.test(html)) fail('popup.html must build service choices from the provider registry');
else ok('settings service choices are rendered from the provider registry');
if (existsSync(join(ext, 'brand'))) fail('extension/brand asset directory should be removed');
else ok('no brand asset directory');
const popupCss = readFileSync(join(ext, 'popup.css'), 'utf8');
const popupJs = readFileSync(join(ext, 'popup.js'), 'utf8');
const backgroundJs = readFileSync(join(ext, 'background.js'), 'utf8');
for (const [label, src] of [['popup.js', popupJs], ['popup.html', html], ['popup.css', popupCss]]) {
  if (/loadBrandAssets|brandContent|brandmark|brand\/|brand-item|text-btn\.brand/.test(src)) {
    fail(`${label}: stale brand asset reference`);
  }
}
for (const [label, src] of [['background.js', backgroundJs], ['popup.js', popupJs]]) {
  if (/\bmcpIdentify\b/.test(src)) fail(`${label}: debug hook mcpIdentify must be removed`);
}
ok('brand assets and mcpIdentify debug hook are absent');

// YouTube cleanup assets: static stylesheet keyed off html attributes, the
// switches all off by default, no blanket rich-shelf rule, and player controls
// (including the next/previous adapter buttons) never hidden.
const ytContent = readFileSync(join(ext, 'content-youtube.js'), 'utf8');
const ytCss = readFileSync(join(ext, 'youtube-cleanup.css'), 'utf8');
for (const attr of ['data-mcp-hide-shorts', 'data-mcp-hide-home', 'data-mcp-hide-related', 'data-mcp-hide-end-screens']) {
  if (!ytContent.includes(attr)) fail(`content-youtube.js missing ${attr}`);
  if (!ytCss.includes(`html[${attr}]`)) fail(`youtube-cleanup.css missing html[${attr}] rules`);
}
if (!/chrome\.storage\.onChanged\.addListener/.test(ytContent)) fail('content-youtube.js must react to storage.onChanged');
if (!/yt-navigate-start/.test(ytContent) || !/yt-navigate-finish/.test(ytContent)) {
  fail('content-youtube.js must handle yt-navigate-start and yt-navigate-finish');
}
if (!/location\.replace\(/.test(ytContent)) fail('content-youtube.js Shorts redirect must use location.replace');
const requiredYtSelectors = [
  'ytd-browse[page-subtype="home"] ytd-rich-grid-renderer',
  'ytd-feed-filter-chip-bar-renderer',
  'ytd-watch-next-secondary-results-renderer',
  '#related',
  '.ytp-ce-element',
  '.ytp-endscreen-content',
  '.ytp-suggestion-set',
  '.ytp-cards-teaser',
  'ytd-rich-shelf-renderer[is-shorts]',
  'ytd-reel-shelf-renderer',
];
for (const selector of requiredYtSelectors) {
  if (!ytCss.includes(selector)) fail(`youtube-cleanup.css missing required selector ${selector}`);
}
const cssWithoutComments = ytCss.replace(/\/\*[\s\S]*?\*\//g, '');
if (/\.ytp-(?:next|prev|play|pause|mute|volume|settings|fullscreen|progress-bar)[a-z-]*\b/.test(cssWithoutComments)) {
  fail('youtube-cleanup.css must never hide player controls');
}
if (/ytd-rich-shelf-renderer(?!\[is-shorts\])/.test(cssWithoutComments)) {
  fail('youtube-cleanup.css must not use a blanket ytd-rich-shelf-renderer rule');
}
if (!ytCss.includes('Some selectors adapted from levelsio/superlevels (MIT).')) {
  fail('YouTube cleanup selectors must credit levelsio/superlevels (MIT)');
}
ok('YouTube cleanup stylesheet keyed off html attributes, required selectors present, player controls untouched');

// Settings model defaults and normalization (new v2.4 keys all off by default)
const settingsSrc = readFileSync(join(ext, 'lib', 'settings.js'), 'utf8');
if (!ytContent.includes('settings') || !/youtubeHideShorts/.test(settingsSrc)) fail('settings model missing YouTube cleanup keys');
const { DEFAULT_SETTINGS, AWAY_MODES, AWAY_DURATIONS, validCustomHours, awayMinutes } = await import(
  pathToFileURL(join(ext, 'lib', 'settings.js')).href
);
for (const key of ['youtubeHideShorts', 'youtubeHideHome', 'youtubeHideRelated', 'youtubeHideEndScreens']) {
  if (DEFAULT_SETTINGS[key] !== false) fail(`DEFAULT_SETTINGS.${key} must be false`);
}
if (DEFAULT_SETTINGS.awayMode !== 'off') fail('DEFAULT_SETTINGS.awayMode must be off');
if (DEFAULT_SETTINGS.awayDuration !== 30) fail('DEFAULT_SETTINGS.awayDuration must be 30');
if (DEFAULT_SETTINGS.awayCustomHours !== 1) fail('DEFAULT_SETTINGS.awayCustomHours must be 1');
if (DEFAULT_SETTINGS.identifyService !== null) fail('DEFAULT_SETTINGS.identifyService must be null');
if (JSON.stringify(AWAY_MODES) !== JSON.stringify(['off', 'away', 'timer'])) fail('AWAY_MODES contract');
if (JSON.stringify(AWAY_DURATIONS) !== JSON.stringify([15, 30, 60])) fail('AWAY_DURATIONS contract');
if (validCustomHours(0.5) !== true || validCustomHours(12) !== true || validCustomHours(1.5) !== true) {
  fail('validCustomHours must accept 0.5..12 in 0.5 steps');
}
for (const bad of [0, 0.25, 12.5, 1.3, NaN, Infinity, '1.25', null]) {
  if (validCustomHours(bad) !== false) fail(`validCustomHours must reject ${String(bad)}`);
}
if (awayMinutes({ awayDuration: 'custom', awayCustomHours: 1.5 }) !== 90) fail('awayMinutes custom conversion');
if (awayMinutes({ awayDuration: 15 }) !== 15) fail('awayMinutes preset conversion');
// registry: built-in providers plus optional extra-providers.js entries
const extraProviders = await import(pathToFileURL(join(ext, 'lib', 'extra-providers.js')).href);
if (!Array.isArray(extraProviders.default)) fail('lib/extra-providers.js must export an array');
const { PROVIDERS, getProvider } = await import(pathToFileURL(join(ext, 'lib', 'providers.js')).href);
if (!Array.isArray(PROVIDERS) || PROVIDERS.length < 1) fail('provider registry must contain at least the built-in provider');
for (const provider of PROVIDERS) {
  if (typeof provider?.id !== 'string' || !provider.id) fail('provider missing id');
  if (typeof provider?.label !== 'string' || !provider.label) fail(`provider ${provider?.id}: missing label`);
  if (typeof provider?.help !== 'string' || !provider.help) fail(`provider ${provider?.id}: missing help`);
  if (typeof provider?.needsKey !== 'boolean') fail(`provider ${provider?.id}: needsKey must be boolean`);
  if (typeof provider?.recognize !== 'function') fail(`provider ${provider?.id}: missing recognize(samples)`);
}
if (getProvider(null) !== null || getProvider('missing-provider') !== null) fail('unknown services must not resolve');
else ok(`provider registry valid (${PROVIDERS.map((provider) => provider.id).join(', ')})`);

// normalize via the public load/save API against a tiny storage mock
const mockStore = { settings: undefined, auddKey: undefined };
globalThis.chrome = {
  storage: {
    local: {
      async get(keys) {
        if (typeof keys === 'string') return { [keys]: mockStore[keys] };
        if (Array.isArray(keys)) {
          return Object.fromEntries(keys.map((key) => [key, mockStore[key]]));
        }
        return { settings: mockStore.settings };
      },
      async set(obj) {
        for (const [key, value] of Object.entries(obj)) mockStore[key] = value;
      },
    },
  },
};
const settingsMod = await import(pathToFileURL(join(ext, 'lib', 'settings.js')).href);
const cleanDefaults = await settingsMod.saveSettings({});
for (const key of Object.keys(DEFAULT_SETTINGS)) {
  if (cleanDefaults[key] !== DEFAULT_SETTINGS[key]) fail(`saveSettings({}) default mismatch for ${key}`);
}
const rejected = await settingsMod.saveSettings({
  youtubeHideShorts: 'yes',
  youtubeHideHome: 1,
  awayMode: 'sometimes',
  awayDuration: 42,
  awayCustomHours: 13,
});
for (const key of ['youtubeHideShorts', 'youtubeHideHome', 'youtubeHideRelated', 'youtubeHideEndScreens']) {
  if (rejected[key] !== false) fail(`saveSettings invalid boolean fallback for ${key}`);
}
if (rejected.awayMode !== 'off') fail('saveSettings invalid awayMode fallback');
if (rejected.awayDuration !== 30) fail('saveSettings invalid awayDuration fallback');
if (rejected.awayCustomHours !== 1) fail('saveSettings invalid awayCustomHours fallback');
const accepted = await settingsMod.saveSettings({
  youtubeHideShorts: true,
  youtubeHideRelated: true,
  awayMode: 'timer',
  awayDuration: 'custom',
  awayCustomHours: 1.5,
});
if (accepted.youtubeHideShorts !== true || accepted.youtubeHideRelated !== true) fail('saveSettings keeps valid booleans');
if (accepted.awayMode !== 'timer' || accepted.awayDuration !== 'custom' || accepted.awayCustomHours !== 1.5) {
  fail('saveSettings keeps valid away values');
}
const loaded = await settingsMod.loadSettings();
if (JSON.stringify(loaded) !== JSON.stringify(accepted)) fail('loadSettings returns the normalized saved settings');
{
  const unknownService = await settingsMod.saveSettings({ identifyService: 'missing-provider' });
  if (unknownService.identifyService !== null) fail('unknown identifyService must normalize to null');
  const keyless = PROVIDERS.find((provider) => !provider.needsKey);
  if (keyless) {
    const chosen = await settingsMod.saveSettings({ identifyService: keyless.id });
    if (chosen.identifyService !== keyless.id) fail(`available keyless service ${keyless.id} must stay selected`);
  }
  const keyed = PROVIDERS.find((provider) => provider.needsKey);
  if (keyed) {
    const missing = await settingsMod.saveSettings({ identifyService: keyed.id });
    if (missing.identifyService !== null) fail(`unavailable keyed service ${keyed.id} must normalize to null`);
    mockStore[keyed.keyStorageKey ?? 'auddKey'] = 'check-key';
    const present = await settingsMod.saveSettings({ identifyService: keyed.id });
    if (present.identifyService !== keyed.id) fail(`keyed service ${keyed.id} must stay selected when its key is present`);
    const reloaded = await settingsMod.loadSettings();
    if (reloaded.identifyService !== keyed.id) fail(`loadSettings must keep ${keyed.id} with its key present`);
    mockStore[keyed.keyStorageKey ?? 'auddKey'] = undefined;
    const removed = await settingsMod.loadSettings();
    if (removed.identifyService !== null) fail(`unavailable stored ${keyed.id} must normalize to null`);
  }
  ok('identifyService normalizes unknown/unavailable values to null');
}
delete globalThis.chrome;
ok('settings defaults (all v2.4 cleanup switches off, away mode off) and normalization validated');

// 5. injected functions are self-contained (no module-scope references that
//    would break after toString serialization) + the deliberately-inlined
//    copies stay identical
const pageSrc = readFileSync(join(ext, 'lib', 'page.js'), 'utf8');
const adapterSrc = readFileSync(join(ext, 'lib', 'adapters.js'), 'utf8');
const managerSrc = readFileSync(join(ext, 'lib', 'manager.js'), 'utf8');
const loopSrc = readFileSync(join(ext, 'lib', 'loop.js'), 'utf8');

// module-scope declared names of a file: top-level (column-0) declarations
// and import bindings — the identifiers an injected function must never
// reference after Function.prototype.toString serialization
const moduleScopeNames = (src) => {
  const names = new Set();
  for (const m of src.matchAll(/^import\s(?:\{([^}]*)\}|\*\s+as\s+(\w+)|(\w+))\s+from/gm)) {
    for (const part of (m[1] ?? '').split(',')) {
      const n = part.trim().split(/\s+as\s+/).pop()?.trim();
      if (n) names.add(n);
    }
    if (m[2]) names.add(m[2]);
    if (m[3]) names.add(m[3]);
  }
  for (const m of src.matchAll(/^(?:export\s+)?(?:async\s+)?function\s+(\w+)/gm)) names.add(m[1]);
  for (const m of src.matchAll(/^(?:export\s+)?(?:const|let|class)\s+(\w+)/gm)) names.add(m[1]);
  return names;
};

// the body of a top-level function: from its declaration to the next
// column-0 declaration (nested declarations are indented and don't match)
const topLevelBody = (src, name) => {
  const start = src.indexOf(`function ${name}`);
  if (start === -1) return null;
  const rest = src.slice(start);
  const end = rest.slice(1).search(/\n(?:export\s+)?(?:async\s+)?(?:function|const|let|class)\s/);
  return end === -1 ? rest : rest.slice(0, end + 1);
};

const checkSelfContained = (file, src, fnNames) => {
  const moduleNames = moduleScopeNames(src);
  for (const fn of fnNames) {
    const body = topLevelBody(src, fn);
    if (!body) {
      fail(`${file}: injected function ${fn} not found`);
      continue;
    }
    // comments serialize harmlessly but mention sibling functions ("keep
    // this identical to pageProbe's checker") — scan code only
    const code = body.replace(/\/\*[\s\S]*?\*\//g, '').replace(/\/\/[^\n]*/g, '');
    // the function's own name may appear (recursion); anything else declared
    // at module scope must not
    for (const name of moduleNames) {
      if (name === fn) continue;
      if (new RegExp(`\\b${name}\\b`).test(code) && !new RegExp(`(?:function|const|let|var|class)\\s+${name}\\b`).test(code)) {
        fail(`${file}: ${fn} references module-scope ${name}`);
      }
    }
  }
};

const pageFns = [...pageSrc.matchAll(/export (?:async )?function (page\w+)/g)].map((m) => m[1]);
// adapter functions are injected too — derive them from the ADAPTERS literal
// (not a name pattern) so a new verb cannot ship unguarded
const adaptersBlock = adapterSrc.slice(adapterSrc.indexOf('const ADAPTERS'));
const adapterFns = [...adaptersBlock.matchAll(/^\s+(?:transport|syncPlayer|setMuted|readState):\s*(\w+),?$/gm)].map((m) => m[1]);
if (!pageFns.length) fail('no exported page functions found');
if (!adapterFns.length) fail('no adapter functions found in the ADAPTERS literal');
checkSelfContained('lib/page.js', pageSrc, pageFns);
checkSelfContained('lib/adapters.js', adapterSrc, [...new Set(adapterFns)]);
if (!/export function installSpeedManager\(/.test(managerSrc)) {
  fail('lib/manager.js must export installSpeedManager');
} else {
  checkSelfContained('lib/manager.js', managerSrc, ['installSpeedManager']);
}
if (!/export function installLoopGuard\(/.test(loopSrc)) {
  fail('lib/loop.js must export installLoopGuard');
} else {
  checkSelfContained('lib/loop.js', loopSrc, ['installLoopGuard']);
}

// drift guard: the media-collection walk and the site-button checker are
// deliberately inlined into every injected function ("keep them identical" —
// lib/page.js header). Strip comments, collapse whitespace, compare.
const stripNorm = (s) => s.replace(/\/\/[^\n]*/g, '').replace(/\s+/g, ' ').trim();
const innerOf = (block) => {
  const start = block.indexOf('{');
  const end = block.lastIndexOf('}');
  return stripNorm(block.slice(start + 1, end));
};
const pageIifes = [...pageSrc.matchAll(/const \w+ = (?:\w+ \? \w+ : )?\(\(\) => \{[\s\S]*?\}\)\(\);/g)].map((m) => m[0]);
const standardCopies = [];
let videoCopies = 0;
for (const block of pageIifes) {
  if (block.includes("'video, audio'")) standardCopies.push(innerOf(block));
  else if (block.includes("'video'")) videoCopies++;
  else fail('lib/page.js: unrecognized collection IIFE (neither video,audio nor video)');
}
if (standardCopies.length !== 10 || videoCopies !== 1) {
  fail(`lib/page.js: expected 10 standard + 1 video collection copies, found ${standardCopies.length} + ${videoCopies}`);
}
if (standardCopies.length && new Set(standardCopies).size !== 1) {
  const first = standardCopies[0];
  const diverged = pageFns.filter((_, i) => standardCopies[i] !== first);
  fail(`lib/page.js: the inlined media-collection copies have diverged in: ${diverged.join(', ')}`);
}
const mgrCollect = managerSrc.match(/const collect = \(\) => \{[\s\S]*?\n  \};/);
if (!mgrCollect) {
  fail('lib/manager.js: collect() not found for the drift guard');
} else {
  // The manager additionally registers each discovered open root with its one
  // existing MutationObserver. Strip only that side effect: collection identity
  // and nested-root traversal must still match every page.js copy exactly.
  const managerCollect = innerOf(mgrCollect[0]);
  const observation = 'observeRoot(root); ';
  if (!managerCollect.includes(observation)) {
    fail('lib/manager.js: collect() must register each discovered root');
  } else if (standardCopies.length && managerCollect.replace(observation, '') !== standardCopies[0]) {
    fail('lib/manager.js: collect() has diverged from lib/page.js collection copies');
  }
}
const siteButtonCopies = [...pageSrc.matchAll(/const siteButtonState = \(sel\) => \{[\s\S]*?\n  \};/g)].map((m) => innerOf(m[0]));
if (siteButtonCopies.length !== 2) {
  fail(`lib/page.js: expected siteButtonState in pageProbe and pagePing, found ${siteButtonCopies.length}`);
}
if (siteButtonCopies.length === 2 && siteButtonCopies[0] !== siteButtonCopies[1]) {
  fail('lib/page.js: the siteButtonState copies in pageProbe and pagePing have diverged');
}
ok(
  `page.js + adapters.js + manager.js + loop.js functions self-contained (${pageFns.length + new Set(adapterFns).size + 2} injected); collection copies in sync (10+1+1), siteButtonState in sync (2)`,
);

// One selector mapping and one serialized transport function drive every
// previous/next direction. Check the live module exports rather than trusting
// comments or copying the selectors into this test.
const { ADAPTERS, adapterFor } = await import(pathToFileURL(join(ext, 'lib', 'adapters.js')).href);
const transportBody = topLevelBody(adapterSrc, 'siteTransport') ?? '';
for (const [key, adapter] of Object.entries(ADAPTERS)) {
  const exposed = adapterFor(`https://${adapter.hosts[0]}/`);
  if (adapter.transport?.name !== 'siteTransport') fail(`${key}: adapter must use siteTransport`);
  if (!exposed || exposed.transport !== adapter.transport) fail(`${key}: adapterFor must expose the production transport`);
  if (exposed?.nextSel !== adapter.nextSel || exposed?.prevSel !== adapter.prevSel) {
    fail(`${key}: adapterFor selector mapping drifted from ADAPTERS`);
  }
  for (const selector of [adapter.nextSel, adapter.prevSel]) {
    if (selector && transportBody.includes(selector)) fail(`${key}: selector ${selector} leaked into siteTransport`);
  }
}
ok('adapter table drives all six selector mappings through the shared serialized transport');

// 6. message-type and storage-key contracts -----------------------------------
// The mcp-* message types and the storage keys are kept in sync across
// contexts by convention (a constants module cannot serve lib/manager.js — a
// serialized function — or offscreen.js — a plain script). This table turns
// the convention into a checked contract: every declared participant must
// reference the literal, and every literal in extension/ must be declared.
const extFiles = {
  'popup.js': readFileSync(join(ext, 'popup.js'), 'utf8'),
  'background.js': readFileSync(join(ext, 'background.js'), 'utf8'),
  'lib/page.js': pageSrc,
  'lib/adapters.js': adapterSrc,
  'lib/manager.js': managerSrc,
  'lib/loop.js': loopSrc,
  'lib/speed.js': readFileSync(join(ext, 'lib', 'speed.js'), 'utf8'),
  'lib/settings.js': readFileSync(join(ext, 'lib', 'settings.js'), 'utf8'),
  'lib/identify.js': readFileSync(join(ext, 'lib', 'identify.js'), 'utf8'),
  'offscreen.js': readFileSync(join(ext, 'offscreen.js'), 'utf8'),
  'content-youtube.js': ytContent,
};
const MESSAGE_CONTRACT = {
  'mcp-speed-report': { send: ['lib/manager.js'], receive: ['background.js'] },
  'mcp-speed-page': { send: ['popup.js'], receive: ['background.js'] },
  'mcp-speed-reset': { send: ['popup.js'], receive: ['background.js'] },
  'mcp-speed-sync': { send: ['popup.js'], receive: ['background.js'] },
  'mcp-speed-apply': { send: ['background.js'], receive: ['lib/manager.js'] },
  'mcp-speed-disconnect': { send: ['background.js'], receive: ['lib/manager.js'] },
  'mcp-loop-check': { send: ['background.js'], receive: ['lib/loop.js'] },
  'mcp-boost-start': { send: ['popup.js'], receive: ['background.js'] },
  'mcp-boost-mute': { send: ['popup.js'], receive: ['background.js'] },
  'mcp-boost-gain': { send: ['popup.js'], receive: ['background.js'] },
  'mcp-boost-stop': { send: ['popup.js'], receive: ['background.js'] },
  'mcp-boost-result': { send: ['offscreen.js'], receive: ['background.js', 'popup.js'] },
  'mcp-boost-ended': { send: ['offscreen.js'], receive: ['background.js'] },
  'mcp-boost-offscreen-start': { send: ['background.js'], receive: ['offscreen.js'] },
  'mcp-boost-offscreen-gain': { send: ['background.js'], receive: ['offscreen.js'] },
  'mcp-boost-offscreen-muted': { send: ['background.js'], receive: ['offscreen.js'] },
  'mcp-boost-offscreen-stop': { send: ['background.js'], receive: ['offscreen.js'] },
  'mcp-identify-offscreen-start': { send: ['background.js'], receive: ['offscreen.js'] },
  'mcp-identify-offscreen-stop': { send: ['background.js'], receive: ['offscreen.js'] },
  'mcp-identify-offscreen-stop-all': { send: ['background.js'], receive: ['offscreen.js'] },
  'mcp-identify-offscreen-muted': { send: ['background.js'], receive: ['offscreen.js'] },
  'mcp-identify-pcm': { send: ['offscreen.js'], receive: ['background.js'] },
  'mcp-identify-result': { send: ['offscreen.js'], receive: ['background.js'] },
  'mcp-identify-ended': { send: ['offscreen.js'], receive: ['background.js'] },
  'mcp-identify-start': { send: ['popup.js'], receive: ['background.js'] },
  'mcp-identify-cancel': { send: ['popup.js'], receive: ['background.js'] },
  'mcp-identify-history-delete': { send: ['popup.js'], receive: ['background.js'] },
  'mcp-identify-history-note': { send: ['popup.js'], receive: ['background.js'] },
  'mcp-identify-history-clear': { send: ['popup.js'], receive: ['background.js'] },
  'mcp-away-cancel': { send: ['popup.js'], receive: ['background.js'] },
  'mcp-away-dismiss': { send: ['popup.js'], receive: ['background.js'] },
};
const messageSides = {};
for (const [type, sides] of Object.entries(MESSAGE_CONTRACT)) {
  for (const f of sides.send) {
    if (!extFiles[f].includes(`'${type}'`)) fail(`message ${type}: declared sender ${f} does not reference it`);
    (messageSides[f] ??= new Set()).add(type);
  }
  for (const f of sides.receive) {
    if (!extFiles[f].includes(`'${type}'`)) fail(`message ${type}: declared receiver ${f} does not reference it`);
    (messageSides[f] ??= new Set()).add(type);
  }
}
// Scan code, not prose: comments mention keys and message types, and
// getElementById('settings') is a DOM id, not the storage key.
const codeOnly = (s) =>
  s.replace(/\/\*[\s\S]*?\*\//g, '').replace(/\/\/[^\n]*/g, '').replace(/getElementById\('([^']*)'\)/g, "getElementById('')");
for (const [f, src] of Object.entries(extFiles)) {
  const code = codeOnly(src);
  for (const m of code.matchAll(/'(mcp-[a-z-]+)'/g)) {
    // 'mcp-speed-'/'mcp-boost-' style literals are ROUTING PREFIXES
    // (startsWith checks), not message types
    if (m[1].endsWith('-')) continue;
    if (!MESSAGE_CONTRACT[m[1]]) fail(`${f}: undeclared message type '${m[1]}'`);
    else if (!messageSides[f]?.has(m[1])) {
      fail(`${f}: unexpected use of '${m[1]}' — add ${f} to its contract entry`);
    }
  }
}
const STORAGE_KEYS = {
  local: {
    speed: ['lib/speed.js'],
    settings: ['lib/settings.js', 'popup.js', 'content-youtube.js'],
    songHistory: ['lib/identify.js'],
    auddKey: ['lib/identify.js'],
    identifyStatus: ['lib/identify.js'],
    awayState: ['background.js', 'popup.js'],
  },
  session: {
    speedOverrides: ['background.js', 'lib/speed.js', 'popup.js'],
    speedRevs: ['background.js'],
    speedCommitted: ['background.js'],
    speedFrameDocs: ['background.js'],
    speedManaged: ['background.js'],
    boosts: ['background.js', 'popup.js'],
    recent: ['background.js', 'popup.js'],
    target: ['background.js', 'popup.js'],
    identify: ['lib/identify.js'],
    identifyShortcutAt: ['lib/identify.js'],
  },
};
const declaredKeys = new Map(); // 'key' -> Set(files)
for (const [area, keys] of Object.entries(STORAGE_KEYS)) {
  for (const [key, files] of Object.entries(keys)) {
    for (const f of files) {
      if (!extFiles[f].includes(`'${key}'`)) fail(`storage ${area}.${key}: declared user ${f} does not reference it`);
      if (!declaredKeys.has(key)) declaredKeys.set(key, new Set());
      declaredKeys.get(key).add(f);
    }
  }
}
for (const [f, src] of Object.entries(extFiles)) {
  const code = codeOnly(src);
  for (const m of code.matchAll(/'([a-zA-Z][a-zA-Z0-9]*)'/g)) {
    if (declaredKeys.has(m[1]) && !declaredKeys.get(m[1]).has(f)) {
      fail(`${f}: unexpected use of storage key '${m[1]}' — add ${f} to its contract entry`);
    }
  }
}
ok(`message-type contract checked (${Object.keys(MESSAGE_CONTRACT).length} types) and storage-key contract checked (${declaredKeys.size} keys)`);

// 7. branch-local provider tests: scripts/extra-*-test.mjs
const extraTests = readdirSync(join(root, 'scripts'))
  .filter((name) => /^extra-.*-test\.mjs$/.test(name))
  .sort();
for (const name of extraTests) {
  const r = spawnSync(process.execPath, [join(root, 'scripts', name)], { stdio: 'inherit' });
  if (r.status !== 0) fail(`scripts/${name} failed`);
  else ok(`scripts/${name} passed`);
}

if (failures) {
  console.error(`\n${failures} check(s) failed`);
  process.exit(1);
}
console.log('\nall checks passed');
