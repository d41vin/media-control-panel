// Service worker. While the popup is closed this worker owns three jobs, all
// event-driven with no polling:
//
//   1. the toolbar badge (playing-tab count),
//   2. the speed policy: global speed + per-page overrides, and the lifecycle
//      of the page-level managers that enforce them (lib/manager.js),
//   3. boost capture: the popup's click arrives here as a message (user
//      gestures propagate through extension messaging), this worker obtains
//      the tabCapture stream id — the docs-blessed consumer path is
//      service-worker -> offscreen document — and keeps the truthful boost
//      state. Boost commands and offscreen-targeted commands use DIFFERENT
//      message types, so a broadcast can never start two capture attempts
//      with one stream id.
//
// It wakes for tab events, storage changes and extension messages, does
// cheap early-exit work, and sleeps 30 s later like any MV3 worker. The
// architectural trade-offs versus v2.0, both event-driven and self-cleaning:
// while a speed policy is active, injected page managers keep listeners alive
// inside media tabs; while a boost is active, the offscreen audio document
// exists. Neither runs at factory defaults.
//
// Console convention: MCPDBG-prefixed output is the only sanctioned console
// output (the test harness prints it); every other failure path swallows
// with an explanatory comment.

import { pagePause, pageProbe, pageToggle } from './lib/page.js';
import { adapterFor } from './lib/adapters.js';
import { installSpeedManager } from './lib/manager.js';
import { awayMinutes, loadSettings, saveSettings } from './lib/settings.js';
import { getProvider, providerKey, recognize } from './lib/providers.js';
import {
  HISTORY_KEY,
  IDENTIFY_ATTEMPTS,
  IDENTIFY_KEY,
  SHORTCUT_KEY,
  addHistoryEntry,
  hasAudibleSamples,
  setHistoryNote,
} from './lib/identify.js';
import {
  BOOST_ERROR_CLEAR_MS,
  BOOST_MAX,
  BOOST_MIN,
  BOOST_START_TIMEOUT_MS,
  SPEED_DEFAULT,
  clampSpeed,
  loadGlobalSpeed,
  loadOverrides,
  writeOverrides,
} from './lib/speed.js';

// --- badge ---------------------------------------------------------------------

let lastCount = -1;
let badgeEnabled = true;
/** Shortcut result feedback: shown for 4 s before the playing count returns. */
let shortcutBadge = null;
const SHORTCUT_BADGE_MS = 4000;

async function updateBadge() {
  try {
    if ([...identifyRuns.values()].some((r) => !r.settled)) {
      // identification owns the badge while it listens, even with the count off
      lastCount = -1; // force the playing count to be re-written afterwards
      await chrome.action.setBadgeText({ text: '…' });
      return;
    }
    if (shortcutBadge) {
      lastCount = -1;
      await chrome.action.setBadgeText({ text: shortcutBadge.text });
      return;
    }
    if (!badgeEnabled) {
      // the badge is off: no query, just clear once
      if (lastCount !== 0) {
        lastCount = 0;
        await chrome.action.setBadgeText({ text: '' });
      }
      return;
    }
    const n = (await chrome.tabs.query({ audible: true })).length;
    if (n !== lastCount) {
      lastCount = n;
      await chrome.action.setBadgeText({ text: n ? String(n) : '' });
    }
  } catch {
    // extension context shutting down
  }
}

function clearShortcutBadge() {
  if (shortcutBadge?.timer) clearTimeout(shortcutBadge.timer);
  shortcutBadge = null;
}

function showShortcutBadge(text) {
  clearShortcutBadge();
  const mark = { text, timer: undefined };
  mark.timer = setTimeout(() => {
    if (shortcutBadge !== mark) return;
    shortcutBadge = null;
    lastCount = -1;
    void updateBadge();
  }, SHORTCUT_BADGE_MS);
  shortcutBadge = mark;
  lastCount = -1;
}

// Tabs that played recently stay listed (paused, resumable) the next time the
// popup opens — the behavior Chrome's media panel has. Recorded on the same
// audible events the badge already consumes: no extra wakes.
const RECENT_MAX = 8;
let recentEnabled = true;

// The recent list is read-modify-write from unsynchronized events (audible
// flips, tab removals): two tabs going audible in the same tick would both
// read the same base list and the second write would drop the first tab.
// One promise chain serializes every mutation.
let recentChain = Promise.resolve();
function mutateRecent(fn) {
  const run = recentChain.then(fn);
  recentChain = run.catch(() => {});
  return run;
}

async function noteRecent(tabId) {
  if (!recentEnabled) return;
  await mutateRecent(async () => {
    try {
      const { recent } = await chrome.storage.session.get('recent');
      const next = [tabId, ...((recent ?? []).filter((id) => id !== tabId))].slice(0, RECENT_MAX);
      await chrome.storage.session.set({ recent: next });
    } catch {
      // storage unavailable; the popup just won't show paused media
    }
  });
}

async function pruneRecent(tabId) {
  await mutateRecent(async () => {
    try {
      const { recent } = await chrome.storage.session.get('recent');
      if (Array.isArray(recent) && recent.includes(tabId)) {
        await chrome.storage.session.set({ recent: recent.filter((id) => id !== tabId) });
      }
    } catch {
      // nothing to do
    }
  });
}

// Settings live in storage.local; the sleeping worker wakes on the change,
// re-reads them once, and corrects the badge immediately. Turning the recent
// list off also wipes what was already recorded.
async function refreshSettings() {
  const s = await loadSettings();
  const badgeChanged = s.badge !== badgeEnabled;
  badgeEnabled = s.badge;
  recentEnabled = s.recentTabs;
  identifyService = s.identifyService;
  if (!s.recentTabs) void chrome.storage.session.remove('recent').catch(() => {});
  if (badgeChanged) void updateBadge();
  await queueAway(() => applyAwaySettings(s));
}

// --- away timer ---------------------------------------------------------------------
//
// The popup writes settings directly; this worker owns the countdown and the
// single alarm. The countdown state lives under storage.local 'awayState' so a
// suspended worker (and the open popup) can always read the same truth:
//   awayState = { countdown: { mode: 'timer'|'away', endsAt } | null, notice }
// No setTimeout is used for scheduling. A browser startup clears any saved
// countdown (and turns the time-mode setting back off, since that mode is one
// chosen countdown), while the "When I'm away" preference stays armed.

const AWAY_ALARM = 'away-pause';
const IDLE_DETECTION_SECONDS = 60;

let awayMode = 'off';
let awayDuration = 30;
let awayCustomHours = 1;
let awaySettingsLoaded = false;
let awayState = { countdown: null, notice: false };
let awayStateReady = null;
let settingsReady = null;
let awayChain = Promise.resolve();

function normalizeAwayState(raw) {
  const src = raw && typeof raw === 'object' ? raw : {};
  const c = src.countdown;
  const countdown =
    c &&
    typeof c === 'object' &&
    (c.mode === 'timer' || c.mode === 'away') &&
    typeof c.endsAt === 'number' &&
    Number.isFinite(c.endsAt)
      ? { mode: c.mode, endsAt: c.endsAt }
      : null;
  return { countdown, notice: src.notice === true };
}

function ensureAwayState() {
  if (!awayStateReady) {
    awayStateReady = (async () => {
      try {
        const stored = (await chrome.storage.local.get('awayState')).awayState;
        awayState = normalizeAwayState(stored);
      } catch {
        awayState = { countdown: null, notice: false };
      }
    })().catch(() => {
      awayStateReady = null; // retry on the next event
    });
  }
  return awayStateReady;
}

async function writeAwayState() {
  try {
    await chrome.storage.local.set({ awayState });
  } catch {
    // storage unavailable: in-memory state still governs this worker life
  }
}

function queueAway(fn) {
  const run = awayChain.then(async () => {
    await ensureAwayState();
    return fn();
  });
  awayChain = run.catch(() => {});
  return run;
}

function ensureSettingsLoaded() {
  if (!settingsReady) {
    settingsReady = refreshSettings().catch(() => {
      settingsReady = null; // retry on the next event
    });
  }
  return settingsReady;
}

async function clearAwayAlarm() {
  try {
    await chrome.alarms.clear(AWAY_ALARM);
  } catch {
    // alarms unavailable: nothing to clear
  }
}

async function setAwayAlarm(endsAt) {
  try {
    await chrome.alarms.create(AWAY_ALARM, { when: endsAt });
  } catch {
    // alarms unavailable: the stored countdown still reflects intent
  }
}

async function clearAwayCountdown() {
  await clearAwayAlarm();
  if (awayState.countdown) {
    awayState = { ...awayState, countdown: null };
    await writeAwayState();
  }
}

async function startAwayCountdown(mode, delayMs) {
  const endsAt = Date.now() + Math.max(0, delayMs);
  awayState = { countdown: { mode, endsAt }, notice: false };
  await writeAwayState();
  await setAwayAlarm(endsAt);
}

async function setAwayIdleInterval() {
  try {
    await chrome.idle.setDetectionInterval(IDLE_DETECTION_SECONDS);
  } catch {
    // idle unavailable: nothing to configure
  }
}

async function applyAwaySettings(s) {
  const first = !awaySettingsLoaded;
  const prev = { mode: awayMode, duration: awayDuration, custom: awayCustomHours };
  awayMode = s.awayMode;
  awayDuration = s.awayDuration;
  awayCustomHours = s.awayCustomHours;
  awaySettingsLoaded = true;
  const modeChanged = !first && prev.mode !== awayMode;
  const durationChanged =
    !first && (prev.duration !== awayDuration || prev.custom !== awayCustomHours);
  const effectiveMs = awayMinutes(s) * 60000;
  const countdown = awayState.countdown;

  if (awayMode === 'off') {
    if (countdown) await clearAwayCountdown();
    else if (first) await clearAwayAlarm();
    return;
  }

  if (awayMode === 'away') {
    if (countdown?.mode === 'timer' || (modeChanged && prev.mode === 'timer')) {
      await clearAwayCountdown();
    } else if (countdown && durationChanged) {
      // a new duration restarts a running away countdown from now
      await startAwayCountdown(
        'away',
        Math.max(0, effectiveMs - IDLE_DETECTION_SECONDS * 1000),
      );
      await setAwayIdleInterval();
      return;
    } else if (countdown && first) {
      // worker restart while an away countdown was already running: re-arm the
      // same end time (not a stale past time, which startup clears) rather
      // than extending or clearing it
      if (countdown.endsAt > Date.now()) await setAwayAlarm(countdown.endsAt);
    }
    await setAwayIdleInterval();
    return;
  }

  // awayMode === 'timer'
  if (countdown?.mode === 'away' || modeChanged || durationChanged || !countdown) {
    await startAwayCountdown('timer', effectiveMs);
  } else if (first) {
    if (countdown.endsAt > Date.now()) await setAwayAlarm(countdown.endsAt);
  }
}

async function pauseAndNoticeAway() {
  await clearAwayCountdown();
  await pauseAllTabs();
  awayState = { ...awayState, notice: true };
  await writeAwayState();
}

async function handleIdleState(state) {
  await ensureSettingsLoaded();
  await queueAway(async () => {
    if (awayMode !== 'away') return;
    if (state === 'locked') {
      await pauseAndNoticeAway();
      return;
    }
    if (state === 'idle') {
      const restMs = Math.max(
        0,
        awayMinutes({ awayDuration, awayCustomHours }) * 60000 - IDLE_DETECTION_SECONDS * 1000,
      );
      await startAwayCountdown('away', restMs);
      return;
    }
    if (state === 'active') await clearAwayCountdown();
  });
}

async function handleAwayAlarm() {
  await ensureSettingsLoaded();
  await queueAway(async () => {
    const countdown = awayState.countdown;
    if (!countdown) return; // stale alarm
    if (
      (countdown.mode === 'timer' && awayMode !== 'timer') ||
      (countdown.mode === 'away' && awayMode !== 'away')
    ) {
      await clearAwayCountdown();
      return;
    }
    awayState = { ...awayState, countdown: null };
    await writeAwayState();
    await clearAwayAlarm();
    await pauseAllTabs();
    if (countdown.mode === 'away') {
      awayState = { ...awayState, notice: true };
      await writeAwayState();
    } else {
      const s = await loadSettings();
      if (s.awayMode === 'timer') {
        awayMode = 'off';
        await saveSettings({ ...s, awayMode: 'off' });
      }
    }
  });
}

async function handleAwayCancel() {
  await queueAway(async () => {
    const hadCountdown = !!awayState.countdown;
    await clearAwayCountdown();
    if (hadCountdown && awayMode === 'timer') {
      const s = await loadSettings();
      if (s.awayMode === 'timer') {
        awayMode = 'off';
        await saveSettings({ ...s, awayMode: 'off' });
      }
    }
  });
}

async function handleAwayDismiss() {
  await queueAway(async () => {
    if (!awayState.notice) return;
    awayState = { ...awayState, notice: false };
    await writeAwayState();
  });
}

// A browser startup never resumes a stale countdown: clear the alarm/state and
// turn the one-shot time mode back off. The persistent away-mode preference
// stays set for the next idle period.
async function handleBrowserStartup() {
  await queueAway(async () => {
    await clearAwayAlarm();
    if (awayState.countdown) {
      awayState = { ...awayState, countdown: null };
      await writeAwayState();
    }
    const s = await loadSettings();
    if (s.awayMode === 'timer') {
      awayMode = 'off';
      await saveSettings({ ...s, awayMode: 'off' });
    }
  });
}

// --- speed policy -----------------------------------------------------------------
//
// State ownership: global speed = storage.local ('speed'); page overrides =
// storage.session ('speedOverrides', keyed to tab + committed page URL). Both
// are cached here for cheap synchronous checks; storage stays the truth and
// storage events keep the caches fresh.
//
// Ordering is structural, not timed: each tab has a session-persisted revision
// (`speedRevs`). Override set/clear and every replacement top-level document
// advance it exactly once, even when navigation has no override to clear;
// ordinary global fan-out does not. Applies/reports carry that tab's revision,
// so queued global applies can still honor native choices (ARCHITECTURE.md R1-R7).

let globalSpeed = SPEED_DEFAULT;
let overrides = {}; // tabId -> { url, rate, at }
// Per-tab revision: an override set/clear advances it. Every replacement
// top-level document advances it once even without an override; navigation
// override deletion joins that increment. Tab removal clears an override under
// the same rule, then removes revision bookkeeping. Global fan-out does NOT
// bump: same-rev queued applies re-read live state so a native choice is still
// honored. Applies/reports carry the tab's rev (ARCHITECTURE.md R1/R7).
let tabRevs = {}; // tabId -> int
// The tab's last COMMITTED top-level document, as webNavigation.onCommitted
// reports it: a unique documentId (Chrome 106+, min version 116 here) plus
// the URL. Overrides are scoped to the document identity — a hard reload of
// the same URL produces a NEW documentId and clears the override, while a
// same-document SPA transition (pushState, hash change) keeps it.
let committedDocs = {}; // tabId -> { url, documentId }
// Committed documents for NON-TOP frames, per tab and frame. The manager is
// injected into every frame, and each frame has its own documentId — a report
// from a current iframe document must be accepted, while a report from a
// replaced frame document must not. Top-level identity stays the basis for
// page-override scope; this map only validates report provenance.
let frameDocs = {}; // tabId -> { [frameId]: { url, documentId } }

function near(a, b) {
  return Math.abs(a - b) < 1e-6;
}

/** Persist a detached revision-map snapshot for restart recovery. */
async function writeTabRevs() {
  const speedRevs = structuredClone(tabRevs);
  try {
    await chrome.storage.session.set({ speedRevs });
  } catch {
    // storage unavailable: the monotonic in-memory map governs this worker
  }
}

/** This tab's policy mutated: anything in flight under the old rev is stale. */
function bumpTabRev(tabId) {
  tabRevs[tabId] = (tabRevs[tabId] ?? 0) + 1;
  return writeTabRevs();
}

function revOf(tabId) {
  return tabRevs[tabId] ?? 0;
}

/** The committed document entry for a tab (or null when none is known). */
function committedDocOf(tabId) {
  return committedDocs[tabId] ?? null;
}

/** The committed document entry for one frame (top frame included). */
function committedFrameDocOf(tabId, frameId) {
  if (frameId === 0) return committedDocs[tabId] ?? null;
  return frameDocs[tabId]?.[frameId] ?? null;
}

/**
 * Does the tab's override still belong to the tab's current committed
 * document? Compared by documentId when both sides know it (the reliable
 * signal — a same-URL reload changes it); URL comparison is the fallback
 * for entries recorded before a commit event was seen.
 */
function overrideIsCurrent(tabId) {
  const ov = overrides[tabId];
  if (!ov) return true;
  const doc = committedDocs[tabId];
  if (!doc) return true;
  if (ov.documentId && doc.documentId) return ov.documentId === doc.documentId;
  if (ov.url && doc.url) return ov.url === doc.url;
  return true;
}

// Load-once per worker life: the worker is the sole writer of these maps,
// and re-reading own (possibly slower) writes would regress newer in-memory
// state — the exact hazard the storage.onChanged comments forbid. Storage
// remains the restart-recovery source (a fresh worker loads it here).
let speedStateLoaded = false;
async function refreshSpeedState() {
  if (speedStateLoaded) return;
  // One session read (not four round trips) plus the two local stores.
  const [g, o, session] = await Promise.all([
    loadGlobalSpeed(),
    loadOverrides(),
    chrome.storage.session
      .get(['speedManaged', 'speedRevs', 'speedCommitted', 'speedFrameDocs'])
      .catch(() => ({})),
  ]);
  globalSpeed = g;
  overrides = o && typeof o === 'object' ? o : {};
  managedTabs = new Set(
    Array.isArray(session.speedManaged) ? session.speedManaged.filter((n) => typeof n === 'number') : [],
  );
  tabRevs = session.speedRevs && typeof session.speedRevs === 'object' ? session.speedRevs : {};
  committedDocs = session.speedCommitted && typeof session.speedCommitted === 'object' ? session.speedCommitted : {};
  frameDocs = session.speedFrameDocs && typeof session.speedFrameDocs === 'object' ? session.speedFrameDocs : {};
  speedStateLoaded = true;
}

// The worker's event listeners fire before the async startup IIFE below has
// finished loading the policy. A tab event racing that load used to see the
// factory defaults (global 1.00×, no overrides) and answer with a disconnect
// — then nothing re-synced it. Every enforcement decision awaits this gate,
// so a newly opened tab always sees the stored global speed, not a default.
let speedStateReady = null;
function ensureSpeedState() {
  if (!speedStateReady) {
    speedStateReady = refreshSpeedState().catch(() => {
      speedStateReady = null; // retry on the next event
    });
  }
  return speedStateReady;
}

// One mutation chain owns command/report/reset/navigation memory changes AND
// their persistence. speedOverrides/speedRevs are whole shared maps, so the
// chain is global rather than per-tab: per-tab chains could still overwrite
// each other's snapshots. Injection/fan-out stays on the independent
// queueSpeedSync chain below; no mutation ever waits on that chain while it
// holds this one, and queued syncs can therefore safely request a mutation.
let speedMutationChain = Promise.resolve();
function queueSpeedMutation(fn) {
  const run = speedMutationChain.then(async () => {
    await ensureSpeedState();
    return fn();
  });
  speedMutationChain = run.catch(() => {});
  return run;
}

async function persistCommitted() {
  const speedCommitted = structuredClone(committedDocs);
  const speedFrameDocs = structuredClone(frameDocs);
  try {
    await chrome.storage.session.set({ speedCommitted, speedFrameDocs });
  } catch {
    // storage unavailable: the in-memory map still governs this worker life
  }
}

/**
 * Tabs with an installed page manager (session-scoped mirror). Candidate
 * detection (audible ∪ muted ∪ recent ∪ pinned) can miss a tab we already
 * manage — its media paused and the recent list moved on — and a global-speed
 * change or reset must still reach every previously managed tab. Over-
 * inclusion is harmless (a disconnect to a tab without a manager no-ops).
 */
let managedTabs = new Set();

async function persistManagedTabs() {
  try {
    await chrome.storage.session.set({ speedManaged: [...managedTabs] });
  } catch {
    // storage unavailable: the in-memory set still governs this worker life
  }
}

function noteManaged(tabId) {
  if (!managedTabs.has(tabId)) {
    managedTabs.add(tabId);
    void persistManagedTabs();
  }
}

function noteUnmanaged(tabId) {
  if (managedTabs.delete(tabId)) void persistManagedTabs();
}

/** A policy needs enforcing anywhere → managers may exist in pages. */
function enforcementNeeded() {
  return Math.abs(globalSpeed - 1) > 1e-9 || Object.keys(overrides).length > 0;
}

function effectiveRate(tabId) {
  const ov = overrides[tabId];
  return ov ? ov.rate : globalSpeed;
}

async function safeTabUrl(tabId) {
  try {
    return (await chrome.tabs.get(tabId))?.url ?? null;
  } catch {
    return null; // tab gone
  }
}

async function sendToTab(tabId, msg) {
  try {
    await chrome.tabs.sendMessage(tabId, msg);
  } catch {
    // no manager in that tab yet, or the tab is gone — both fine
  }
}

// Raw mutation body: callers own queueSpeedMutation. Keeping queue acquisition
// out of this helper lets navigation compose its one revision bump + override
// deletion without recursively joining the mutation chain.
async function clearOverride(tabId, resync = true, invalidate = true) {
  if (overrides[tabId]) {
    delete overrides[tabId];
    // the override is gone — reports written under it must not resurrect it.
    // Committed navigation owns one document-scoped invalidation for both the
    // global-only and override-clearing paths, so it suppresses this bump.
    const revWrite = invalidate ? bumpTabRev(tabId) : null;
    await Promise.all([revWrite, writeOverrides(overrides)]);
  }
  if (!enforcementNeeded()) {
    // the policy just lifted: EVERY previously managed tab must tear its
    // manager down (ARCHITECTURE.md: "Disconnected everywhere when no policy
    // remains") — a lingering manager keeps stamping media and adopting
    // page rates as overrides, and the stamped defaultPlaybackRate survives
    // the policy lift. Sends are direct, never queued: callers include the
    // queued sync itself, and queueSpeedSync from inside a queued run would
    // deadlock the chain. A disconnect to a tab without a manager no-ops.
    const targets = await speedSyncTargets();
    for (const tid of targets) {
      await sendToTab(tid, { type: 'mcp-speed-disconnect' });
      noteUnmanaged(tid);
    }
    return;
  }
  // resync is retained for signature compatibility: the callers re-apply
  // the policy themselves via syncSpeedTab when enforcement is still needed
  void resync;
}

/**
 * Subframe commit: install/update the manager in THAT frame only — the other
 * frames' managers are current, and a whole-tab sync per subframe commit is
 * O(frames²) during page load (a watch page with ~15 subframe commits would
 * issue ~15 all-frames injections that are redundant after the first). A
 * missed frame self-heals on the next whole-tab sync (top-level commits,
 * status complete, url changes, global-speed fan-out).
 */
async function syncSpeedFrame(tabId, frameId, pageUrl) {
  return queueSpeedSync(() => rawSyncSpeedFrame(tabId, frameId, pageUrl));
}

async function rawSyncSpeedFrame(tabId, frameId, pageUrl) {
  await ensureSpeedState();
  if (!enforcementNeeded()) return;
  // Read policy only after this frame reaches the shared sync queue. A rate
  // captured at event time could otherwise install after a newer global/page
  // choice and overwrite it.
  const rate = effectiveRate(tabId);
  try {
    await chrome.scripting.executeScript({
      target: { tabId, frameIds: [frameId] },
      func: installSpeedManager,
      args: [{ rate, adoptForeign: true, rev: revOf(tabId) }],
    });
    noteManaged(tabId);
  } catch (e) {
    const msg = String(e?.message ?? e);
    if (!/Cannot access contents|No tab with id|Frame with ID|cannot be scripted/.test(msg)) {
      // We are already inside queueSpeedSync: schedule, never await, the
      // whole-tab fallback or the queue would wait on its own tail forever.
      void syncSpeedTab(tabId, pageUrl);
    }
  }
}

/**
 * Make one tab's speed policy real: reconcile a stale-URL override, then
 * inject/update the page manager with the effective rate — or disconnect it
 * when no policy applies. Idempotent; safe to call on every relevant event.
 *
 * adoptForeign: false marks a per-page COMMAND (the popup just set this
 * tab's rate) — the manager then overwrites pre-existing foreign rates
 * instead of adopting them, so the fresh user choice cannot be undone by a
 * stale install-time report.
 */
async function syncSpeedTab(tabId, pageUrl, adoptForeign = true) {
  return queueSpeedSync(() => rawSyncSpeedTab(tabId, pageUrl, adoptForeign));
}

// Speed syncs are serialized and read live state at run time: two rapid
// global-speed changes must never land out of order — a stale apply would
// drag a page back to an older rate and fight the newer choice.
let speedSyncChain = Promise.resolve();
function queueSpeedSync(fn) {
  const run = speedSyncChain.then(fn);
  speedSyncChain = run.catch(() => {});
  return run;
}

async function rawSyncSpeedTab(tabId, pageUrl, adoptForeign = true) {
  await ensureSpeedState(); // never decide policy from unloaded defaults
  const url = pageUrl ?? (await safeTabUrl(tabId));
  if (url === null) {
    await queueSpeedMutation(() => clearOverride(tabId, false));
    noteUnmanaged(tabId);
    return;
  }
  // an override belongs to the tab's COMMITTED document — it never follows a
  // navigation, even to a URL that looks similar; a same-document (SPA) URL
  // change is not a committed navigation, so it leaves the override alone
  if (overrides[tabId] && !overrideIsCurrent(tabId)) {
    await queueSpeedMutation(async () => {
      // Revalidate after joining the chain: navigation or a command may have
      // replaced the override while this sync was waiting to mutate.
      if (overrides[tabId] && !overrideIsCurrent(tabId)) {
        await clearOverride(tabId, false);
      }
    });
  }
  if (!enforcementNeeded()) {
    await sendToTab(tabId, { type: 'mcp-speed-disconnect' });
    noteUnmanaged(tabId);
    return;
  }
  // executeScript fails intermittently on busy tabs (frame not ready, tab
  // mid-navigation). A swallowed failure strands the manager on a stale
  // expectation with nothing left to re-trigger the sync, so retry once —
  // but not for permanently-uninjectable pages (chrome://, extension pages),
  // where a retry is pure noise. The policy is RE-READ per attempt: a reset
  // or last-override clear can land inside the retry sleep, and a stale rate
  // with a fresh rev would install a ghost manager resurrecting the choice
  // the user just reset.
  let appliedRate = null;
  for (let attempt = 0; attempt < 2; attempt++) {
    if (!enforcementNeeded()) {
      await sendToTab(tabId, { type: 'mcp-speed-disconnect' });
      noteUnmanaged(tabId);
      return;
    }
    const rate = effectiveRate(tabId);
    try {
      // all frames: media can live in embeds; installSpeedManager is idempotent
      await chrome.scripting.executeScript({
        target: { tabId, allFrames: true },
        func: installSpeedManager,
        args: [{ rate, adoptForeign, rev: revOf(tabId) }],
      });
      appliedRate = rate;
      break;
    } catch (e) {
      const msg = String(e?.message ?? e);
      if (attempt === 0 && !/Cannot access contents|No tab with id|Frame with ID|cannot be scripted/.test(msg)) {
        console.warn('MCPDBG speed inject retry:', msg.slice(0, 120));
        await new Promise((r) => setTimeout(r, 150));
        continue;
      }
      return; // uninjectable tab (chrome://, discarded) — nothing to manage
    }
  }
  if (appliedRate === null) return; // no attempt succeeded — nothing to apply
  noteManaged(tabId);
  // frames that already had a manager learn the new expectation by message
  await sendToTab(tabId, { type: 'mcp-speed-apply', rate: appliedRate, rev: revOf(tabId) });
  // hosts with a known private player API (YouTube's first-party player) get
  // one MAIN-world sync so their own UI follows the enforced rate: element
  // truth → player API → site UI. Feature-detected and compare-only, so a
  // settled player sees zero writes; if the player clamps (its rate menu),
  // the element holds the clamped value and the ratechange report adopts the
  // actual rate (R5) — the display follows reality, not the request.
  const adapter = adapterFor(url);
  if (adapter?.syncPlayer) {
    try {
      await chrome.scripting.executeScript({
        target: { tabId, allFrames: true },
        world: 'MAIN',
        func: adapter.syncPlayer,
      });
    } catch {
      // uninjectable/discarded tab: element-level enforcement already ran
    }
  }
}

/**
 * Tabs a speed sync must reach while enforcement is active.
 *
 * The global-speed promise covers media in EXISTING tabs, and candidate
 * detection (audible/muted/recent/pinned) cannot see a silent page whose
 * media has not played yet — so every open, injectable tab is included.
 * Managers are idempotent, and this whole fan-out only ever runs while a
 * policy is active; at factory defaults nothing is injected or polled.
 * Previously managed tabs stay in the set even when non-injectable, so a
 * lifted policy still disconnects them.
 */
async function speedSyncTargets() {
  const [all, stored] = await Promise.all([
    chrome.tabs.query({}).catch(() => []),
    chrome.storage.session.get(['recent', 'target']).catch(() => ({})),
  ]);
  const ids = new Set(managedTabs);
  for (const t of all) {
    if (typeof t.id !== 'number') continue;
    if (managedTabs.has(t.id) || /^(https?|file):/i.test(t.url ?? '')) ids.add(t.id);
  }
  // recent/pinned entries keep tabs reachable in the moment after a restart
  // before their URL is populated
  if (Array.isArray(stored.recent)) {
    for (const id of stored.recent) if (typeof id === 'number') ids.add(id);
  }
  if (typeof stored.target === 'number') ids.add(stored.target);
  return [...ids];
}

async function syncSpeedEverywhereBody() {
  // every previously managed tab must hear the change even when it is not
  // injectable any more — otherwise a manager survives with a stale
  // expectation
  const targets = await speedSyncTargets();
  if (!enforcementNeeded()) {
    await Promise.all(
      targets.map(async (tabId) => {
        await sendToTab(tabId, { type: 'mcp-speed-disconnect' });
        noteUnmanaged(tabId);
      }),
    );
    return;
  }
  // tabs don't interact: one batch runs them concurrently while the chain
  // still serializes batch-vs-batch (R6) — per-tab applies are rev-guarded,
  // so within-batch parallelism cannot land applies out of order
  await Promise.all(targets.map((tabId) => rawSyncSpeedTab(tabId)));
}

// Rapid global-speed changes queue one full fan-out each whose intermediate
// passes are immediately superseded (every per-tab sync re-reads live state,
// so only the last matters): one settled rate → one pass. A change arriving
// while a pass is queued/running marks the pass dirty; exactly one follow-up
// pass converges every tab to the newest rate.
let speedFanoutDirty = false;
let fanoutPassActive = false;
function requestSpeedEverywhere() {
  if (fanoutPassActive) {
    speedFanoutDirty = true;
    return;
  }
  return queueSpeedSync(runSpeedEverywherePass);
}

async function runSpeedEverywherePass() {
  fanoutPassActive = true;
  try {
    await syncSpeedEverywhereBody();
    while (speedFanoutDirty) {
      speedFanoutDirty = false;
      await syncSpeedEverywhereBody();
    }
  } finally {
    fanoutPassActive = false;
  }
}

// --- boost capture -------------------------------------------------------------------
//
// Message flow (fix for the double-start bug: popup-facing and offscreen-
// facing commands use DIFFERENT types, and only this worker calls the
// capture API):
//
//   popup click (user gesture — gestures propagate through extension
//   messaging) -> 'mcp-boost-start' -> THIS WORKER ensures the offscreen
//   consumer exists -> calls tabCapture.getMediaStreamId({targetTabId})
//   [the docs-blessed service-worker -> offscreen consumer path] -> forwards
//   'mcp-boost-offscreen-start'. Preparing the consumer BEFORE obtaining the
//   short-lived, single-use ID leaves no slow setup between fetch and forwarding.
//   Offscreen commands have a different type, so the popup broadcast cannot
//   start a second attempt with the same ID.
//
// Per-tab startup serialization: while a tab's start is in flight, further
// starts for that tab are dropped (their desired gain re-applied on success),
// so exactly one capture attempt consumes the one-time stream id.
//
// Truthful state lives in storage.session ('boosts': { [tabId]: { gain, state } })
// and converges from every direction: capture failure, hung starts (12 s),
// stream end, tab close, and a missing offscreen document — nothing survives
// a browser restart pretending capture was restored.
//
// Boost is deliberately a TAB setting, not a document setting: Chrome's
// tabCapture stream continues across navigations within the tab, so a boost
// started on a tab keeps running through SPA video changes, reloads and even
// a navigation to another origin. It ends only on an explicit reset to 100 %
// (mcp-boost-stop), the tab closing, or the stream ending on its own.

let boosts = {}; // tabId -> { gain, state: 'pending' | 'active' | 'error', error? }
const boostStartsInFlight = new Set(); // tabIds with a capture start pending
const pendingDesiredGain = new Map(); // tabId -> gain requested mid-start
// Per-tab capture REQUEST ID. Every async start stage re-checks ownership and
// every result carries it. Reset/stop (including tab close, timeout or failure)
// cancels that request: a late stream/result cannot resurrect it or tear down a
// replacement. Navigation is deliberately NOT cancellation; pending startup
// continues because capture belongs to the tab, not its document.
let boostReqSeq = 0;
const boostReqs = new Map(); // tabId -> request id of the current request

// Boost handlers must never act on the module default (empty) map: the
// offscreen document outlives worker sleeps, so boost messages wake a COLD
// worker whose persisted state has not loaded yet (refreshBoosts runs late
// in the startup IIFE). Every boost decision awaits this gate, exactly like
// the speed policy's ensureSpeedState — a cold mcp-boost-ended/stop/gain
// would otherwise persist the empty map over other tabs' entries and close
// the shared offscreen document out from under a live pipeline.
let boostStateReady = null;
function ensureBoostState() {
  if (!boostStateReady) {
    boostStateReady = refreshBoosts().catch(() => {
      boostStateReady = null; // retry on the next event
    });
  }
  return boostStateReady;
}

async function refreshBoosts() {
  try {
    const { boosts: b } = await chrome.storage.session.get('boosts');
    boosts = b && typeof b === 'object' ? b : {};
  } catch {
    boosts = {};
  }
}

async function writeBoosts() {
  try {
    await chrome.storage.session.set({ boosts });
  } catch {
    // storage unavailable; the offscreen pipeline still owns the real state
  }
}

function releaseBoostStart(tabId) {
  boostStartsInFlight.delete(tabId);
  pendingDesiredGain.delete(tabId);
}

// End-to-end startup deadline per tab, armed when the request begins — it
// covers offscreen creation, the stream-id fetch, forwarding, getUserMedia
// and graph setup, not merely the tail of the flow.
const boostTimers = new Map(); // tabId -> timeout handle

function clearBoostTimer(tabId) {
  const t = boostTimers.get(tabId);
  if (t !== undefined) {
    clearTimeout(t);
    boostTimers.delete(tabId);
  }
}

function armBoostTimeout(tabId, reqId) {
  clearBoostTimer(tabId);
  const t = setTimeout(() => {
    boostTimers.delete(tabId);
    expireBoostRequest(tabId, reqId);
  }, BOOST_START_TIMEOUT_MS);
  boostTimers.set(tabId, t);
}

/**
 * The startup deadline fired: invalidate the request, tell the offscreen
 * document to drop whatever it may already be doing for that request (the
 * id scopes the stop so a restarted request is untouched), converge the
 * state to a truthful error and release the document when idle.
 */
function expireBoostRequest(tabId, reqId) {
  if (boostReqs.get(tabId) !== reqId) return; // already superseded/cancelled
  boostReqs.delete(tabId);
  releaseBoostStart(tabId);
  void chrome.runtime.sendMessage({ type: 'mcp-boost-offscreen-stop', tabId, reqId }).catch(() => {});
  if (boosts[tabId]?.state === 'pending') {
    boosts[tabId] = { ...boosts[tabId], gain: clampGainPct(boosts[tabId].gain), state: 'error', error: 'Capture did not start' };
    void writeBoosts().then(() => withOffscreenGate(closeOffscreenIfIdle));
    clearBoostErrorLater(tabId);
  }
}

/**
 * Terminate one tab's own capture request with an error. The request must
 * still own the tab — a cancelled or superseded request never touches state.
 * The stop sent to the offscreen document carries the failed request's id,
 * so a request started afterwards cannot be torn down by it.
 */
function failBoostStart(tabId, reqId, error) {
  if (boostReqs.get(tabId) !== reqId) return;
  clearBoostTimer(tabId);
  boostReqs.delete(tabId);
  releaseBoostStart(tabId);
  void chrome.runtime.sendMessage({ type: 'mcp-boost-offscreen-stop', tabId, reqId }).catch(() => {});
  if (boosts[tabId]?.state === 'pending') {
    boosts[tabId] = { ...boosts[tabId], gain: clampGainPct(boosts[tabId].gain), state: 'error', error };
    void writeBoosts().then(() => withOffscreenGate(closeOffscreenIfIdle));
    clearBoostErrorLater(tabId);
  }
}

function clampGainPct(pct) {
  const n = Number(pct);
  if (!Number.isFinite(n)) return BOOST_MIN;
  return Math.min(BOOST_MAX, Math.max(BOOST_MIN, Math.round(n)));
}

// Serialize offscreen document create/close so a start racing an idle-close
// cannot drop the start message.
let offscreenGate = Promise.resolve();
function withOffscreenGate(fn) {
  const run = offscreenGate.then(fn);
  offscreenGate = run.catch(() => {});
  return run;
}

async function ensureOffscreen() {
  const contexts = await chrome.runtime.getContexts({ contextTypes: ['OFFSCREEN_DOCUMENT'] });
  if (contexts.length) return;
  await chrome.offscreen.createDocument({
    url: 'offscreen.html',
    // USER_MEDIA is the documented reason for documents interacting with
    // media streams (getUserMedia) and sets NO lifetime limit; AUDIO_PLAYBACK
    // would let Chrome close the document after 30 s without audio — which
    // would silently kill the pipeline while a boosted tab is merely paused.
    reasons: ['USER_MEDIA'],
    justification:
      'Audio processing: tab volume boost (local Web Audio gain) and song identification (a short in-memory PCM tap; only a short audio clip is sent to the identification service you choose).',
  });
}

async function closeOffscreenIfIdle() {
  // error entries are not pipelines: only a pending start, an active chain or
  // a running identification keeps the document alive
  const busy = Object.values(boosts).some((b) => b && b.state !== 'error') || identifyRuns.size > 0;
  if (busy) return;
  try {
    const contexts = await chrome.runtime.getContexts({ contextTypes: ['OFFSCREEN_DOCUMENT'] });
    if (contexts.length) await chrome.offscreen.closeDocument();
  } catch {
    // already closed or shutting down
  }
}

/**
 * Lifecycle reconciliation, called at worker start and on popup open.
 *
 * - If the session claims boosts but no offscreen document exists, the
 *   pipeline is gone (browser closed it, crash, extension update) — the
 *   state must tell the truth.
 * - On a WORKER RESTART (startup = true) no capture request can be in
 *   flight, so a 'pending' entry is orphaned by definition: it is converged
 *   to a truthful error instead of staying stuck forever. (On a popup-open
 *   sync the in-memory request maps still know the difference, so live
 *   startups are left alone.)
 *
 * Lazy — no polling.
 */
async function reconcileBoosts(startup = false) {
  let live = true;
  try {
    const contexts = await chrome.runtime.getContexts({ contextTypes: ['OFFSCREEN_DOCUMENT'] });
    live = contexts.length > 0;
  } catch {
    return; // cannot tell — do not lie in either direction
  }
  let changed = false;
  if (startup) {
    for (const [id, b] of Object.entries(boosts)) {
      if (b && b.state === 'pending') {
        boosts[id] = { ...b, gain: clampGainPct(b.gain), state: 'error', error: 'Capture did not start' };
        changed = true;
        clearBoostErrorLater(Number(id));
      }
    }
  }
  if (!live && Object.keys(boosts).some((id) => boosts[id]?.state !== 'error')) {
    boostStartsInFlight.clear();
    pendingDesiredGain.clear();
    boostReqs.clear();
    for (const t of boostTimers.values()) clearTimeout(t);
    boostTimers.clear();
    boosts = {};
    changed = true;
  }
  if (changed) {
    await writeBoosts();
    void withOffscreenGate(closeOffscreenIfIdle);
  }
  // re-assert each live pipeline's tab mute: the worker may have restarted
  // between a mute change and this reconciliation
  for (const [id, b] of Object.entries(boosts)) {
    if (b?.state === 'active') void syncBoostMute(Number(id));
  }
}

/** Stop one tab's boost from the worker side (explicit reset, tab removal). */
async function stopBoostForTab(tabId) {
  // cancelling the request id aborts every pending step of an in-flight
  // start (stream-id fetch, offscreen forward, in-flight getUserMedia); the
  // id travels with the stop so a DELAYED stop from an older request can
  // never tear down a newer, restarted pipeline
  await ensureBoostState(); // a cold worker must load persisted state first
  clearBoostTimer(tabId);
  const reqId = boostReqs.get(tabId);
  boostReqs.delete(tabId);
  releaseBoostStart(tabId);
  // deliver the pipeline stop BEFORE the state clears: a caller (or a fast
  // restart) that observes the cleared state must never race a trailing stop
  await chrome.runtime.sendMessage({ type: 'mcp-boost-offscreen-stop', tabId, reqId }).catch(() => {});
  if (boosts[tabId]) {
    delete boosts[tabId];
    await writeBoosts();
  }
  await withOffscreenGate(closeOffscreenIfIdle);
}

function clearBoostErrorLater(tabId) {
  setTimeout(() => {
    if (boosts[tabId]?.state === 'error') {
      delete boosts[tabId];
      void writeBoosts().then(() => withOffscreenGate(closeOffscreenIfIdle));
    }
  }, BOOST_ERROR_CLEAR_MS);
}

/**
 * Mirror the browser's tab-mute state into a boosted tab's offscreen chain.
 * tabCapture taps the tab's audio, and Chrome can revert a tab mute while the
 * tab is captured (the mute icon flips back within a fraction of a second).
 * A mute made through the popup is therefore marked explicit and survives
 * that revert; browser-driven changes sync only while no explicit mute owns
 * the tab. At 0 gain the boost is silent, and the user's gain is restored on
 * unmute. Harmless where Chrome already mutes the captured stream.
 */
function sendBoostMute(tabId, muted) {
  return chrome.runtime
    .sendMessage({ type: 'mcp-boost-offscreen-muted', tabId, muted: muted === true })
    .catch(() => {});
}

async function syncBoostMute(tabId) {
  const seq = boosts[tabId]?.muteSeq ?? 0;
  if (!boosts[tabId]) return;
  let tabMuted = false;
  try {
    tabMuted = !!(await chrome.tabs.get(tabId))?.mutedInfo?.muted;
  } catch {
    return; // tab gone; tab removal owns the cleanup
  }
  // Re-read after the await: an explicit popup mute may have landed meanwhile
  // (muteSeq advanced) and must win over this older browser event.
  const state = boosts[tabId];
  if (!state || (state.muteSeq ?? 0) !== seq) return;
  // Browser mute is one-way into the chain: Chrome reverts tab mutes on
  // captured tabs, so a browser unmute must never clear a mute the user chose.
  if (tabMuted && state.mutedExplicit !== true && state.muted !== true) {
    boosts[tabId] = { ...state, muted: true };
    await writeBoosts();
  }
  await sendBoostMute(tabId, boosts[tabId]?.muted === true);
}

// --- song identification -----------------------------------------------------------
//
// State ownership:
//   - the in-memory run (this worker) owns capture and the service call;
//   - storage.session 'identify' mirrors it for the popup, which may close at
//     any moment, so reopening shows progress or the result;
//   - storage.local 'songHistory' is the durable result list (newest first,
//     1000 max, deduped per tab+song within 10 minutes);
//   - the chosen provider's key lives under its own storage.local key (never
//     logged, exported or committed) and 'identifyStatus' holds the last
//     service outcome.
//
// Capture is current-tab only (the activeTab rule of boost B1). A boosted tab's
// existing chain stream is tapped instead of requesting a second capture.
// Boost always wins: starting one cancels an identification and waits for its
// tracks to be released first. Providers declare their own attempt schedule;
// AudD uses one attempt only because it charges per request.

const identifyRuns = new Map(); // tabId -> run
let identifyReqSeq = 0;
let identifyService = null; // settings mirror (refreshSettings)
let latestShortcutRun = null; // only its outcome paints the feedback badge

let identifyMirror = {}; // storage.session 'identify' as this worker last wrote it
let identifyMirrorChain = Promise.resolve();
let identifyStateReady = null;

/**
 * Load the session mirror once per worker life. A fresh worker owns no runs,
 * so anything still marked listening/matching is stale by definition and
 * converges to an honest interrupted result.
 */
function ensureIdentifyState() {
  if (!identifyStateReady) {
    identifyStateReady = (async () => {
      try {
        const { identify } = await chrome.storage.session.get(IDENTIFY_KEY);
        identifyMirror = identify && typeof identify === 'object' ? identify : {};
      } catch {
        identifyMirror = {};
      }
      let changed = false;
      for (const [id, entry] of Object.entries(identifyMirror)) {
        if (entry && (entry.state === 'listening' || entry.state === 'matching')) {
          identifyMirror[id] = {
            ...entry,
            state: 'interrupted',
            error: 'Identification was interrupted',
            updatedAt: Date.now(),
          };
          changed = true;
        }
      }
      if (changed) await chrome.storage.session.set({ identify: identifyMirror }).catch(() => {});
    })().catch(() => {
      identifyStateReady = null; // retry on the next event
    });
  }
  return identifyStateReady;
}

function queueIdentifyMirror(fn) {
  const next = identifyMirrorChain.then(async () => {
    await ensureIdentifyState();
    identifyMirror = fn({ ...identifyMirror }) ?? identifyMirror;
    try {
      await chrome.storage.session.set({ identify: identifyMirror });
    } catch {
      // storage unavailable: the popup misses progress this worker life
    }
  });
  identifyMirrorChain = next.catch(() => {});
  return next;
}

function mirrorRun(run) {
  const targetSec = run.attempts.at(-1);
  const entry = {
    reqId: run.reqId,
    state: run.phase,
    capturedSec: Math.min(targetSec, Math.floor(run.total / 16000)),
    targetSec,
    service: run.service,
    tabTitle: run.tabTitle,
    sourceUrl: run.sourceUrl,
    startedAt: run.startedAt,
    updatedAt: Date.now(),
  };
  if (run.match) entry.match = run.match;
  if (run.error) entry.error = run.error;
  if (run.errorDetails) entry.errorDetails = run.errorDetails;
  return queueIdentifyMirror((map) => {
    map[run.tabId] = entry;
    return map;
  });
}

function identifySamples(run) {
  const out = new Int16Array(run.total);
  let at = 0;
  for (const chunk of run.chunks) {
    out.set(chunk, at);
    at += chunk.length;
  }
  return out;
}

// History is read-modify-write from unsynchronized runs: one chain serializes
// every mutation, exactly like the recent-tabs list.
let historyChain = Promise.resolve();
function mutateHistory(fn) {
  const next = historyChain.then(async () => {
    let current = [];
    try {
      current = (await chrome.storage.local.get(HISTORY_KEY))[HISTORY_KEY] ?? [];
    } catch {
      // storage unavailable: nothing durable to update
    }
    const result = fn(Array.isArray(current) ? current : []);
    if (result === undefined) return;
    try {
      await chrome.storage.local.set({ [HISTORY_KEY]: result });
    } catch {
      // storage unavailable: the result is still shown from session state
    }
  });
  historyChain = next.catch(() => {});
  return next;
}

function attemptsForService(service) {
  const attempts = getProvider(service)?.attempts;
  return Array.isArray(attempts) && attempts.length ? attempts : IDENTIFY_ATTEMPTS;
}

async function loadProviderKey(provider) {
  const storageKey = providerKey(provider);
  if (!storageKey) return '';
  try {
    const stored = await chrome.storage.local.get(storageKey);
    const value = stored?.[storageKey];
    return typeof value === 'string' ? value.trim() : '';
  } catch {
    return '';
  }
}

/** The service id when it exists and its required key is present, else null. */
async function usableService(service) {
  const provider = getProvider(service);
  if (!provider) return null;
  if (provider.needsKey && !(await loadProviderKey(provider))) return null;
  return provider.id;
}

async function writeIdentifyStatus(status) {
  try {
    await chrome.storage.local.set({
      identifyStatus: {
        ok: status.ok !== false,
        service: status.service,
        kind: status.kind,
        title: status.title ?? null,
        artist: status.artist ?? null,
        error: status.error ?? null,
        at: Date.now(),
      },
    });
  } catch {
    // storage unavailable; the result still reaches the popup via session state
  }
}

/** The primary media element's position and rate, best effort (history metadata). */
async function identifyPosition(tabId) {
  try {
    const results = await chrome.scripting.executeScript({ target: { tabId, allFrames: true }, func: pageProbe });
    const frames = results.filter((r) => r.result?.elements?.length).map((r) => r.result);
    if (!frames.length) return null;
    const elements = frames.flatMap((f) => f.elements);
    const element = elements.find((e) => e.playing) ?? elements[0];
    if (!element || !Number.isFinite(element.currentTime)) return null;
    return {
      currentTime: element.currentTime,
      rate: Number.isFinite(element.rate) && element.rate > 0 ? element.rate : 1,
    };
  } catch {
    return null; // uninjectable tab: position is optional
  }
}

async function recordIdentifyMatch(run, match) {
  const atMatch = await identifyPosition(run.tabId);
  // The element kept playing while we listened: rewind the captured span
  // (in media time, so at the element's playback rate) to the identified moment.
  const capturedSec = run.total / 16000;
  const positionSec = atMatch
    ? Math.max(0, Math.round(atMatch.currentTime - capturedSec * atMatch.rate))
    : null;
  await mutateHistory((history) =>
    addHistoryEntry(history, {
      title: match.title,
      artist: match.artist,
      album: match.album,
      art: match.art,
      links: match.links ?? {},
      service: run.service,
      sourceUrl: run.sourceUrl,
      tabTitle: run.tabTitle,
      positionSec,
      at: Date.now(),
    }),
  );
}

function newIdentifyRun(tab, service) {
  const run = {
    tabId: tab.id,
    reqId: ++identifyReqSeq,
    service,
    attempts: attemptsForService(service),
    tabTitle: tab.title ?? '',
    sourceUrl: tab.url ?? '',
    startedAt: Date.now(),
    tabMuted: tab.mutedInfo?.muted === true,
    phase: 'listening',
    chunks: [],
    total: 0,
    attempt: 0,
    trying: false,
    settled: false,
    cancelled: false,
    match: null,
    error: null,
    errorDetails: null,
    lastMirrorSec: -1,
    timer: undefined,
    finished: null,
  };
  run.done = new Promise((resolve) => {
    run.settle = resolve;
  });
  return run;
}

function finishIdentifyRun(run, { phase, error = null, errorDetails = null, match = null } = {}) {
  if (run.settled) return;
  run.settled = true;
  run.phase = phase;
  if (error) run.error = error;
  if (errorDetails) run.errorDetails = errorDetails;
  if (match) run.match = match;
  if (run.timer !== undefined) clearTimeout(run.timer);
  run.settle();
}

async function showIdentifyingBadge() {
  lastCount = -1;
  await updateBadge();
}

async function driveIdentify(run, tab) {
  const attempts = run.attempts;
  const maxSec = attempts.at(-1);
  run.timer = setTimeout(
    () => finishIdentifyRun(run, { phase: 'capture-error', error: 'Capture timed out' }),
    (maxSec + 15) * 1000,
  );
  try {
    await ensureIdentifyState();
    await ensureBoostState(); // boosted tab? the in-memory map may be cold
    void mirrorRun(run);
    await showIdentifyingBadge();
    const provider = getProvider(run.service);
    if (!provider) {
      const details = 'No song-identification service is selected';
      void writeIdentifyStatus({ ok: false, service: run.service, kind: 'error', error: details });
      finishIdentifyRun(run, {
        phase: 'service-error',
        error: 'Service not responding',
        errorDetails: details,
      });
      return;
    }
    if (provider.needsKey && !(await loadProviderKey(provider))) {
      const details = `${provider.label} needs an API key (Settings → Song identification)`;
      void writeIdentifyStatus({ ok: false, service: provider.id, kind: 'error', error: details });
      finishIdentifyRun(run, {
        phase: 'service-error',
        error: 'Service not responding',
        errorDetails: details,
      });
      return;
    }
    await withOffscreenGate(ensureOffscreen);
    if (run.cancelled) return;
    const boosted = boosts[tab.id]?.state === 'active';
    if (boosted) {
      // tap the existing chain: no second capture, boost graph untouched
      await chrome.runtime.sendMessage({
        type: 'mcp-identify-offscreen-start',
        tabId: tab.id,
        reqId: run.reqId,
        boosted: true,
      });
    } else {
      // the popup click / shortcut invocation is the activeTab grant tabCapture needs
      const streamId = await chrome.tabCapture.getMediaStreamId({ targetTabId: tab.id });
      if (run.cancelled) return;
      await chrome.runtime.sendMessage({
        type: 'mcp-identify-offscreen-start',
        tabId: tab.id,
        reqId: run.reqId,
        streamId,
        boosted: false,
        muted: tab.mutedInfo?.muted === true,
      });
    }
    await run.done;
  } catch (e) {
    finishIdentifyRun(run, { phase: 'capture-error', error: String(e?.message ?? e) });
    await run.done;
  } finally {
    if (run.timer !== undefined) clearTimeout(run.timer);
    await chrome.runtime.sendMessage({ type: 'mcp-identify-offscreen-stop', tabId: run.tabId, reqId: run.reqId }).catch(() => {});
    await run.historyWrite?.catch(() => {});
    // the run must leave the map BEFORE the idle check, or the document it
    // was keeping alive could never be released
    if (identifyRuns.get(run.tabId) === run) identifyRuns.delete(run.tabId);
    await withOffscreenGate(closeOffscreenIfIdle);
    // Chrome can revert a tab mute while the tab is captured: put it back
    // unless a boost (which owns its own mute rules) took over the tab.
    if (run.tabMuted) {
      try {
        const cur = await chrome.tabs.get(run.tabId);
        if (cur?.mutedInfo?.muted === false && !boosts[run.tabId]) {
          await chrome.tabs.update(run.tabId, { muted: true });
        }
      } catch {
        // tab gone
      }
    }
    void mirrorRun(run);
    if (run.viaShortcut && latestShortcutRun === run) {
      showShortcutBadge(run.phase === 'matched' && run.match ? '✓' : '!');
    }
    await updateBadge();
  }
}

function startIdentifyRun(tab, service = identifyService, { viaShortcut = false } = {}) {
  if (!getProvider(service)) return null;
  const previous = identifyRuns.get(tab.id);
  if (previous) {
    previous.superseded = true;
    cancelIdentifyRun(tab.id);
  }
  clearShortcutBadge();
  const run = newIdentifyRun(tab, service);
  run.viaShortcut = viaShortcut;
  latestShortcutRun = viaShortcut ? run : null;
  identifyRuns.set(tab.id, run);
  run.finished = driveIdentify(run, tab);
  return run;
}

function cancelIdentifyRun(tabId) {
  const run = identifyRuns.get(tabId);
  if (!run) return null;
  run.cancelled = true;
  finishIdentifyRun(run, { phase: 'cancelled' });
  return run;
}

/** Boost wins: wait until the identification released its tracks/contexts. */
async function cancelIdentifyForBoost(tabId) {
  const run = cancelIdentifyRun(tabId);
  if (run?.finished) await run.finished.catch(() => {});
}

async function handleIdentifyPcm(msg) {
  const run = identifyRuns.get(msg.tabId);
  if (!run || run.reqId !== msg.reqId || run.settled) return; // a superseded tap owns nothing
  if (!Array.isArray(msg.samples) || !msg.samples.length) return;
  run.chunks.push(Int16Array.from(msg.samples));
  run.total += msg.samples.length;
  const sec = Math.floor(run.total / 16000);
  if (sec !== run.lastMirrorSec) {
    run.lastMirrorSec = sec;
    void mirrorRun(run);
  }
  maybeAttemptIdentify(run);
}

/**
 * Run the next staged attempt when enough audio has accumulated. Called on
 * every PCM block AND after an attempt settles: a fast burst can deliver the
 * whole 12 s before the first request finishes, and the later attempts must
 * still run over the same growing buffer.
 */
function maybeAttemptIdentify(run) {
  if (run.settled || run.trying) return;
  const attempts = run.attempts;
  const nextAt = attempts[run.attempt];
  if (nextAt === undefined || run.total < nextAt * 16000) return;
  run.trying = true;
  run.attempt++;
  run.phase = 'matching';
  void mirrorRun(run);
  void tryIdentifyMatch(run, attempts);
}

async function tryIdentifyMatch(run, attempts) {
  const samples = identifySamples(run);
  const isLast = run.attempt >= attempts.length;
  // silence is decided before any request: silence is "Nothing audible",
  // and no service is ever charged for it
  if (!hasAudibleSamples(samples)) {
    if (isLast) finishIdentifyRun(run, { phase: 'silent', error: 'Nothing audible' });
    else {
      run.phase = 'listening';
      run.trying = false;
      void mirrorRun(run);
      maybeAttemptIdentify(run);
    }
    return;
  }
  try {
    const provider = getProvider(run.service);
    if (!provider) throw new Error(`Unknown song-identification service: ${run.service ?? '(none)'}`);
    const key = provider.needsKey ? await loadProviderKey(provider) : '';
    if (provider.needsKey && !key) {
      throw new Error(`${provider.label} needs an API key (Settings → Song identification)`);
    }
    const match = await recognize(samples, provider.id, key);
    if (run.settled) return; // cancelled while the request was in flight
    if (match) {
      finishIdentifyRun(run, { phase: 'matched', match });
      run.historyWrite = recordIdentifyMatch(run, match);
      void writeIdentifyStatus({
        ok: true,
        service: run.service,
        kind: 'match',
        title: match.title ?? null,
        artist: match.artist ?? null,
      });
      return;
    }
    void writeIdentifyStatus({ ok: true, service: run.service, kind: 'none' });
    if (isLast) {
      finishIdentifyRun(run, { phase: 'none', error: 'No match' });
      return;
    }
    run.phase = 'listening';
    run.trying = false;
    void mirrorRun(run);
    maybeAttemptIdentify(run);
  } catch (e) {
    if (run.settled) return;
    const details = String(e?.message ?? e);
    void writeIdentifyStatus({ ok: false, service: run.service, kind: 'error', error: details });
    finishIdentifyRun(run, { phase: 'service-error', error: 'Service not responding', errorDetails: details });
  }
}

async function onIdentifyTabGone(tabId) {
  const run = cancelIdentifyRun(tabId);
  if (run?.finished) await run.finished.catch(() => {});
  await queueIdentifyMirror((map) => {
    delete map[tabId];
    return map;
  });
}

// --- extension messages ------------------------------------------------------------
//
// Senders: page managers (mcp-speed-report), the popup (speed + boost
// commands), and the offscreen document (boost results). Message objects are
// broadcast to every extension context; each context routes by type.

chrome.runtime.onMessage.addListener((msg, sender) => {
  if (!msg || typeof msg.type !== 'string' || !msg.type.startsWith('mcp-')) return;
  void routeMessage(msg, sender).catch(() => {});
});

async function routeMessage(msg, sender) {
  // policy commands and reports never race the startup state load
  if (msg.type.startsWith('mcp-speed-')) await ensureSpeedState();
  if (msg.type.startsWith('mcp-boost-')) await ensureBoostState();
  if (msg.type.startsWith('mcp-away-')) await ensureSettingsLoaded();
  switch (msg.type) {
    // --- from page managers --------------------------------------------------
    case 'mcp-speed-report': {
      await queueSpeedMutation(async () => {
        const tabId = sender.tab?.id;
        if (typeof tabId !== 'number' || !Number.isFinite(msg.rate)) return;
        // Validate at execution time, after earlier navigation/commands have
        // settled: arrival-time checks are not an ordered mutation history.
        // Global-speed changes still do NOT advance the tab rev (R1/R7).
        if (msg.rev !== revOf(tabId)) return;
        const frameId = typeof sender.frameId === 'number' ? sender.frameId : 0;
        const frameDoc = committedFrameDocOf(tabId, frameId);
        if (frameDoc?.documentId && sender.documentId && sender.documentId !== frameDoc.documentId) {
          return;
        }
        // The override belongs to the committed TOP-LEVEL document, whichever
        // frame reported the native change.
        const committed = committedDocOf(tabId);
        const url = committed?.url ?? sender.tab?.url ?? (await safeTabUrl(tabId));
        if (url === null) return;
        const rate = clampSpeed(msg.rate);
        if (near(rate, globalSpeed)) {
          // a native change landing exactly on the global rate is inheritance
          await clearOverride(tabId);
          if (enforcementNeeded()) {
            await sendToTab(tabId, { type: 'mcp-speed-apply', rate: globalSpeed, rev: revOf(tabId) });
          }
        } else {
          overrides[tabId] = {
            url,
            documentId: committed?.documentId ?? sender.documentId,
            rate,
            at: Date.now(),
          };
          const revWrite = bumpTabRev(tabId);
          await Promise.all([revWrite, writeOverrides(overrides)]);
          // apply, not re-injection: re-running adopt here could re-report the
          // other elements of a multi-rate page and churn the fresh override.
          // This direct send cannot recursively enter either queue.
          await sendToTab(tabId, { type: 'mcp-speed-apply', rate, rev: revOf(tabId) });
        }
      });
      return;
    }

    // --- from the popup --------------------------------------------------------
    case 'mcp-speed-page': {
      const { tabId, rate } = msg;
      if (typeof tabId !== 'number' || !Number.isFinite(rate)) return;
      let commandUrl = null;
      await queueSpeedMutation(async () => {
        const committed = committedDocOf(tabId);
        const url = committed?.url ?? (await safeTabUrl(tabId));
        if (url === null) return;
        overrides[tabId] = {
          url,
          documentId: committed?.documentId,
          rate: clampSpeed(rate),
          at: Date.now(),
        };
        const revWrite = bumpTabRev(tabId);
        await Promise.all([revWrite, writeOverrides(overrides)]);
        commandUrl = url;
      });
      if (commandUrl === null) return;
      // Only AFTER releasing the mutation chain do we join queueSpeedSync;
      // queued sync bodies may themselves need to clear a stale override.
      // adoptForeign:false makes this a command, not an adoption opportunity.
      await syncSpeedTab(tabId, commandUrl, false);
      return;
    }
    case 'mcp-speed-reset': {
      if (typeof msg.tabId !== 'number') return;
      await queueSpeedMutation(() => clearOverride(msg.tabId));
      // Same queue ownership as page commands: mutation+persistence settles
      // before enforcement joins the independent sync chain.
      // adoptForeign:false reaches paused media and rejects foreign revivals.
      if (enforcementNeeded()) await syncSpeedTab(msg.tabId, undefined, false);
      return;
    }
    case 'mcp-speed-sync': {
      // popup open (or install): reconcile every candidate tab once, and
      // check the boost pipeline's existence against the session truth
      await refreshSpeedState();
      await requestSpeedEverywhere();
      await reconcileBoosts();
      return;
    }

    // --- boost: popup -> this worker -> offscreen --------------------------------
    case 'mcp-boost-start': {
      const { tabId, gain } = msg;
      if (typeof tabId !== 'number') return;
      // boost wins over identification: cancel it and wait until its tracks
      // and contexts are released before the boost capture is requested
      await cancelIdentifyForBoost(tabId);
      if (boostStartsInFlight.has(tabId)) {
        // one capture attempt per tab at a time; remember what the user
        // asked for so the running attempt can end there
        pendingDesiredGain.set(tabId, clampGainPct(gain));
        return;
      }
      boostStartsInFlight.add(tabId);
      const reqId = ++boostReqSeq;
      boostReqs.set(tabId, reqId);
      // the chain starts silent when the tab is already browser-muted
      const tabMuted = !!(await chrome.tabs.get(tabId).catch(() => null))?.mutedInfo?.muted;
      boosts[tabId] = {
        gain: clampGainPct(gain),
        state: 'pending',
        muted: tabMuted,
        mutedExplicit: false,
      };
      await writeBoosts();
      // the deadline covers the WHOLE startup, from here to graph setup
      armBoostTimeout(tabId, reqId);
      try {
        // prepare the consumer BEFORE generating the stream id: the id is
        // single-use and expires after a few seconds, so no slow document
        // setup may sit between generating it and forwarding it
        await withOffscreenGate(async () => {
          if (boostReqs.get(tabId) !== reqId) return;
          await ensureOffscreen();
        });
        // ownership after offscreen creation — a stop during document setup
        // must abort before the one-time id is even requested
        if (boostReqs.get(tabId) !== reqId) return;
        let streamId;
        try {
          // the popup's click is the invocation; the gesture rides the message
          streamId = await chrome.tabCapture.getMediaStreamId({ targetTabId: tabId });
        } catch (e) {
          failBoostStart(tabId, reqId, String(e?.message ?? e));
          return;
        }
        if (boostReqs.get(tabId) !== reqId) {
          return; // cancelled while the stream id was being fetched
        }
        // offscreen-facing type: the offscreen document ignores everything
        // else, so the popup's original broadcast cannot double-start here
        await chrome.runtime
          .sendMessage({
            type: 'mcp-boost-offscreen-start',
            tabId,
            streamId,
            gain,
            reqId,
            muted: boosts[tabId]?.muted === true,
          })
          .catch(() => {});
      } catch (e) {
        failBoostStart(tabId, reqId, String(e?.message ?? e));
      }
      return;
    }
    case 'mcp-boost-mute': {
      const { tabId, muted } = msg;
      if (typeof tabId !== 'number') return;
      const target = muted === true;
      // A popup mute owns the tab until the popup unmutes it: Chrome can
      // revert the browser tab mute on a captured tab, and that revert must
      // not undo the user's choice.
      if (boosts[tabId]) {
        boosts[tabId] = {
          ...boosts[tabId],
          muted: target,
          mutedExplicit: target,
          // invalidates browser-event syncs that were already in flight
          muteSeq: (boosts[tabId].muteSeq ?? 0) + 1,
        };
        await writeBoosts();
      }
      await sendBoostMute(tabId, target);
      return;
    }
    case 'mcp-boost-gain': {
      const { tabId, gain } = msg;
      if (typeof tabId !== 'number') return;
      const g = clampGainPct(gain);
      if (boostStartsInFlight.has(tabId)) {
        // the capture attempt is still consuming its stream id; deliver the
        // user's latest choice once it lands
        pendingDesiredGain.set(tabId, g);
      } else {
        await chrome.runtime
          .sendMessage({ type: 'mcp-boost-offscreen-gain', tabId, gain: g })
          .catch(() => {});
      }
      if (boosts[tabId] && boosts[tabId].state !== 'error') {
        boosts[tabId] = { ...boosts[tabId], gain: g, state: boosts[tabId].state || 'active' };
        await writeBoosts();
      }
      return;
    }
    case 'mcp-boost-stop': {
      const { tabId } = msg;
      if (typeof tabId !== 'number') return;
      await stopBoostForTab(tabId);
      return;
    }

    // --- boost: from the offscreen document --------------------------------------
    case 'mcp-boost-result': {
      const { tabId, ok, gain, error, reqId } = msg;
      if (typeof tabId !== 'number') return;
      // the user's latest mid-startup gain choice, read BEFORE any release —
      // the successful capture must land exactly there
      const desired = pendingDesiredGain.get(tabId);
      if (boostReqs.get(tabId) !== reqId) {
        // a stale result for a cancelled or superseded request: it owns
        // nothing — never overwrite a newer gain, never resurrect a stop
        return;
      }
      const cur = boosts[tabId];
      if (!cur || cur.state !== 'pending') {
        // no live pending request even though the id matched — the boost was
        // stopped without a request change; release and move on
        boostReqs.delete(tabId);
        releaseBoostStart(tabId);
        return;
      }
      if (ok) {
        const applied = clampGainPct(gain);
        const finalGain = desired !== undefined ? desired : applied;
        clearBoostTimer(tabId);
        // the request id stays: it identifies the LIVE pipeline, so a later
        // stop carries it and cannot tear down a restarted pipeline
        releaseBoostStart(tabId);
        boosts[tabId] = { ...boosts[tabId], gain: finalGain, state: 'active' };
        await writeBoosts();
        if (finalGain !== applied) {
          // the pipeline was built at the start gain; move it to the user's
          // latest choice without restarting the capture
          await chrome.runtime
            .sendMessage({ type: 'mcp-boost-offscreen-gain', tabId, gain: finalGain })
            .catch(() => {});
        }
        // a browser mute may have changed while the chain did not exist yet
        void syncBoostMute(tabId);
      } else {
        clearBoostTimer(tabId);
        boostReqs.delete(tabId);
        releaseBoostStart(tabId);
        boosts[tabId] = {
          ...cur,
          gain: clampGainPct(cur.gain),
          state: 'error',
          error: String(error ?? 'Capture failed'),
        };
        await writeBoosts();
        // no pipeline exists for a failed capture: release the document
        void withOffscreenGate(closeOffscreenIfIdle);
        clearBoostErrorLater(tabId);
      }
      return;
    }
    case 'mcp-boost-ended': {
      // Only the chain's current request may end this tab's state. An old
      // notification can arrive after stop/restart or pipeline reuse; clearing
      // here without its owner would also close a document newer tabs need.
      if (typeof msg.tabId !== 'number') return;
      if (boostReqs.get(msg.tabId) !== msg.reqId) return;
      clearBoostTimer(msg.tabId);
      boostReqs.delete(msg.tabId);
      releaseBoostStart(msg.tabId);
      delete boosts[msg.tabId];
      await writeBoosts();
      await withOffscreenGate(closeOffscreenIfIdle);
      return;
    }

    // --- identification: from the offscreen document -----------------------------
    case 'mcp-identify-pcm':
      await handleIdentifyPcm(msg);
      return;
    case 'mcp-identify-result': {
      const run = identifyRuns.get(msg.tabId);
      if (!run || run.reqId !== msg.reqId) return;
      if (msg.ok === false) {
        finishIdentifyRun(run, { phase: 'capture-error', error: String(msg.error ?? 'Capture failed') });
      }
      return;
    }
    case 'mcp-identify-ended': {
      const run = identifyRuns.get(msg.tabId);
      if (run && run.reqId === msg.reqId) finishIdentifyRun(run, { phase: 'capture-error', error: 'Capture ended' });
      return;
    }

    // --- away timer: from the popup ------------------------------------------------
    case 'mcp-away-cancel': {
      await handleAwayCancel();
      return;
    }
    case 'mcp-away-dismiss': {
      await handleAwayDismiss();
      return;
    }

    // --- identification: from the popup ------------------------------------------
    case 'mcp-identify-start': {
      if (typeof msg.tabId !== 'number') return;
      const tab = await chrome.tabs.get(msg.tabId).catch(() => null);
      if (!tab || typeof tab.id !== 'number') return;
      // resolve settings and key presence fresh: never start a capture when no
      // usable service is selected (including an unavailable stored value)
      const fresh = await loadSettings();
      identifyService = fresh.identifyService;
      const requested = typeof msg.service === 'string' ? msg.service : identifyService;
      const service = await usableService(requested);
      if (!service) return;
      await ensureIdentifyState();
      startIdentifyRun(tab, service);
      return;
    }
    case 'mcp-identify-cancel': {
      if (typeof msg.tabId !== 'number') return;
      cancelIdentifyRun(msg.tabId);
      return;
    }
    case 'mcp-identify-history-delete': {
      if (typeof msg.id !== 'string') return;
      await mutateHistory((history) => history.filter((e) => e?.id !== msg.id));
      return;
    }
    case 'mcp-identify-history-note': {
      if (typeof msg.id !== 'string') return;
      const note = typeof msg.note === 'string' ? msg.note : '';
      await mutateHistory((history) => setHistoryNote(history, msg.id, note));
      return;
    }
    case 'mcp-identify-history-clear': {
      await mutateHistory(() => []);
      return;
    }
  }
}

// --- tab events -----------------------------------------------------------------

chrome.tabs.onUpdated.addListener((tabId, info) => {
  if (info.audible !== undefined) {
    void updateBadge();
    if (info.audible === true) void noteRecent(tabId);
  }
  // a boosted tab's browser mute must reach the offscreen chain (see
  // syncBoostMute); the boost state may not be loaded yet on a cold worker
  if (info.mutedInfo !== undefined) {
    void ensureBoostState().then(() => syncBoostMute(tabId));
    // a muting during identification silences its passthrough too (one-way:
    // Chrome's mute revert must never un-silence it)
    if (info.mutedInfo.muted === true && identifyRuns.has(tabId)) {
      void chrome.runtime
        .sendMessage({ type: 'mcp-identify-offscreen-muted', tabId, muted: true })
        .catch(() => {});
    }
  }
  // Boost is a tab-level setting: Chrome's tab capture continues across
  // navigations within the same tab, and the product promise is that a boost
  // started on this tab survives SPA transitions, reloads and cross-site
  // navigation until the user resets it or the tab closes. Navigation is
  // therefore NOT a reason to stop the pipeline here.
  // speed: media state, page identity or load completion changed — reconcile.
  // All checks before this line are memory reads; syncSpeedTab is idempotent.
  if (info.audible !== undefined || info.url !== undefined || info.status === 'complete') {
    if (enforcementNeeded()) void syncSpeedTab(tabId, info.url);
  }
});

// A tab created while a policy is active is a candidate immediately: the
// initial about:blank may not be injectable, but recording the intent and
// syncing early means the first injectable document (onCommitted/onUpdated
// complete) finds the manager in place. This is what makes the global speed
// reach tabs opened AFTER the speed was chosen, not only pre-existing tabs.
chrome.tabs.onCreated.addListener((tab) => {
  if (typeof tab.id !== 'number') return;
  if (enforcementNeeded()) void syncSpeedTab(tab.id);
});

// Navigation identity, from the documented API. tabs.onUpdated sees every URL
// change but cannot tell a committed navigation from a same-document SPA
// transition — webNavigation can, and the override scope depends on it.

chrome.webNavigation.onCommitted.addListener((details) => {
  if (details.tabId < 0) return;
  if (details.frameId === 0) {
    void onCommittedNavigation(details.tabId, details.url, details.documentId);
  } else {
    // a frame's document changed: record it so its manager's reports can be
    // validated against the frame's CURRENT document, and install the
    // manager into the NEW frame document only (idempotent; the other
    // frames' managers are current — a whole-tab sync per subframe commit
    // is O(frames²) during page load)
    void noteFrameCommit(details.tabId, details.frameId, details.url, details.documentId).then(() => {
      if (enforcementNeeded()) void syncSpeedFrame(details.tabId, details.frameId, details.url);
    });
  }
});

chrome.webNavigation.onHistoryStateUpdated.addListener((details) => {
  if (details.frameId !== 0 || details.tabId < 0) return;
  // same-document transition: the page keeps its override (R2/R3), and the
  // boost keeps running (tab-level capture)
  if (enforcementNeeded()) void syncSpeedTab(details.tabId);
  // an injected loop guard compares the new URL against its track identity
  void sendToTab(details.tabId, { type: 'mcp-loop-check' });
});

chrome.webNavigation.onReferenceFragmentUpdated.addListener((details) => {
  if (details.frameId !== 0 || details.tabId < 0) return;
  // hash-only change: still the same document — the override survives, and
  // the boost survives (tab-level capture)
  void sendToTab(details.tabId, { type: 'mcp-loop-check' });
});

/** Record a subframe's committed document (frameId > 0). */
async function noteFrameCommit(tabId, frameId, url, documentId) {
  await queueSpeedMutation(async () => {
    const forTab = frameDocs[tabId] ?? (frameDocs[tabId] = {});
    forTab[frameId] = { url, documentId };
    // Frame documents only validate manager reports, and no manager exists
    // without an enforced policy: skip the session write while nothing is
    // enforced (the in-memory map still updates for a policy starting later).
    if (enforcementNeeded()) await persistCommitted();
  });
}

async function onCommittedNavigation(tabId, url, documentId) {
  await queueSpeedMutation(async () => {
    const previous = committedDocs[tabId];
    const newDocument = !previous || (
      previous.documentId && documentId
        ? previous.documentId !== documentId
        : previous.url !== url || previous.documentId !== documentId
    );
    committedDocs[tabId] = { url, documentId };
    // the old top-level page is gone — its frame documents went with it (the
    // new page's frames repopulate this as they commit)
    if (frameDocs[tabId]) delete frameDocs[tabId];
    const committedWrite = persistCommitted();
    // Every replacement document gets exactly one invalidation, even when no
    // override exists. Navigation, not clearOverride, owns that document rev.
    const revWrite = newDocument ? bumpTabRev(tabId) : null;
    const overrideWrite = newDocument && overrides[tabId] && !overrideIsCurrent(tabId)
      ? clearOverride(tabId, false, false)
      : null;
    await Promise.all([committedWrite, revWrite, overrideWrite]);
  });
  if (enforcementNeeded()) void syncSpeedTab(tabId, url);
}

chrome.tabs.onRemoved.addListener((tabId) => {
  void updateBadge();
  void pruneRecent(tabId);
  void onTabGone(tabId);
});

async function onTabGone(tabId) {
  await queueSpeedMutation(async () => {
    if (overrides[tabId]) {
      delete overrides[tabId];
      const revWrite = bumpTabRev(tabId);
      await Promise.all([revWrite, writeOverrides(overrides)]);
    }
    if (committedDocs[tabId] !== undefined || frameDocs[tabId] !== undefined) {
      delete committedDocs[tabId];
      delete frameDocs[tabId];
      await persistCommitted();
    }
    if (tabRevs[tabId] !== undefined) {
      delete tabRevs[tabId];
      await writeTabRevs();
    }
  });
  noteUnmanaged(tabId);
  // a cold worker must load persisted boost state before deciding whether
  // this tab's boost needs the stop path
  await ensureBoostState();
  if (boosts[tabId] || boostStartsInFlight.has(tabId)) {
    await stopBoostForTab(tabId);
  }
  await onIdentifyTabGone(tabId);
}

chrome.storage.onChanged.addListener((changes, area) => {
  if (area === 'local' && (changes.settings || changes.auddKey)) void refreshSettings();
  if (area === 'local' && changes.speed) {
    globalSpeed = clampSpeed(changes.speed.newValue);
    void requestSpeedEverywhere();
  }
  // speedOverrides is NOT re-read here: this worker is its only writer, and
  // re-reading own writes lets a slow earlier write regress the cache (two
  // rapid page-speed commands would resurrect the older rate on the next
  // sync). The in-memory map is the truth while this worker lives; storage is
  // persistence, reloaded by refreshSpeedState on startup. The same applies
  // to speedCommitted. speedRevs merges monotonically below for the same
  // reason. 'boosts' keeps its listener: test rigs seed it directly, and the
  // offscreen truth must always win over a stale in-memory copy.
  if (area === 'session' && changes.boosts) {
    boosts = changes.boosts.newValue ?? {};
  }
  if (area === 'session' && changes.speedRevs && typeof changes.speedRevs.newValue === 'object') {
    for (const [tabId, rev] of Object.entries(changes.speedRevs.newValue)) {
      if (typeof rev === 'number' && rev > (tabRevs[Number(tabId)] ?? 0)) {
        tabRevs[Number(tabId)] = rev; // monotonic per tab, never moved back
      }
    }
  }
});

chrome.runtime.onInstalled.addListener(() => {
  // light chip, burgundy digit: readable on both toolbar themes
  void chrome.action.setBadgeBackgroundColor({ color: '#f4f4f5' });
  void chrome.action.setBadgeTextColor({ color: '#8a1f41' });
  void ensureSettingsLoaded();
  void ensureSpeedState().then(() => requestSpeedEverywhere());
});

chrome.idle.onStateChanged.addListener((state) => {
  void handleIdleState(state);
});

chrome.alarms.onAlarm.addListener((alarm) => {
  if (alarm?.name !== AWAY_ALARM) return;
  void handleAwayAlarm();
});

chrome.runtime.onStartup.addListener(() => {
  void handleBrowserStartup();
});

// initial state after every worker start — the speed re-sync is what makes
// enforcement self-healing after the worker was killed and re-spawned, and
// the boost reconciliation makes a vanished offscreen document converge on
// truthful (cleared) state
void (async () => {
  await ensureSettingsLoaded();
  await ensureSpeedState();
  await ensureBoostState();
  await ensureIdentifyState();
  // a fresh worker owns no identification runs: any surviving tap in the
  // offscreen document is an orphan and must release its capture
  void chrome.runtime
    .sendMessage({ type: 'mcp-identify-offscreen-stop-all' })
    .catch(() => {})
    .then(() => withOffscreenGate(closeOffscreenIfIdle));
  // A fresh worker: no startup can be in flight. Only reconcile when a boost
  // was recorded — otherwise there is nothing to check and no offscreen
  // document to look for (getContexts is another IPC round trip).
  if (Object.keys(boosts).length) await reconcileBoosts(true);
  await updateBadge();
  if (enforcementNeeded()) void requestSpeedEverywhere();
})();

// --- keyboard commands ------------------------------------------------------------

/**
 * Pause every tab that could be playing: sounding now, or media tabs from this
 * session (muted playback isn't audible but still needs pausing). pagePause
 * no-ops on tabs with nothing playing. Shared by the pause-all command and the
 * away timer's pause paths — pause only, never mute, close or auto-resume.
 */
async function pauseAllTabs() {
  const [audible, stored] = await Promise.all([
    chrome.tabs.query({ audible: true }),
    chrome.storage.session.get('recent').catch(() => ({})),
  ]);
  const ids = new Set(audible.map((t) => t.id).filter((id) => id !== undefined));
  if (Array.isArray(stored.recent)) {
    for (const id of stored.recent) if (typeof id === 'number') ids.add(id);
  }
  await Promise.allSettled(
    [...ids].map((tabId) =>
      chrome.scripting
        .executeScript({ target: { tabId, allFrames: true }, func: pagePause })
        .catch(() => {}),
    ),
  );
}

chrome.commands.onCommand.addListener((command) => {
  void handleCommand(command);
});

async function handleCommand(command) {
  if (command === 'pause-all') {
    await pauseAllTabs();
    return;
  }

  if (command === 'mute-all') {
    const audible = await chrome.tabs.query({ audible: true });
    const anyUnmuted = audible.some((t) => !t.mutedInfo?.muted);
    if (anyUnmuted) {
      for (const t of audible) {
        if (t.id !== undefined && !t.mutedInfo?.muted) {
          void chrome.tabs.update(t.id, { muted: true }).catch(() => {});
        }
      }
    } else {
      // everything audible is muted: unmute what this extension muted
      const muted = await chrome.tabs.query({ muted: true });
      for (const t of muted) {
        if (t.id !== undefined && t.mutedInfo?.reason === 'extension') {
          void chrome.tabs.update(t.id, { muted: false }).catch(() => {});
        }
      }
    }
    return;
  }

  if (command === 'identify-song') {
    // activeTab is granted by the shortcut invocation itself, so this works
    // without the popup ever opening
    const [tab] = await chrome.tabs.query({ active: true, lastFocusedWindow: true });
    if (tab?.id !== undefined) {
      const fresh = await loadSettings();
      identifyService = fresh.identifyService;
      const service = await usableService(identifyService);
      // a popup opened within the next minute lands on Songs (setup or result)
      await chrome.storage.session.set({ [SHORTCUT_KEY]: Date.now() }).catch(() => {});
      if (!service) {
        // nothing usable: never start capturing audio, just flag the shortcut
        clearShortcutBadge();
        showShortcutBadge('!');
        await updateBadge();
        return;
      }
      await ensureIdentifyState();
      startIdentifyRun(tab, service, { viaShortcut: true });
    }
    return;
  }

  if (command === 'toggle-target') {
    const stored = await chrome.storage.session.get('target').catch(() => ({}));
    const tabId = stored.target;
    if (typeof tabId !== 'number') return;
    try {
      const tab = await chrome.tabs.get(tabId);
      if (!tab) return;
    } catch {
      // target tab is gone; drop the pin
      void chrome.storage.session.remove('target').catch(() => {});
      return;
    }
    try {
      // find the frame that owns the primary element, toggle only there —
      // an allFrames toggle would double-fire on multi-frame pages
      const results = await chrome.scripting.executeScript({
        target: { tabId, allFrames: true },
        func: pageProbe,
      });
      const frames = results.filter((r) => r.result?.elements?.length);
      let frameId = frames.find((r) => r.result.elements.some((e) => e.playing))?.frameId;
      frameId ??= frames[0]?.frameId;
      const target = frameId !== undefined ? { tabId, frameIds: [frameId] } : { tabId, allFrames: true };
      await chrome.scripting.executeScript({ target, func: pageToggle });
    } catch {
      // probe failed but the tab exists: last-resort toggle everywhere
      chrome.scripting
        .executeScript({ target: { tabId, allFrames: true }, func: pageToggle })
        .catch(() => {});
    }
  }
}
