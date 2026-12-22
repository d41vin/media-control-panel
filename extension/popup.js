// Popup UI. Exists only while open — when it closes, every listener, timer and
// node here is destroyed by the browser. Detection needs no permissions:
// audible/mutedInfo come free with tabs.query, titles come from host
// permissions, and control is on-demand executeScript (lib/page.js).
//
// Speed policy display is derived from the real state owners: the global speed
// (storage.local 'speed') and per-page overrides (storage.session
// 'speedOverrides'), both observed via storage events — never optimistic
// guesses. Speed commands go to the background worker, which owns enforcement
// through the injected page managers (lib/manager.js).
//
// Boost is tab-level: the popup only requests the one-time capture stream id
// (its click is the required user gesture) and reports the user's gain
// choice; the background + offscreen document own the actual pipeline.

import {
  pageProbe,
  pageToggle,
  pagePause,
  pagePlay,
  pagePing,
  pageSeekTo,
  pageSeekBy,
  pageSetVolume,
  pageSetMuted,
  pagePiP,
} from './lib/page.js';
import { adapterFor } from './lib/adapters.js';
import { DEFAULT_SETTINGS, THEMES, loadSettings, saveSettings } from './lib/settings.js';
import {
  BOOST_ERROR_CLEAR_MS,
  BOOST_MAX,
  BOOST_MIN,
  BOOST_RESULT_BELT_MS,
  BOOST_STEP,
  SPEED_MIN,
  SPEED_MAX,
  SPEED_DEFAULT,
  SPEED_STEP,
  clampSpeed,
  fmtSpeed,
  loadGlobalSpeed,
  saveGlobalSpeed,
} from './lib/speed.js';

// A card's ping reports "no media here" this many consecutive times before
// the popup re-probes the tab (an SPA detached its video) — applyProbe(null)
// then demotes the row to truthful paused state instead of a phantom
// "playing" card with frozen readouts.
const PRESENT_MISS_REPROBE = 3;

const listEl = document.getElementById('list');
const emptyEl = document.getElementById('empty');
const pauseAllBtn = document.getElementById('pause-all');
const muteAllBtn = document.getElementById('mute-all');
const targetEl = document.getElementById('target-readout');
const hintsEl = document.getElementById('hints');
const settingsBtn = document.getElementById('settings-toggle');
const settingsEl = document.getElementById('settings');
const settingInputs = {
  autoPauseOnOpen: document.getElementById('set-autopause'),
  badge: document.getElementById('set-badge'),
  recentTabs: document.getElementById('set-recent'),
};
const themeButtons = [...document.querySelectorAll('[data-theme-value]')];
const gspeedValue = document.getElementById('gspeed-value');
const gspeedDec = document.getElementById('gspeed-dec');
const gspeedInc = document.getElementById('gspeed-inc');
const gspeedReset = document.getElementById('gspeed-reset');
const gspeedNote = document.getElementById('gspeed-note');

// --- icons (our own static strings — safe for innerHTML) ---------------------
//
// Semantics are one glyph per meaning (DESIGN.md): the quick-mute toggle
// speaks with the bare speaker / struck speaker pair; the volume control gets
// the waved speaker; boost is speaker+plus (never a download arrow); ±10 s
// are circular arrows carrying the 10; global speed is a gauge.

const ICONS = {
  play: '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M8 5v14l11-7z"/></svg>',
  pause: '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M6 5h4v14H6zm8 0h4v14h-4z"/></svg>',
  // quick mute: bare speaker (sound on) / struck speaker (muted)
  speaker: '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M3 9v6h4l5 5V4L7 9H3z"/></svg>',
  speakerX:
    '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M3 9v6h4l5 5V4L7 9H3z"/><path d="M16 9l5 6m0-6l-5 6" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round"/></svg>',
  // normal volume control: waved speaker — visibly distinct from the mute pair
  vol: '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M3 9v6h4l5 5V4L7 9H3z"/><path d="M15.5 8.2a5.4 5.4 0 0 1 0 7.6M18.4 5.4a9.4 9.4 0 0 1 0 13.2" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round"/></svg>',
  // boost: speaker with a plus — amplification, not a download
  boost:
    '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M3 9v6h4l5 5V4L7 9H3z"/><path d="M18 3.5v7M14.5 7h7" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round"/></svg>',
  // ±10 s: circular transport arrows that carry the 10 (never confusable
  // with prev/next track)
  rewind10:
    '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M11 5V1.8L6 5.9l5 4.1V7a6 6 0 1 1-6 6H3a8 8 0 1 0 8-8z"/><text x="12" y="17.5" text-anchor="middle" font-size="7.5" font-weight="700" stroke="none">10</text></svg>',
  forward10:
    '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M13 5V1.8l5 4.1-5 4.1V7a6 6 0 1 0 6 6h2a8 8 0 1 1-8-8z"/><text x="12" y="17.5" text-anchor="middle" font-size="7.5" font-weight="700" stroke="none">10</text></svg>',
  next: '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M6 6l8 6-8 6V6zm10 0h2v12h-2z"/></svg>',
  prev: '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M18 6l-8 6 8 6V6zM6 6h2v12H6z"/></svg>',
  pip: '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M19 11h-8v6h8v-6z"/><path fill-rule="evenodd" d="M21 3H3v18h18V3zm-1 1H4v16h16V4z"/></svg>',
  pin: '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M14.2 2.6 21.4 9.8c-1.9.1-3.7.9-5.1 2.3l-.5.5.3 4.3-2.5 2.5-3-3-5.2 5.4-1.5-1.5L9.3 15l-3-3L8.8 9.5l4.3.3.5-.5c1.4-1.4 2.2-3.2 2.3-5.1z"/></svg>',
  window:
    '<svg viewBox="0 0 24 24" aria-hidden="true"><path fill-rule="evenodd" d="M3 4h18v16H3V4zm2 4.5h14V6H5v2.5zm0 2.5v7h14v-7H5z"/></svg>',
  close:
    '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M6 6l12 12M18 6L6 18" fill="none" stroke="currentColor" stroke-width="2.4" stroke-linecap="round"/></svg>',
  menu: '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M12 8a2 2 0 1 1 0-4 2 2 0 0 1 0 4zm0 6a2 2 0 1 1 0-4 2 2 0 0 1 0 4zm0 6a2 2 0 1 1 0-4 2 2 0 0 1 0 4z"/></svg>',
};

function icon(name) {
  const span = document.createElement('span');
  span.innerHTML = ICONS[name];
  return span.firstChild;
}

// --- state --------------------------------------------------------------------

/** tabId -> { tab, probe, playing, nodes, ... } */
const rows = new Map();
let pinnedTabId = null;
let settings = { ...DEFAULT_SETTINGS };
let settingsOpen = false;
let globalSpeed = SPEED_DEFAULT;
/** tabId -> { url, rate, at } — page speed overrides (session store mirror) */
let overrides = new Map();
/**
 * tabId -> rate | null (reset) — the user's latest optimistic page-speed
 * choice while the background's confirmation write is still in flight. A
 * late echo of an earlier command's write must not regress the card (or the
 * next stepper read) to the older value.
 */
const pendingPageSpeed = new Map();

function notePendingPageSpeed(tabId, pending) {
  pendingPageSpeed.set(tabId, pending);
  // a command that never confirms (dead tab, no receiver) falls back to the
  // stored truth instead of pinning the card to a ghost choice — so the
  // timeout must RELOAD the store, not just drop the marker: the optimistic
  // mirror entry setPageSpeed wrote would otherwise survive as a ghost
  // override (accent value, reset button, wrong step base)
  setTimeout(() => {
    if (pendingPageSpeed.get(tabId) !== pending) return; // superseded meanwhile
    pendingPageSpeed.delete(tabId);
    void (async () => {
      try {
        const { speedOverrides } = await chrome.storage.session.get('speedOverrides');
        // a NEWER command may have raced the storage read — its pending
        // marker must win over this reload
        if (pendingPageSpeed.has(tabId)) return;
        overrides = new Map(
          Object.entries(
            speedOverrides && typeof speedOverrides === 'object' ? speedOverrides : {},
          ).map(([k, v]) => [Number(k), v]),
        );
      } catch {
        // storage unavailable: at minimum drop this tab's optimistic entry
        overrides.delete(tabId);
      }
      const r = rows.get(tabId);
      if (r) updateRow(r);
      renderGlobalSpeed();
    })();
  }, 3000);
}
/** tabId -> { gain, state: 'pending'|'active'|'error', error? } — boost state */
let boostStates = new Map();
/**
 * The tab the user is viewing (the popup's window's active tab). tabCapture
 * targets must carry the activeTab grant — only the viewed tab has it — so
 * boost START is offered for this tab's card only. Controlling an existing
 * boost (reset, or reading its state) works from any card.
 */
let activeTabId = null;
/**
 * tabId -> {frameId, elementId} | null for media that Pause all actually
 * paused. While non-null the header offers Resume, which resumes exactly
 * these elements (never any other paused media), then clears.
 */
let pausedByAll = null;
/** Optimistic target of an in-flight Mute tabs command (drives its label). */
let muteAllOptimistic = null;

// --- small helpers --------------------------------------------------------------

function el(tag, cls, text) {
  const node = document.createElement(tag);
  if (cls) node.className = cls;
  if (text !== undefined) node.textContent = text;
  return node;
}

function fmtTime(s) {
  if (!Number.isFinite(s) || s < 0) return '0:00';
  const t = Math.floor(s);
  const h = Math.floor(t / 3600);
  const m = Math.floor((t % 3600) / 60);
  const sec = String(t % 60).padStart(2, '0');
  return h ? `${h}:${String(m).padStart(2, '0')}:${sec}` : `${m}:${sec}`;
}

function hostOf(url) {
  try {
    return new URL(url).hostname.replace(/^www\./, '');
  } catch {
    return '';
  }
}

function errText(e) {
  return String(e?.message ?? e ?? 'Unknown error');
}

// The popup re-renders on every ping (1 Hz per playing card). Assigning a
// value the DOM already holds still dirties style/layout (textContent swaps
// the text node, reflected attributes count as mutations), so hot-path writes
// go through these guards instead.
function setText(node, text) {
  if (node.textContent !== text) node.textContent = text;
}

function setAttr(node, name, value) {
  if (node.getAttribute(name) !== value) node.setAttribute(name, value);
}

function setHidden(node, hidden) {
  if (node.hidden !== hidden) node.hidden = hidden;
}

function setDisabled(node, disabled) {
  if (node.disabled !== disabled) node.disabled = disabled;
}

function setInputValue(input, value) {
  const next = String(value);
  if (input.value !== next) input.value = next;
}

// --- record shape -----------------------------------------------------------------
//
// probe = { frames: [{ frameId, docTitle, pip, elements: [...] }],
//           primaryFrameId, elementCount, artwork }
// Primary element across the tab: first playing element in the primary frame;
// primary frame: first frame holding a playing element, else first with any.

function primaryOfProbe(probe) {
  if (!probe) return null;
  for (const f of probe.frames) {
    const playing = f.elements.find((e) => e.playing);
    if (playing) return { frameId: f.frameId, element: playing };
  }
  const f = probe.frames[0];
  return f ? { frameId: f.frameId, element: f.elements[0] } : null;
}

/**
 * All asynchronous row work shares one monotonic sequence allocator. Media
 * snapshots/commands and tab-state reads have separate latest slots, so focus
 * reconciliation cannot cancel an unrelated ping, while equal-millisecond
 * operations still have a strict numeric order. identityVersion is the
 * document generation; removal/document transitions invalidate both slots.
 */
function beginMediaOperation(rec) {
  const generation = ++rec.sequence;
  rec.mediaGeneration = generation;
  return { rec, generation, identityVersion: rec.identityVersion, commandPending: !!rec.commandPending };
}

function beginTabOperation(rec) {
  const generation = ++rec.sequence;
  rec.tabGeneration = generation;
  return { rec, generation, identityVersion: rec.identityVersion };
}

function mediaOperationCurrent(operation) {
  const { rec, generation, identityVersion } = operation;
  return (
    rows.get(rec.tab.id) === rec &&
    rec.identityVersion === identityVersion &&
    rec.mediaGeneration === generation
  );
}

function tabOperationCurrent(operation) {
  const { rec, generation, identityVersion } = operation;
  return (
    rows.get(rec.tab.id) === rec &&
    rec.identityVersion === identityVersion &&
    rec.tabGeneration === generation
  );
}

function playCommandCurrent(rec, operation) {
  return (
    rows.get(rec.tab.id) === rec &&
    rec.identityVersion === operation.identityVersion &&
    rec.commandPending === operation.generation
  );
}

function invalidateOperations(rec) {
  rec.mediaGeneration = ++rec.sequence;
  rec.tabGeneration = ++rec.sequence;
  rec.commandPending = 0;
  rec.adapterJob = null;
  rec.reprobeJob = null;
}

// --- cards ----------------------------------------------------------------------------

function makeRow(tab) {
  // A tab can be adopted by an onUpdated event while init() is still walking
  // its query snapshot. Reuse the existing card instead of appending a second
  // one: a duplicate DOM row would keep stale control state (the mute icon in
  // particular), because rows.get(tabId) can only address one record.
  const existing = rows.get(tab.id);
  if (existing) {
    applyTabState(existing, tab);
    return existing;
  }
  const li = el('li', 'row');
  const card = el('div', 'card');

  // head: art + titles + mute + play
  const head = el('div', 'card-head');
  const art = el('div', 'art');
  const artwork = el('img', 'artwork');
  artwork.alt = '';
  artwork.hidden = true;
  const fav = el('img', 'fav');
  fav.alt = '';
  fav.hidden = true;
  const favLetter = el('span', 'fav-letter', '?');
  favLetter.hidden = true;
  const eq = el('span', 'eq');
  eq.append(el('i'), el('i'), el('i'));
  eq.hidden = true;
  const eqMuted = el('span', 'eq eq-muted');
  eqMuted.innerHTML = ICONS.speakerX;
  eqMuted.title = 'Tab muted';
  eqMuted.hidden = true;
  art.append(artwork, fav, favLetter, eq, eqMuted);

  const stack = el('div', 't-stack');
  const title = el('div', 't-title');
  const site = el('div', 't-site');
  stack.append(title, site);
  stack.addEventListener('click', () => void activateTab(rows.get(tab.id)));
  stack.style.cursor = 'pointer';

  const muteBtn = el('button', 'icon-btn quiet mute');
  muteBtn.type = 'button';
  muteBtn.title = 'Mute / unmute browser tab audio';

  const playBtn = el('button', 'icon-btn play');
  playBtn.type = 'button';
  playBtn.title = 'Play / pause · Alt+click: solo';

  head.append(art, stack, playBtn);

  // timeline: transport row around the seek slider (largest, center) —
  // previous track → back 10 s → progress/position → forward 10 s → next
  // track. The buttons keep their place on every card and speak through
  // real disabled states instead of vanishing.
  const progress = el('div', 'card-timeline');
  const prevBtn = el('button', 'icon-btn tl prev');
  prevBtn.type = 'button';
  prevBtn.title = 'Previous track';
  prevBtn.setAttribute('aria-label', 'Previous track');
  prevBtn.replaceChildren(icon('prev'));
  prevBtn.disabled = true; // enabled only where the site has an adapter

  const back10 = el('button', 'icon-btn tl back10');
  back10.type = 'button';
  back10.title = 'Back 10 seconds';
  back10.setAttribute('aria-label', 'Back 10 seconds');
  back10.replaceChildren(icon('rewind10'));

  const posStack = el('div', 'tl-center');
  const pos = el('input', 'pos');
  pos.type = 'range';
  pos.min = '0';
  pos.max = '100';
  pos.step = '1';
  pos.setAttribute('aria-label', 'Seek');
  const posReadout = el('span', 'pos-readout');
  const liveTag = el('span', 'live-tag', 'Live');
  posStack.append(pos, posReadout, liveTag);

  const fwd10 = el('button', 'icon-btn tl fwd10');
  fwd10.type = 'button';
  fwd10.title = 'Forward 10 seconds';
  fwd10.setAttribute('aria-label', 'Forward 10 seconds');
  fwd10.replaceChildren(icon('forward10'));

  const nextBtn = el('button', 'icon-btn tl next');
  nextBtn.type = 'button';
  nextBtn.title = 'Next track';
  nextBtn.setAttribute('aria-label', 'Next track');
  nextBtn.replaceChildren(icon('next'));
  nextBtn.disabled = true; // enabled only where the site has an adapter

  progress.append(prevBtn, back10, posStack, fwd10, nextBtn);

  // controls row
  const controls = el('div', 'card-controls');

  const pipBtn = el('button', 'icon-btn pip');
  pipBtn.type = 'button';
  pipBtn.title = 'Picture-in-Picture';
  pipBtn.setAttribute('aria-label', 'Picture-in-Picture');
  pipBtn.replaceChildren(icon('pip'));

  // per-page speed: the effective value is always visible; the reset button
  // appears only while the page has its own override
  const speedCluster = el('div', 'speed-cluster');
  const rateDec = el('button', 'step-btn rate-dec');
  rateDec.type = 'button';
  rateDec.textContent = '−';
  rateDec.title = 'Slower by 0.25×';
  rateDec.setAttribute('aria-label', 'Slower by 0.25×');
  const rateReadout = el('span', 'rate-readout');
  const rateInc = el('button', 'step-btn rate-inc');
  rateInc.type = 'button';
  rateInc.textContent = '+';
  rateInc.title = 'Faster by 0.25×';
  rateInc.setAttribute('aria-label', 'Faster by 0.25×');
  const rateReset = el('button', 'step-btn reset rate-reset');
  rateReset.type = 'button';
  rateReset.textContent = '↺';
  rateReset.title = 'Reset page speed to global';
  rateReset.setAttribute('aria-label', 'Reset page speed to global');
  rateReset.hidden = true;
  speedCluster.append(rateDec, rateReadout, rateInc, rateReset);

  const volBtn = el('button', 'icon-btn vol-btn pop-opener');
  volBtn.type = 'button';
  volBtn.title = 'Volume';
  volBtn.setAttribute('aria-label', 'Volume');
  volBtn.setAttribute('aria-expanded', 'false');
  volBtn.replaceChildren(icon('vol'));

  const boostBtn = el('button', 'boost-btn pop-opener');
  boostBtn.type = 'button';
  boostBtn.title = 'Tab volume boost';
  boostBtn.setAttribute('aria-expanded', 'false');
  boostBtn.append(icon('boost'), el('span', 'boost-readout', '100%'));

  const menuBtn = el('button', 'icon-btn menu-btn pop-opener');
  menuBtn.type = 'button';
  menuBtn.title = 'More actions';
  menuBtn.setAttribute('aria-label', 'More actions');
  menuBtn.setAttribute('aria-expanded', 'false');
  menuBtn.replaceChildren(icon('menu'));

  controls.append(speedCluster, muteBtn, volBtn, boostBtn, pipBtn, menuBtn);

  // popovers: inline collapsible sections under the controls row
  const volPop = el('div', 'popover vol-pop');
  const volPopHead = el('div', 'pop-head');
  volPopHead.append(el('span', 'pop-label', 'Volume'));
  const volReadout = el('span', 'pop-readout vol-readout');
  volPopHead.append(volReadout);
  const vol = el('input', 'vol');
  vol.type = 'range';
  vol.min = '0';
  vol.max = '1';
  // predictable increments: 5 % per pointer/keyboard step. Values written
  // back from the page are still displayed truthfully (see syncCard).
  vol.step = '0.05';
  vol.setAttribute('aria-label', 'Volume');
  // the two independent audio states, kept apart (they are NOT the same
  // value): browser tab mute via the tabs API, and the native player mute
  // of the underlying media element. Each row states its current truth and
  // acts as its own toggle.
  const volStates = el('div', 'vol-states');
  const tabAudioBtn = el('button', 'vol-state tab-audio');
  tabAudioBtn.type = 'button';
  tabAudioBtn.title = "Mutes this tab's audio in the browser (the tab-strip speaker)";
  tabAudioBtn.append(el('span', 'vs-label', 'Tab audio'), el('span', 'vs-value', '—'));
  const playerAudioBtn = el('button', 'vol-state player-audio');
  playerAudioBtn.type = 'button';
  playerAudioBtn.title = "Mutes the page's own player (the media element), independent of the tab";
  playerAudioBtn.append(el('span', 'vs-label', 'Player audio'), el('span', 'vs-value', '—'));
  volStates.append(tabAudioBtn, playerAudioBtn);
  volPop.append(volPopHead, vol, volStates);

  const boostPop = el('div', 'popover boost-pop');
  const boostPopHead = el('div', 'pop-head');
  boostPopHead.append(el('span', 'pop-label', 'Tab boost'));
  const boostPopReadout = el('span', 'pop-readout boost-readout');
  boostPopHead.append(boostPopReadout);
  const boost = el('input', 'boost');
  boost.type = 'range';
  boost.min = String(BOOST_MIN);
  boost.max = String(BOOST_MAX);
  boost.step = String(BOOST_STEP);
  boost.value = String(BOOST_MIN);
  boost.setAttribute('aria-label', 'Tab volume boost');
  const boostActions = el('div', 'boost-actions');
  const boostReset = el('button', 'text-btn boost-reset');
  boostReset.type = 'button';
  boostReset.textContent = 'Reset to 100%';
  const boostStatus = el('span', 'boost-status');
  boostActions.append(boostReset, boostStatus);
  const boostWarn = el('p', 'boost-warn', 'High boost levels may distort audio. Boost applies to this tab only.');
  boostPop.append(boostPopHead, boost, boostActions, boostWarn);

  const menuPop = el('div', 'popover menu-pop');
  const pinBtn = el('button', 'menu-item pin');
  pinBtn.type = 'button';
  const pinIcon = icon('pin');
  const pinLabel = el('span', 'menu-label', 'Pin as target');
  pinBtn.append(pinIcon, pinLabel);
  const tabBtn = el('button', 'menu-item tab');
  tabBtn.type = 'button';
  tabBtn.append(icon('window'), el('span', 'menu-label', 'Switch to tab'));
  const closeBtn = el('button', 'menu-item danger close');
  closeBtn.type = 'button';
  closeBtn.append(icon('close'), el('span', 'menu-label', 'Close tab'));
  menuPop.append(pinBtn, tabBtn, closeBtn);

  // popovers start collapsed — inert from creation, like the closed settings
  volPop.toggleAttribute('inert', true);
  boostPop.toggleAttribute('inert', true);
  menuPop.toggleAttribute('inert', true);

  card.append(head, progress, controls, volPop, boostPop, menuPop);
  li.append(card);
  listEl.append(li);

  playBtn.addEventListener('click', (e) => void togglePlay(rows.get(tab.id), { exclusive: e.altKey }));
  prevBtn.addEventListener('click', () => void runAdapter(rows.get(tab.id), 'prev'));
  nextBtn.addEventListener('click', () => void runAdapter(rows.get(tab.id), 'next'));
  muteBtn.addEventListener('click', () => void muteTab(rows.get(tab.id)));
  back10.addEventListener('click', () => {
    void exec(rec(), pageSeekBy, { seconds: -10 });
    setTimeout(() => void pingNow(rows.get(tab.id)), 120);
  });
  fwd10.addEventListener('click', () => {
    void exec(rec(), pageSeekBy, { seconds: 10 });
    setTimeout(() => void pingNow(rows.get(tab.id)), 120);
  });
  pipBtn.addEventListener('click', () => {
    void exec(rows.get(tab.id), pagePiP, {});
    setTimeout(() => void pingNow(rows.get(tab.id)), 250);
  });
  rateDec.addEventListener('click', () => void stepPageSpeed(rows.get(tab.id), -SPEED_STEP));
  rateInc.addEventListener('click', () => void stepPageSpeed(rows.get(tab.id), +SPEED_STEP));
  rateReset.addEventListener('click', () => void resetPageSpeed(rows.get(tab.id)));
  volBtn.addEventListener('click', () => togglePopover(rows.get(tab.id), 'vol'));
  tabAudioBtn.addEventListener('click', () => void muteTab(rows.get(tab.id)));
  playerAudioBtn.addEventListener('click', () => void togglePlayerMute(rows.get(tab.id)));
  boostBtn.addEventListener('click', () => togglePopover(rows.get(tab.id), 'boost'));
  menuBtn.addEventListener('click', () => togglePopover(rows.get(tab.id), 'menu'));
  pinBtn.addEventListener('click', () => {
    closePopover(rows.get(tab.id));
    void togglePin(rows.get(tab.id));
  });
  tabBtn.addEventListener('click', () => {
    closePopover(rows.get(tab.id));
    void activateTab(rows.get(tab.id));
  });
  closeBtn.addEventListener('click', () => void chrome.tabs.remove(tab.id).catch(() => {}));

  function rec() {
    return rows.get(tab.id);
  }

  const self = {
    tab,
    probe: null,
    playing: !!tab.audible,
    mediaPlaying: null,
    pip: false,
    openPopover: null,
    adapter: null,
    /** per-direction availability + the frame that owns it: {next, prev: {found, disabled, frameId}} */
    adapterState: null,
    /** Monotonic document/action/read/command tokens; wall time is never an ordering key. */
    identityVersion: 0,
    adapterAction: 0,
    sequence: 0,
    mediaGeneration: 0,
    tabGeneration: 0,
    adapterJob: null,
    reprobeJob: null,
    nodes: {
      li,
      artwork,
      fav,
      favLetter,
      eq,
      eqMuted,
      title,
      site,
      playBtn,
      muteBtn,
      prevBtn,
      nextBtn,
      back10,
      fwd10,
      pipBtn,
      pos,
      posReadout,
      timeline: progress,
      rateDec,
      rateInc,
      rateReset,
      rateReadout,
      speedCluster,
      volBtn,
      volPop,
      vol,
      volReadout,
      volStates,
      tabAudioBtn,
      playerAudioBtn,
      boostBtn,
      boostPop,
      boost,
      boostPopReadout,
      boostReset,
      boostStatus,
      menuBtn,
      menuPop,
      pinBtn,
      closeBtn,
    },
    ping: null,
    playerMuted: null,
    presentMisses: 0,
    /** Numeric generation of the outstanding play command, or 0 when settled. */
    commandPending: 0,
    dragging: false,
    volTimer: undefined,
    pendingVolume: null,
    boostTimer: undefined,
    pendingBoost: null,
    boostStarting: false,
    errorTimer: undefined,
    beltTimer: undefined,
  };
  rows.set(tab.id, self);
  wireCard(self);
  updateRow(self);
  return self;
}

/** Wire slider events once, at card creation. */
function wireCard(rec) {
  const n = rec.nodes;

  // While any slider is held, the ping loop must not fight the user's hand.
  const dragGuard = (input) => {
    input.addEventListener('input', () => {
      rec.dragging = true;
    });
    for (const ev of ['change', 'pointerup', 'pointercancel', 'blur']) {
      input.addEventListener(ev, () => {
        rec.dragging = false;
      });
    }
  };
  dragGuard(n.pos);
  dragGuard(n.vol);
  dragGuard(n.boost);

  // Wheel anywhere over an open volume/boost popover adjusts its slider by one
  // step in the wheel's direction instead of scrolling the popup. The
  // synthetic input runs the same commit path as dragging, and the change
  // event closes the drag guard so the ping loop resumes immediately.
  const wheelAdjust = (area, input) => {
    area.addEventListener(
      'wheel',
      (e) => {
        if (input.disabled || e.ctrlKey || e.metaKey) return; // ctrl/cmd+wheel stays browser zoom
        const delta = e.deltaY || e.deltaX;
        if (!delta) return;
        e.preventDefault();
        const step = parseFloat(input.step) || 0.05;
        const min = parseFloat(input.min) || 0;
        const max = parseFloat(input.max) || 1;
        const current = parseFloat(input.value);
        const next = Math.min(max, Math.max(min, current + (delta < 0 ? step : -step)));
        if (next === current) return;
        input.value = String(next); // the range input snaps to its own step grid
        input.dispatchEvent(new Event('input', { bubbles: true }));
        input.dispatchEvent(new Event('change', { bubbles: true }));
      },
      { passive: false },
    );
  };
  wheelAdjust(n.volPop, n.vol);
  wheelAdjust(n.boostPop, n.boost);

  n.pos.addEventListener('input', () => {
    setFill(n.pos);
    n.posReadout.textContent = `${fmtTime(parseFloat(n.pos.value))} / ${fmtTime(parseFloat(n.pos.max))}`;
  });
  n.pos.addEventListener('change', () => {
    void exec(rec, pageSeekTo, { time: parseFloat(n.pos.value) });
  });

  n.vol.addEventListener('input', () => {
    setFill(n.vol);
    // the range's step is 0.05: the value is already on the 5 % grid, so the
    // readout and the page volume agree exactly
    const value = Number(parseFloat(n.vol.value).toFixed(2));
    n.volReadout.textContent = `${Math.round(value * 100)}%`;
    rec.pendingVolume = value;
    if (rec.volTimer === undefined) {
      rec.volTimer = setTimeout(() => {
        rec.volTimer = undefined;
        if (rec.pendingVolume === null) return;
        // capture and clear synchronously: a value chosen while the write is
        // in flight must schedule its own commit, never be dropped by this
        // one's completion
        const wanted = rec.pendingVolume;
        rec.pendingVolume = null;
        void (async () => {
          // Optimistic slider state already lives in pendingVolume. This
          // command supersedes every older media snapshot before it is sent.
          const operation = beginMediaOperation(rec);
          const applied = await exec(rec, pageSetVolume, { volume: wanted }, operation);
          if (!mediaOperationCurrent(operation)) return;
          // Adopt what actually landed immediately, but only inside the same
          // generation as the element write. A newer read/command owns the UI.
          const p = applied?.acted ? primaryOfProbe(rec.probe)?.element : null;
          if (p && Number.isFinite(applied.volume)) {
            p.volume = applied.volume;
            if (!rec.dragging) updateRow(rec);
          }
          // hosts with a private player API need the API channel too —
          // element writes alone don't move their UI
          await syncSitePlayer(rec, operation);
          if (!mediaOperationCurrent(operation)) return;
          // the site may have rounded or clamped the value; the ping is
          // what makes the readout the element's actual truth
          void pingNow(rec);
        })();
      }, 80);
    }
  });

  n.boost.addEventListener('input', () => {
    const pct = parseInt(n.boost.value, 10);
    n.boostPopReadout.textContent = `${pct}%`;
    const state = boostStates.get(rec.tab.id);
    if (pct <= 100) {
      // 100% means no boost pipeline is needed: stop whatever is running and
      // clear any pending adjustment — the slider and the reset button agree
      if (state || rec.boostStarting) void boostDisable(rec);
      return;
    }
    if (!state || state.state === 'error') {
      // first movement beyond 100% starts the capture pipeline — this input
      // event carries the user gesture that (via the worker) the capture
      // API requires
      void boostEnable(rec, pct);
      return;
    }
    // active: adjust the running pipeline's gain, never restart it
    rec.pendingBoost = pct;
    if (rec.boostTimer === undefined) {
      rec.boostTimer = setTimeout(() => {
        rec.boostTimer = undefined;
        if (rec.pendingBoost === null) return;
        const v = rec.pendingBoost;
        rec.pendingBoost = null;
        const cur = boostStates.get(rec.tab.id);
        if (!cur || cur.state === 'error') return; // stopped meanwhile
        setBoostLocal(rec.tab.id, { ...cur, gain: v });
        chrome.runtime
          .sendMessage({ type: 'mcp-boost-gain', tabId: rec.tab.id, gain: v })
          .catch(() => {});
      }, 80);
    }
  });

  n.boostReset.addEventListener('click', () => void boostDisable(rec));
}

function setFill(input) {
  const min = parseFloat(input.min) || 0;
  const max = parseFloat(input.max) || 1;
  const v = parseFloat(input.value) || 0;
  const p = `${((v - min) / (max - min)) * 100}%`;
  if (input._fill === p) return;
  input._fill = p;
  input.style.setProperty('--p', p);
}

// --- popovers -----------------------------------------------------------------------

function togglePopover(rec, name) {
  if (!rec) return;
  const next = rec.openPopover === name ? null : name;
  for (const r of rows.values()) {
    if (r !== rec && r.openPopover) closePopover(r);
  }
  rec.openPopover = next;
  syncPopover(rec);
  if (next === 'vol') {
    const element = primaryOfProbe(rec.probe)?.element;
    if (element) {
      rec.nodes.vol.value = String(element.volume);
      setFill(rec.nodes.vol);
      rec.nodes.volReadout.textContent = `${Math.round(element.volume * 100)}%`;
    } else {
      // a row whose initial probe found no media (tab still loading,
      // discarded, transient failure) gets one more chance here instead of
      // showing the global fallback until the popup is reopened
      void refreshProbe(rec);
    }
    // the slider must show the CURRENT truth, never the snapshot from when
    // the popup (or the probe) was new: one fresh ping lands the page's live
    // volume / mute / rate and re-renders through the single render path
    void pingNow(rec);
  }
  if (next) {
    const focusTarget = { vol: 'vol', boost: 'boost', menu: 'menuBtn' }[next];
    rec.nodes[focusTarget]?.focus?.();
  }
  // the volume popover watches the page even when media is paused — a native
  // mute/volume change (or our own) must keep the readout current while the
  // user is looking at it
  updateRow(rec);
}

function closePopover(rec) {
  if (!rec?.openPopover) return;
  rec.openPopover = null;
  syncPopover(rec);
  updateRow(rec); // may stop the popover-driven ping loop
}

function syncPopover(rec) {
  const n = rec.nodes;
  n.volPop.classList.toggle('open', rec.openPopover === 'vol');
  n.boostPop.classList.toggle('open', rec.openPopover === 'boost');
  n.menuPop.classList.toggle('open', rec.openPopover === 'menu');
  // collapsed popovers are invisible: their controls must leave the tab
  // order and the accessibility tree, exactly like the closed settings panel
  n.volPop.toggleAttribute('inert', rec.openPopover !== 'vol');
  n.boostPop.toggleAttribute('inert', rec.openPopover !== 'boost');
  n.menuPop.toggleAttribute('inert', rec.openPopover !== 'menu');
  n.volBtn.setAttribute('aria-expanded', String(rec.openPopover === 'vol'));
  n.boostBtn.setAttribute('aria-expanded', String(rec.openPopover === 'boost'));
  n.menuBtn.setAttribute('aria-expanded', String(rec.openPopover === 'menu'));
}

// click-away closes any open popover (openers and popover content excluded)
document.addEventListener('click', (e) => {
  if (e.target.closest?.('.popover') || e.target.closest?.('.pop-opener')) return;
  for (const r of rows.values()) if (r.openPopover) closePopover(r);
});

// --- speed: global bar + per-page cluster ----------------------------------------------

function renderGlobalSpeed() {
  gspeedValue.textContent = fmtSpeed(globalSpeed);
  gspeedDec.disabled = globalSpeed <= SPEED_MIN + 1e-9;
  gspeedInc.disabled = globalSpeed >= SPEED_MAX - 1e-9;
  gspeedReset.disabled = Math.abs(globalSpeed - SPEED_DEFAULT) < 1e-9;
  const n = overrides.size;
  gspeedNote.hidden = n === 0;
  // compact suffix next to the label: SPEED · 2 (the tooltip spells it out)
  gspeedNote.textContent = n ? `· ${n}` : '';
  gspeedNote.title = n === 1 ? '1 page override' : `${n} page overrides`;
}

// Global-speed saves are serialized: two rapid clicks must never store out
// of order — a slow earlier write completing late would regress the stored
// value (and every context's cache) to the older rate. While a save is
// pending, the storage-event reconcile stands down: an event carrying an
// older value of ours is not allowed to drag the optimistic display (or the
// queued writer's source value) back.
let gspeedSaveChain = Promise.resolve();
let gspeedWritesPending = 0;

async function changeGlobalSpeed(rate) {
  // optimistic: the storage event will confirm (and re-render) either way
  globalSpeed = clampSpeed(rate);
  renderGlobalSpeed();
  gspeedWritesPending++;
  gspeedSaveChain = gspeedSaveChain.then(async () => {
    await saveGlobalSpeed(globalSpeed);
    gspeedWritesPending--;
    renderGlobalSpeed(); // the final truth, after every queued write landed
  });
  await gspeedSaveChain;
}

function pageOverride(tabId) {
  if (pendingPageSpeed.has(tabId)) {
    const pending = pendingPageSpeed.get(tabId);
    if (pending === null) return null; // a reset is in flight
    return { url: '', rate: pending, at: 0 };
  }
  return overrides.get(tabId) ?? null;
}

async function stepPageSpeed(rec, delta) {
  if (!rec) return;
  // step FROM the observed/effective rate in exact 0.25 increments — a native
  // 1.10× becomes 1.35×, not grid-snapped (extension steps clamp, never snap)
  const current = displayedSpeed(rec);
  await setPageSpeed(rec, clampSpeed(current + delta));
}

/**
 * The rate a card should display and step from. When a speed policy is being
 * enforced anywhere (global ≠ 1.00× or this page has an override), the policy
 * value is authoritative — the page manager enforces and reports it. At the
 * factory default (global 1.00×, no override) no manager exists, so the
 * website's ACTUAL observed rate is shown instead of assuming 1.00×.
 */
function displayedSpeed(rec) {
  const ov = pageOverride(rec.tab.id);
  if (ov) return ov.rate;
  if (Math.abs(globalSpeed - 1) > 1e-9) return globalSpeed;
  const element = primaryOfProbe(rec.probe)?.element;
  return element && Number.isFinite(element.rate) && element.rate > 0 ? element.rate : globalSpeed;
}

async function setPageSpeed(rec, rate) {
  if (!rec) return;
  // optimistic: the storage event reconciles; the background validates
  notePendingPageSpeed(rec.tab.id, rate);
  overrides.set(rec.tab.id, { url: rec.tab.url, rate, at: Date.now() });
  updateRow(rec);
  try {
    await chrome.runtime.sendMessage({ type: 'mcp-speed-page', tabId: rec.tab.id, rate });
  } catch {
    // no receiver (harness): the optimistic state still shows the choice
  }
}

async function resetPageSpeed(rec) {
  if (!rec) return;
  notePendingPageSpeed(rec.tab.id, null);
  overrides.delete(rec.tab.id);
  updateRow(rec);
  try {
    await chrome.runtime.sendMessage({ type: 'mcp-speed-reset', tabId: rec.tab.id });
  } catch {
    // no receiver (harness)
  }
}

// --- boost -------------------------------------------------------------------------------

function setBoostLocal(tabId, state) {
  if (state) boostStates.set(tabId, state);
  else boostStates.delete(tabId);
  const rec = rows.get(tabId);
  // any terminal transition cancels that attempt's belt (pending → active /
  // error / cleared); a NEW attempt re-arms its own in scheduleBoostResult-
  // Timeout — a stale belt from a failed attempt must never stamp a lying
  // error over a legitimate retry
  if (rec?.beltTimer !== undefined && state?.state !== 'pending') {
    clearTimeout(rec.beltTimer);
    rec.beltTimer = undefined;
  }
  if (rec) updateRow(rec);
}

function scheduleBoostErrorClear(tabId) {
  const rec = rows.get(tabId);
  if (rec?.errorTimer !== undefined) clearTimeout(rec.errorTimer);
  const timer = setTimeout(() => {
    const cur = boostStates.get(tabId);
    if (cur?.state === 'error') setBoostLocal(tabId, undefined);
    const r = rows.get(tabId);
    if (r) r.errorTimer = undefined;
  }, BOOST_ERROR_CLEAR_MS);
  if (rec) rec.errorTimer = timer;
}

/** A start that never reports back (hung capture) must not stay pending.
    Re-armed (never stacked) per attempt — each start owns exactly one belt. */
function scheduleBoostResultTimeout(tabId) {
  const rec = rows.get(tabId);
  if (rec?.beltTimer !== undefined) clearTimeout(rec.beltTimer);
  const timer = setTimeout(() => {
    const r = rows.get(tabId);
    if (r) r.beltTimer = undefined;
    const cur = boostStates.get(tabId);
    if (cur?.state === 'pending') {
      setBoostLocal(tabId, { gain: cur.gain, state: 'error', error: 'Capture did not start' });
      scheduleBoostErrorClear(tabId);
    }
  }, BOOST_RESULT_BELT_MS);
  if (rec) rec.beltTimer = timer;
}

/**
 * Enable boost: the click lands here and the command goes to the worker,
 * which owns the whole capture flow (it calls tabCapture.getMediaStreamId in
 * the docs-blessed service-worker → offscreen consumer path; the user gesture
 * rides the extension message). Any failure lands in a truthful error state —
 * never a fake "active".
 */
async function boostEnable(rec, pct) {
  if (!rec || rec.boostStarting) return;
  rec.boostStarting = true;
  setBoostLocal(rec.tab.id, { gain: pct, state: 'pending' });
  try {
    await chrome.runtime.sendMessage({
      type: 'mcp-boost-start',
      tabId: rec.tab.id,
      gain: pct,
    });
    scheduleBoostResultTimeout(rec.tab.id);
  } catch (e) {
    setBoostLocal(rec.tab.id, { gain: pct, state: 'error', error: errText(e) });
    scheduleBoostErrorClear(rec.tab.id);
  }
  rec.boostStarting = false;
  updateRow(rec);
}

async function boostDisable(rec) {
  if (!rec) return;
  // stop means stop: no pending gain update may fire afterwards, and the
  // pipeline is released even if the start is still in flight
  if (rec.boostTimer !== undefined) {
    clearTimeout(rec.boostTimer);
    rec.boostTimer = undefined;
  }
  if (rec.beltTimer !== undefined) {
    clearTimeout(rec.beltTimer);
    rec.beltTimer = undefined;
  }
  rec.pendingBoost = null;
  rec.boostStarting = false;
  setBoostLocal(rec.tab.id, undefined);
  try {
    await chrome.runtime.sendMessage({ type: 'mcp-boost-stop', tabId: rec.tab.id });
  } catch {
    // no receiver (harness): the optimistic state still shows the reset
  }
}

// Boost results that only the offscreen document can report (its getUserMedia
// step failed after the background already accepted the start).
chrome.runtime.onMessage.addListener((msg) => {
  if (msg?.type !== 'mcp-boost-result' || msg.ok !== false) return;
  if (typeof msg.tabId !== 'number') return;
  setBoostLocal(msg.tabId, {
    gain: Number(msg.gain) || 100,
    state: 'error',
    error: String(msg.error ?? 'Capture failed'),
  });
  scheduleBoostErrorClear(msg.tabId);
});

// --- card rendering --------------------------------------------------------------------

/** Drop document-scoped reads and make every older async result stale. */
function invalidateIdentity(rec) {
  rec.identityVersion++;
  rec.adapterAction++; // an action/probe from the old document must not land here
  invalidateOperations(rec);
  rec.probe = null;
  rec.adapterState = null;
  rec.playerMuted = null;
  rec.presentMisses = 0;
  rec.mediaPlaying = null;
  rec.pip = false;
  stopPing(rec); // probe is already null, so this cannot schedule a stale last ping
}

/**
 * Fold authoritative tabs.* fields into a row. `chrome.tabs.update` resolves
 * with the post-change Tab, and focus reconciles read `chrome.tabs.get`, so
 * the mute icon (and every other tab-derived readout) reflects the browser,
 * not a possibly-missed event.
 */
function applyTabState(rec, tab) {
  if (!rec || !tab) return;
  const identityChanged =
    (tab.url !== undefined && tab.url !== rec.tab.url) ||
    (tab.title !== undefined && tab.title !== rec.tab.title);
  if (identityChanged) invalidateIdentity(rec);
  if (tab.url !== undefined) rec.tab.url = tab.url;
  if (tab.title !== undefined) rec.tab.title = tab.title;
  if (tab.favIconUrl !== undefined) rec.tab.favIconUrl = tab.favIconUrl;
  if (tab.audible !== undefined) rec.tab.audible = tab.audible;
  if (tab.mutedInfo !== undefined) rec.tab.mutedInfo = tab.mutedInfo;
  if (tab.index !== undefined) rec.tab.index = tab.index;
  updateRow(rec);
  refreshChrome();
  // The old media title/artwork and probe frame targets cannot outrank a new
  // tab title or URL. Reconcile immediately, event-driven rather than polling.
  if (identityChanged) void refreshProbe(rec);
}

/**
 * Re-read every listed tab once. Event-driven callers only (popup focus and
 * right after a mute command) — this is not a polling loop.
 */
let reconcileInFlight = null;
function reconcileTabState() {
  if (reconcileInFlight) return reconcileInFlight;
  reconcileInFlight = Promise.allSettled(
    [...rows.values()].map(async (rec) => {
      const operation = beginTabOperation(rec);
      try {
        const tab = await chrome.tabs.get(rec.tab.id);
        // A mute/navigation/removal issued after this read owns the row. Guard
        // after the await, then let any adapter re-probe own its own media token.
        if (!tabOperationCurrent(operation)) return;
        applyTabState(rec, tab);
        // Focus/return is also the adapter's revalidation point. Paused rows
        // get fresh availability here without adding a paused-card ping loop.
        if (rows.get(rec.tab.id) === rec && rec.adapter) {
          await refreshProbe(rec, { supersede: rec.identityVersion === operation.identityVersion });
        }
      } catch {
        // tab gone; tabs.onRemoved owns the cleanup
      }
    }),
  ).finally(() => {
    reconcileInFlight = null;
  });
  return reconcileInFlight;
}

/**
 * The tab's mute state as the user means it: the browser's tab mute, or the
 * boost pipeline's own mute when the browser reverts a tab mute on a captured
 * tab. The popup renders and toggles this one effective state.
 */
function effectiveTabMuted(rec) {
  return !!rec.tab.mutedInfo?.muted || boostStates.get(rec.tab.id)?.muted === true;
}

function updateRow(rec) {
  const { tab, nodes } = rec;
  // URL parsing (host + adapter lookup) is cached per row: updateRow runs on
  // every ping, and the URL only changes on navigation.
  if (rec.urlCache !== tab.url) {
    rec.urlCache = tab.url;
    rec.host = hostOf(tab.url);
    rec.adapter = adapterFor(tab.url);
  }
  const host = rec.host;

  // Two truths, kept apart: tab.audible is tab-level and arrives via events;
  // rec.mediaPlaying is element-level (a muted video plays without being
  // audible) and comes from probes, pings and our own commands. The stale
  // probe snapshot must never override a newer command or ping.
  rec.playing = !!tab.audible || rec.mediaPlaying === true;
  const probe = rec.probe ? primaryOfProbe(rec.probe) : null;

  // title: the media title when it differs from the tab title (song names),
  // otherwise the tab title
  const mediaTitle = probe?.element.title;
  const titleText =
    (mediaTitle && mediaTitle !== tab.title ? mediaTitle : tab.title) || host || 'Untitled';
  setText(nodes.title, titleText);
  setAttr(nodes.title, 'title', titleText); // free full-text tooltip for truncated titles

  const extra = rec.probe && rec.probe.elementCount > 1 ? ` · ×${rec.probe.elementCount}` : '';
  setText(nodes.site, (host || 'system page') + extra);

  // The icon SVGs are rebuilt only when their state flips: a ping that
  // changes nothing must not replace DOM nodes every second.
  if (rec.shownPlaying !== rec.playing) {
    rec.shownPlaying = rec.playing;
    nodes.playBtn.replaceChildren(icon(rec.playing ? 'pause' : 'play'));
    setAttr(nodes.playBtn, 'aria-label', rec.playing ? 'Pause' : 'Play');
  }
  const tabMuted = effectiveTabMuted(rec);
  if (rec.shownMuted !== tabMuted) {
    rec.shownMuted = tabMuted;
    nodes.muteBtn.replaceChildren(icon(tabMuted ? 'speakerX' : 'speaker'));
    setAttr(nodes.muteBtn, 'aria-label', tabMuted ? 'Unmute tab' : 'Mute tab');
  }
  // muted is a live state the user chose: the one accent this quiet pair gets
  nodes.muteBtn.classList.toggle('on', tabMuted);
  setHidden(nodes.eqMuted, !tabMuted);
  setHidden(nodes.eq, !rec.playing || tabMuted);

  nodes.li.classList.toggle('paused', !rec.playing);
  nodes.li.classList.toggle('target', tab.id === pinnedTabId);
  setText(nodes.pinBtn.querySelector('.menu-label'), tab.id === pinnedTabId ? 'Unpin target' : 'Pin as target');

  // Track adapters keep their timeline position, but only a CURRENT probe
  // with an enabled control AND its owning frame can make a button actionable.
  // Unknown/checking is deliberately disabled just like absent or no-track.
  const known = rec.adapterState;
  for (const [direction, button] of [['prev', nodes.prevBtn], ['next', nodes.nextBtn]]) {
    const state = known?.[direction] ?? null;
    const label = direction === 'prev' ? 'previous' : 'next';
    const Title = direction === 'prev' ? 'Previous' : 'Next';
    const enabled =
      !!rec.adapter &&
      state?.found === true &&
      state.disabled === false &&
      typeof state.frameId === 'number';
    setDisabled(button, !enabled);
    setAttr(
      button,
      'title',
      !rec.adapter
        ? `${Title} track — not available on this site`
        : !state
          ? `Checking ${label}-track availability…`
          : !state.found
            ? `This site has no ${label}-track control`
            : state.disabled
              ? `No ${label} track`
              : `${Title} track`,
    );
  }

  // identity: mediaSession artwork when available, favicon otherwise, letter
  // tile as the last resort
  const artUrl = rec.probe?.artwork;
  const favUrl = tab.favIconUrl;
  if (artUrl && /^(https?:|data:)/.test(artUrl)) {
    if (nodes.artwork.src !== artUrl) nodes.artwork.src = artUrl;
    nodes.artwork.hidden = false;
    nodes.artwork.onerror = () => {
      nodes.artwork.hidden = true;
      applyFavicon(favUrl);
    };
    nodes.fav.hidden = true;
    nodes.favLetter.hidden = true;
  } else {
    nodes.artwork.hidden = true;
    applyFavicon(favUrl);
  }

  function applyFavicon(url) {
    setText(nodes.favLetter, (host || titleText || '?').charAt(0).toUpperCase());
    if (url && /^(https?:|data:)/.test(url)) {
      if (nodes.fav.src !== url) nodes.fav.src = url;
      setHidden(nodes.fav, false);
      setHidden(nodes.favLetter, true);
      nodes.fav.onerror = () => {
        nodes.fav.hidden = true;
        nodes.favLetter.hidden = false;
      };
    } else {
      setHidden(nodes.fav, true);
      nodes.fav.removeAttribute('src');
      setHidden(nodes.favLetter, false);
    }
  }

  if (!nodes.li.parentNode) listEl.append(nodes.li);

  // ping loop follows playing state; the volume popover keeps it alive even
  // on paused media while it is open (its readouts must stay current);
  // stopPing syncs once when the loop stops
  const wantPing = rec.playing || rec.openPopover === 'vol';
  if (wantPing && rec.probe && !rec.ping) startPing(rec);
  if (rec.ping && !wantPing) stopPing(rec);
  syncCard(rec);
}

/** Fill a card's values from probe + policy state. The single render path. */
function syncCard(rec) {
  const n = rec.nodes;
  const disabled = !rec.probe;

  // Policy and pipeline-state readouts render even mid-drag: they are not
  // user-dragged values, and a held drag must never freeze truthful state.
  const ov = pageOverride(rec.tab.id);
  const policyActive = Math.abs(globalSpeed - 1) > 1e-9 || !!ov;
  const element = primaryOfProbe(rec.probe)?.element;
  // With no policy in force the manager is inactive, so the honest display is
  // the rate the page is ACTUALLY running (probed/pinged), not the global.
  const rate = displayedSpeed(rec);
  setText(n.rateReadout, fmtSpeed(rate));
  n.speedCluster.classList.toggle('overridden', !!ov);
  setHidden(n.rateReset, !ov);
  setAttr(
    n.speedCluster,
    'title',
    ov
      ? `Page override ${fmtSpeed(ov.rate)} — global is ${fmtSpeed(globalSpeed)}`
      : !policyActive && element && Math.abs(rate - globalSpeed) > 1e-9
        ? `Website-set rate ${fmtSpeed(rate)} — global is ${fmtSpeed(globalSpeed)}`
        : `Inherits global speed (${fmtSpeed(globalSpeed)})`,
  );

  // boost chip + popover status: truthful state only — pending, active,
  // error, or off. Starting a boost is offered for the viewed tab only
  // (tabCapture targets need the activeTab grant); an existing boost stays
  // visible and stoppable from any card.
  const bs = boostStates.get(rec.tab.id);
  const boostPct = bs?.gain ?? BOOST_MIN;
  const boostStartable = rec.tab.id === activeTabId;
  const chipReadout = n.boostBtn.querySelector('.boost-readout');
  if (bs?.state === 'pending') {
    setText(chipReadout, '…');
    n.boostBtn.classList.add('active');
    setAttr(n.boostBtn, 'title', 'Starting tab boost…');
  } else if (bs?.state === 'active') {
    setText(chipReadout, `${boostPct}%`);
    n.boostBtn.classList.add('active');
    setAttr(n.boostBtn, 'title', `Tab boost ${boostPct}% — click for controls`);
  } else {
    setText(chipReadout, '100%');
    n.boostBtn.classList.remove('active');
    setAttr(
      n.boostBtn,
      'title',
      bs?.state === 'error'
        ? `Boost failed: ${bs.error}`
        : boostStartable
          ? 'Tab volume boost'
          : 'Boost captures the tab you are viewing — switch to this tab first',
    );
  }
  setText(n.boostPopReadout, `${boostPct}%`);
  setText(n.boostStatus, bs?.state === 'error' ? bs.error : '');
  n.boostStatus.classList.toggle('error', bs?.state === 'error');
  setDisabled(n.boostReset, !bs || bs.state === 'pending');

  // the volume popover's two audio truths, rendered like every other
  // readout (not user-dragged values): tab mute is the browser's, player
  // mute is the SITE PLAYER's own state when it exposes one (a player that
  // reasserts its model makes the element a lagging copy), falling back to
  // the element. They are independent and can disagree.
  const tabMuted = effectiveTabMuted(rec);
  setText(n.tabAudioBtn.querySelector('.vs-value'), tabMuted ? 'Muted' : 'Unmuted');
  n.tabAudioBtn.classList.toggle('is-muted', tabMuted);
  setAttr(n.tabAudioBtn, 'aria-label', tabMuted ? 'Unmute tab audio' : 'Mute tab audio');
  const playerMuted =
    rec.playerMuted ?? (element ? !!element.muted : null);
  setText(
    n.playerAudioBtn.querySelector('.vs-value'),
    playerMuted === null ? '—' : playerMuted ? 'Muted' : 'Unmuted',
  );
  n.playerAudioBtn.classList.toggle('is-muted', playerMuted === true);
  setDisabled(n.playerAudioBtn, playerMuted === null);
  setAttr(
    n.playerAudioBtn,
    'aria-label',
    playerMuted === null
      ? 'Player audio unknown'
      : playerMuted
        ? 'Unmute the page player'
        : 'Mute the page player',
  );

  // Below: values the user may be holding — the render must not fight the
  // hand while a slider is dragged.
  if (rec.dragging) return;

  n.pos.disabled = n.vol.disabled = disabled;
  setDisabled(n.pipBtn, disabled);
  n.back10.disabled = n.fwd10.disabled = disabled;
  n.rateDec.disabled = n.rateInc.disabled = disabled;
  setDisabled(n.boostBtn, disabled || (!bs && !boostStartable));

  if (element) {
    const live = element.duration === -1;
    // duration null = metadata not loaded yet (NOT a live stream): the seek
    // bar stays visible but truthfully disabled until metadata arrives —
    // a loading video must not display the red LIVE tag
    const unknown = element.duration === null;
    n.timeline.classList.toggle('live', live);
    // seeking is meaningless on live streams and impossible without a
    // duration: the ±10 s buttons stay in place and truthfully disabled
    n.back10.disabled = n.fwd10.disabled = disabled || live || unknown;
    n.pos.disabled = disabled || unknown;
    if (unknown) {
      // metadata not loaded: no duration to show — '—' until the ping lands
      // the real times, at which point unknown flips to a normal timeline
      setText(n.posReadout, '—');
    }
    if (!live && !unknown) {
      setAttr(n.pos, 'max', String(Math.floor(element.duration)));
      setInputValue(n.pos, Math.floor(element.currentTime));
      setFill(n.pos);
      setText(n.posReadout, `${fmtTime(element.currentTime)} / ${fmtTime(element.duration)}`);
    }
    if (rec.openPopover === 'vol' && rec.pendingVolume === null) {
      setInputValue(n.vol, element.volume);
      setFill(n.vol);
      setText(n.volReadout, `${Math.round(element.volume * 100)}%`);
    }
    setAttr(n.volBtn, 'title', `Volume ${Math.round(element.volume * 100)}%`);
    // PiP only where it is applicable: video media
    setHidden(n.pipBtn, element.tag !== 'video');
    n.pipBtn.classList.toggle('on', !!rec.pip);
  } else {
    setText(n.posReadout, '—');
    setText(n.volReadout, '—');
    setHidden(n.pipBtn, true);
  }

  if (rec.pendingBoost === null) {
    setInputValue(n.boost, boostStates.get(rec.tab.id)?.gain ?? 100);
    setFill(n.boost);
  }
}

/** Order: pinned target, playing, then the rest; stable within groups. */
function reorder() {
  const order = [...rows.values()].sort((a, b) => {
    const rank = (r) => (r.tab.id === pinnedTabId ? 0 : r.playing ? 1 : 2);
    return rank(a) - rank(b) || a.tab.index - b.tab.index || a.tab.id - b.tab.id;
  });
  for (const rec of order) listEl.append(rec.nodes.li);
}

function refreshChrome() {
  const n = rows.size;
  emptyEl.hidden = n !== 0;
  // Resume only ever offers tabs that still exist; a closed tab silently
  // leaves the set, and an empty set returns the header to Pause all.
  if (pausedByAll) {
    for (const id of pausedByAll.keys()) if (!rows.has(id)) pausedByAll.delete(id);
    if (!pausedByAll.size) pausedByAll = null;
  }
  const anyPlaying = [...rows.values()].some((r) => r.playing);
  pauseAllBtn.disabled = !pausedByAll && !anyPlaying;
  pauseAllBtn.textContent = pausedByAll ? 'Resume' : 'Pause all';
  pauseAllBtn.title = pausedByAll
    ? 'Resume the tabs Pause all paused'
    : 'Pause media in every tab';
  const allMuted = n > 0 && [...rows.values()].every(effectiveTabMuted);
  muteAllBtn.disabled = n === 0;
  // An in-flight command owns the label until it settles, so one click always
  // flips Mute tabs -> Unmute tabs even if a row's event lands late.
  muteAllBtn.textContent = (muteAllOptimistic ?? allMuted) ? 'Unmute tabs' : 'Mute tabs';
}

/** Site-button selectors for the tab's adapter, or null when it has none. */
function siteSelectors(rec) {
  return rec.adapter ? { next: rec.adapter.nextSel, prev: rec.adapter.prevSel } : null;
}

/** One cheap pagePing on the primary frame; refreshes card readouts atomically. */
async function pingNow(rec) {
  // A full reconciliation owns the snapshot until it settles. Suppressing new
  // pings here prevents a routine 1 Hz tick from cancelling the one bounded
  // all-frame probe it may itself have requested. Existing in-flight pings are
  // already superseded by that probe's generation.
  if (!rec?.probe || rec.reprobeJob || rec.adapterJob !== null) return null;
  const operation = beginMediaOperation(rec);
  const expected = primaryOfProbe(rec.probe);
  if (!expected?.element) return null;
  const primaryFrameId = expected.frameId;
  const primaryElementId = expected.element.elementId;
  try {
    const results = await chrome.scripting.executeScript({
      target: { tabId: rec.tab.id, frameIds: [primaryFrameId] },
      func: pagePing,
      args: [siteSelectors(rec)],
    });
    if (!mediaOperationCurrent(operation)) return null;
    const envelope = results.find((r) => r.frameId === primaryFrameId) ?? results[0];
    const state = envelope?.result;
    if (!state?.present) {
      // The primary frame reports no media: count transient misses exactly as
      // before, then use the single guarded full-probe wrapper.
      if (!operation.commandPending && !rec.commandPending) {
        rec.presentMisses = (rec.presentMisses ?? 0) + 1;
        if (rec.presentMisses >= PRESENT_MISS_REPROBE) {
          rec.presentMisses = 0;
          void refreshProbe(rec);
        }
      }
      return null;
    }

    const frameMoved = envelope?.frameId !== expected.frameId;
    const identityMoved = state.elementId !== primaryElementId;
    const playbackMoved = state.playing !== expected.element.playing;
    if (frameMoved || identityMoved || playbackMoved) {
      // Never fold B's ping into A. A movement signal gets exactly one bounded
      // all-frame reconciliation; ordinary identical state remains one-frame.
      await refreshProbe(rec);
      return null;
    }

    // Read private-player state into a local. No part of the element snapshot
    // above is committed before this await and the final generation guard.
    let playerState = null;
    if (rec.adapter?.readState) {
      playerState = await execMain(rec, rec.adapter.readState, {}, operation);
      if (!mediaOperationCurrent(operation)) return null;
    }
    if (!mediaOperationCurrent(operation)) return null;

    // From here to updateRow there is no async boundary: element data, player
    // mute, adapter availability, playback and PiP commit as one transaction.
    const p = primaryOfProbe(rec.probe);
    if (!p?.element || p.frameId !== primaryFrameId || p.element.elementId !== primaryElementId) {
      await refreshProbe(rec);
      return null;
    }
    p.element.playing = state.playing;
    p.element.currentTime = state.currentTime;
    p.element.duration = state.duration;
    p.element.volume = state.volume;
    p.element.muted = !!state.muted;
    p.element.rate = state.rate;
    rec.presentMisses = 0;
    if (playerState) {
      // a page without the player surface: the element is the truth
      rec.playerMuted = typeof playerState.muted === 'boolean' ? playerState.muted : null;
    }
    if (state.siteButtons && rec.adapter) {
      // pagePing reads only the primary media frame. It may refresh that
      // frame's own capability, but must never overwrite another frame's
      // independently-owned direction with a local "not found".
      const nextState = { ...(rec.adapterState ?? {}) };
      for (const direction of ['next', 'prev']) {
        const current = nextState[direction];
        if (current?.frameId === primaryFrameId || !current?.found) {
          nextState[direction] = { ...state.siteButtons[direction], frameId: primaryFrameId };
        }
      }
      rec.adapterState = nextState;
    }
    // A read initiated while a play command was pending can refresh element
    // fields but cannot disprove that command's optimistic play/PiP state.
    if (!operation.commandPending && !rec.commandPending) {
      rec.mediaPlaying = state.playing;
      rec.pip = !!state.pip;
    }
    if (!rec.dragging) updateRow(rec);
    return state;
  } catch {
    return null;
  }
}

function startPing(rec) {
  if (rec.ping) return;
  rec.ping = setInterval(() => {
    // A hidden popup document (popup opened as a page, or backgrounded) must
    // not keep injecting pings; becoming visible reconciles through the
    // existing focus/visibility listener.
    if (document.visibilityState === 'hidden') return;
    void pingNow(rec);
  }, 1000);
}

function stopPing(rec) {
  if (rec.ping) {
    clearInterval(rec.ping);
    rec.ping = null;
  }
  if (rec.probe) void pingNow(rec); // one last sync after pause
}

// --- global actions and pinned target ------------------------------------------------

/**
 * The shared pause dispatch: mark the play state and the command ordering
 * BEFORE injecting, so any ping or probe already in flight is stale and
 * cannot flip the tab back to playing; the pending flag also covers pings
 * dispatched after the mark but racing the pause. Used by Pause all and by
 * exclusive playback's pause-others loop — the ordering rules live HERE and
 * nowhere else.
 */
async function pauseViaCommand(rec) {
  const operation = beginMediaOperation(rec);
  rec.commandPending = operation.generation;
  rec.mediaPlaying = false;
  updateRow(rec);
  try {
    // all frames: media can live in embeds outside the primary frame
    await chrome.scripting.executeScript({
      target: { tabId: rec.tab.id, allFrames: true },
      func: pagePause,
    });
  } catch {
    // tab gone; onRemoved cleans up
  } finally {
    // Only this command may clear its own pending generation. A later play
    // command remains optimistic even if this older response settled last.
    if (playCommandCurrent(rec, operation)) {
      rec.commandPending = 0;
      updateRow(rec);
    }
  }
}

async function pauseAll() {
  const targets = [...rows.values()].filter((r) => r.playing);
  // Remember exactly which element each tab was playing BEFORE pausing, so
  // Resume can play those back and nothing else (not every paused element).
  const resumable = new Map();
  for (const rec of targets) {
    const primary = primaryOfProbe(rec.probe);
    resumable.set(
      rec.tab.id,
      primary?.element ? { frameId: primary.frameId, elementId: primary.element.elementId } : null,
    );
  }
  const jobs = targets.map((rec) => pauseViaCommand(rec));
  await Promise.allSettled(jobs);
  pausedByAll = resumable;
  refreshChrome();
  reorder();
}

/** Play back only what Pause all paused, then drop the resume state. */
async function resumeAll() {
  const resumable = pausedByAll ?? new Map();
  pausedByAll = null;
  refreshChrome();
  await Promise.allSettled([...resumable].map(([tabId, target]) => resumeTab(tabId, target)));
  refreshChrome();
  reorder();
}

async function resumeTab(tabId, target) {
  const rec = rows.get(tabId);
  if (!rec) return;
  const operation = beginMediaOperation(rec);
  rec.commandPending = operation.generation;
  rec.mediaPlaying = true; // optimistic, exactly like togglePlay
  updateRow(rec);
  try {
    await chrome.scripting.executeScript({
      target:
        target?.frameId !== undefined
          ? { tabId, frameIds: [target.frameId] }
          : { tabId, allFrames: true },
      func: pagePlay,
      args: [target?.elementId !== undefined ? { elementId: target.elementId } : {}],
    });
  } catch {
    // tab gone or uninjectable: the next ping restores the known truth
  } finally {
    if (playCommandCurrent(rec, operation)) {
      rec.commandPending = 0;
      updateRow(rec);
    }
  }
}

async function muteAll() {
  const allMuted = rows.size > 0 && [...rows.values()].every(effectiveTabMuted);
  const target = !allMuted;
  muteAllOptimistic = target;
  refreshChrome();
  try {
    await Promise.allSettled(
      [...rows.values()]
        .filter((r) => effectiveTabMuted(r) !== target)
        .map(async (r) => {
          const operation = beginTabOperation(r);
          try {
            const updated = await chrome.tabs.update(r.tab.id, { muted: target });
            mirrorBoostMute(r.tab.id, target);
            if (tabOperationCurrent(operation) && updated) applyTabState(r, updated);
          } catch {
            // the browser refused (a captured tab can revert its mute); the
            // boost pipeline can still silence this tab
            mirrorBoostMute(r.tab.id, target);
          }
        }),
    );
    await reconcileTabState();
  } finally {
    muteAllOptimistic = null;
    refreshChrome();
  }
}

async function togglePin(rec) {
  if (!rec) return;
  pinnedTabId = pinnedTabId === rec.tab.id ? null : rec.tab.id;
  try {
    if (pinnedTabId === null) await chrome.storage.session.remove('target');
    else await chrome.storage.session.set({ target: pinnedTabId });
  } catch {
    // storage unavailable; pin still works for this popup session
  }
  for (const r of rows.values()) updateRow(r);
  reorder();
  updateTargetReadout();
}

function updateTargetReadout() {
  const rec = pinnedTabId !== null ? rows.get(pinnedTabId) : null;
  targetEl.textContent = rec
    ? `Target · ${hostOf(rec.tab.url) || 'system page'}`
    : 'Target none';
  targetEl.classList.toggle('set', !!rec);
}

/** Owned executeScript helper targeting the resolved primary frame. */
async function exec(rec, func, args, operation = null) {
  if (!rec?.probe) return null;
  const owned = operation ?? beginMediaOperation(rec);
  const target = targetFor(rec);
  try {
    const results = await chrome.scripting.executeScript({ target, func, args: [args] });
    // A command may have landed remotely, but its old result must not be used
    // to mutate a newer snapshot or frame target in this popup.
    if (!mediaOperationCurrent(owned)) return null;
    return results.find((r) => r.frameId === target.frameIds?.[0])?.result ?? results[0]?.result ?? null;
  } catch {
    return null;
  }
}

async function activateTab(rec) {
  if (!rec) return;
  try {
    await chrome.tabs.update(rec.tab.id, { active: true });
    if (rec.tab.windowId !== undefined) {
      await chrome.windows.update(rec.tab.windowId, { focused: true });
    }
  } catch {
    // tab or window may be gone
  }
}

function removeRow(tabId) {
  const rec = rows.get(tabId);
  if (!rec) return;
  pendingPageSpeed.delete(tabId);
  // Invalidate every read/command before clearing the snapshot. Their guards
  // also require the row to remain installed, so no response can resurrect it.
  invalidateIdentity(rec);
  rec.probe = null; // no last-sync ping on removal — dead rows stay dead
  stopPing(rec);
  if (rec.volTimer !== undefined) {
    clearTimeout(rec.volTimer);
    rec.volTimer = undefined;
  }
  if (rec.boostTimer !== undefined) {
    clearTimeout(rec.boostTimer);
    rec.boostTimer = undefined;
  }
  if (rec.errorTimer !== undefined) {
    clearTimeout(rec.errorTimer);
    rec.errorTimer = undefined;
  }
  if (rec.beltTimer !== undefined) {
    clearTimeout(rec.beltTimer);
    rec.beltTimer = undefined;
  }
  rec.nodes.li.remove();
  rows.delete(tabId);
  if (pinnedTabId === tabId) {
    pinnedTabId = null;
    void chrome.storage.session.remove('target').catch(() => {});
    updateTargetReadout();
  }
  refreshChrome();
  reorder();
}

async function togglePlay(rec, { exclusive } = {}) {
  if (!rec) return;
  if (exclusive) {
    await playExclusive(rec);
    return;
  }
  const operation = beginMediaOperation(rec);
  rec.commandPending = operation.generation;
  rec.mediaPlaying = rec.playing ? false : true;
  updateRow(rec);
  reorder();
  try {
    const results = await chrome.scripting.executeScript({ target: targetFor(rec), func: pageToggle });
    const acted = results[0]?.result?.acted === true;
    if (!acted && playCommandCurrent(rec, operation)) {
      // nothing toggled: the optimistic flip was wrong (the media vanished
      // or the tab turned uninjectable) — fall back to the known truth
      rec.mediaPlaying = null;
      updateRow(rec);
    }
  } catch {
    // Only the command that still owns play may retract its optimistic state;
    // an older response cannot roll back a newer command or document.
    if (playCommandCurrent(rec, operation)) {
      rec.mediaPlaying = null;
      updateRow(rec);
    }
  } finally {
    if (playCommandCurrent(rec, operation)) {
      rec.commandPending = 0;
      updateRow(rec);
    }
  }
}

/**
 * Exclusive playback, the Alt+click play: the chosen tab starts, every other
 * playing tab pauses. The chosen tab goes first and only a landed command
 * (the target really held playable media) triggers the pauses — an
 * uninjectable or empty target must never silence the rest.
 */
async function playExclusive(rec) {
  let played = false;
  const operation = beginMediaOperation(rec);
  rec.commandPending = operation.generation;
  try {
    const results = await chrome.scripting.executeScript({
      target: targetFor(rec),
      func: pagePlay,
    });
    played = playCommandCurrent(rec, operation) && results[0]?.result?.acted === true;
  } catch {
    played = false; // uninjectable tab; the world stays as it was
  } finally {
    if (playCommandCurrent(rec, operation)) rec.commandPending = 0;
  }
  if (!played || rows.get(rec.tab.id) !== rec || rec.identityVersion !== operation.identityVersion) return;
  rec.mediaPlaying = true;
  updateRow(rec);
  const jobs = [...rows.values()]
    .filter((r) => r !== rec && r.playing)
    .map((other) => pauseViaCommand(other));
  await Promise.allSettled(jobs);
  if (rows.get(rec.tab.id) !== rec || rec.identityVersion !== operation.identityVersion) return;
  refreshChrome();
  reorder();
}

/** Next/previous track through the site's own player buttons. */
async function runAdapter(rec, direction) {
  const capability = rec?.adapterState?.[direction];
  const selector = direction === 'next' ? rec?.adapter?.nextSel : rec?.adapter?.prevSel;
  if (
    !rec?.adapter?.transport ||
    !selector ||
    capability?.found !== true ||
    capability.disabled !== false ||
    typeof capability.frameId !== 'number'
  ) {
    return;
  }
  const tabId = rec.tab.id;
  const action = ++rec.adapterAction;
  const operation = beginMediaOperation(rec);
  rec.adapterJob = operation.generation;
  const current = () =>
    mediaOperationCurrent(operation) &&
    rec.adapterAction === action &&
    rec.adapterJob === operation.generation;

  try {
    // Do not leave the pre-click capability actionable while execution and the
    // mandatory reconciliation are in flight. Independent directions keep
    // their own state and frame ownership (plan 022 semantics stay unchanged).
    rec.adapterState = { ...(rec.adapterState ?? {}), [direction]: null };
    updateRow(rec);
    let outcome = null;
    try {
      const results = await chrome.scripting.executeScript({
        target: { tabId, frameIds: [capability.frameId] },
        func: rec.adapter.transport,
        args: [{ selector }],
      });
      outcome = results[0]?.result ?? null;
    } catch {
      // A rejected injection is an unavailable/unknown action, not a click.
      outcome = null;
    }
    if (!current()) return;

    rec.adapterState = {
      ...(rec.adapterState ?? {}),
      [direction]:
        outcome?.acted === false
          ? { found: outcome.found === true, disabled: true, frameId: capability.frameId }
          : null,
    };
    updateRow(rec);

    // The transport action and generic snapshot generations compose: this one
    // guarded full probe now owns identity/frame reconciliation, while a newer
    // action or navigation can still supersede the whole transaction.
    await refreshProbe(rec);
  } finally {
    if (rec.adapterJob === operation.generation) rec.adapterJob = null;
  }
}

async function muteTab(rec) {
  if (!rec) return;
  // Read the browser's real state before toggling: the card can be a stale
  // snapshot (the tab strip, a keyboard command or another context can mute
  // it), and a toggle computed from a stale icon would issue the wrong
  // command. One authoritative read, one update — never a repeated mute.
  const read = beginTabOperation(rec);
  let tab;
  try {
    tab = await chrome.tabs.get(rec.tab.id);
  } catch {
    return; // tab gone
  }
  if (!tabOperationCurrent(read)) return;
  const muted = !(tab.mutedInfo?.muted || boostStates.get(rec.tab.id)?.muted);
  const command = beginTabOperation(rec);
  try {
    const updated = await chrome.tabs.update(rec.tab.id, { muted });
    mirrorBoostMute(rec.tab.id, muted);
    if (tabOperationCurrent(command)) {
      applyTabState(rec, updated ?? { ...tab, mutedInfo: { muted, reason: 'extension' } });
    }
  } catch {
    // the browser refused (a captured tab can revert its mute): the boost
    // pipeline can still silence it, then the browser truth is re-read
    mirrorBoostMute(rec.tab.id, muted);
    void reconcileTabState();
  }
}

/**
 * Route an explicit mute choice into a boosted tab's chain. The pipeline owns
 * its own mute because Chrome can revert the browser tab mute on a captured
 * tab; optimistic local state keeps the icon truthful immediately.
 */
function mirrorBoostMute(tabId, muted) {
  const cur = boostStates.get(tabId);
  if (!cur) return; // no pipeline: the browser tab mute is the only channel
  setBoostLocal(tabId, { ...cur, muted });
  chrome.runtime.sendMessage({ type: 'mcp-boost-mute', tabId, muted }).catch(() => {});
}

/**
 * Toggle the NATIVE player mute of the primary element. Browser tab mute
 * (chrome.tabs.update) is a different state and is never touched here — the
 * two must be able to disagree. The write fires the standard volumechange,
 * so a listening site follows on its own; a quick ping confirms what really
 * landed and re-renders through the single render path.
 */
async function togglePlayerMute(rec) {
  if (!rec?.probe) return;
  const operation = beginMediaOperation(rec);
  const element = primaryOfProbe(rec.probe)?.element;
  if (!element) return;
  // toggle from the player's truth when one is known: a player build that
  // reasserts its own model makes the element a lagging copy
  const target = !(rec.playerMuted ?? element.muted);
  const viaApi = !!rec.adapter?.setMuted;
  if (viaApi) {
    rec.playerMuted = target; // optimistic player truth; the page read confirms
  } else {
    // the element is the only mute channel there is — write it directly
    rec.playerMuted = null;
    element.muted = target;
  }
  updateRow(rec);
  let playerOwnsMute = false;
  if (viaApi) {
    const res = await execMain(rec, rec.adapter.setMuted, { muted: target }, operation);
    if (!mediaOperationCurrent(operation)) return;
    if (res?.found && typeof res.muted === 'boolean') {
      // the player accepted (or refused) the command itself — adopt its answer
      rec.playerMuted = res.muted;
      playerOwnsMute = true;
    } else {
      // the player surface vanished mid-command: fall back to the element
      rec.playerMuted = null;
      await exec(rec, pageSetMuted, { muted: target }, operation);
      if (!mediaOperationCurrent(operation)) return;
    }
  } else {
    await exec(rec, pageSetMuted, { muted: target }, operation);
    if (!mediaOperationCurrent(operation)) return;
  }
  if (playerOwnsMute) {
    // Align the element to the player's model ONLY when the API answered:
    // after an element fallback the sync would reassert the player's old
    // state over the mute the user just made.
    await syncSitePlayer(rec, operation);
    if (!mediaOperationCurrent(operation)) return;
  }
  setTimeout(() => void pingNow(rec), 120);
}

/** MAIN-world injection into the primary frame (page-JS player APIs). */
async function execMain(rec, func, args, operation) {
  if (!rec?.probe || typeof func !== 'function') return null;
  const target = targetFor(rec);
  try {
    const results = await chrome.scripting.executeScript({
      target,
      world: 'MAIN',
      func,
      args: [args],
    });
    if (!mediaOperationCurrent(operation)) return null;
    return results.find((r) => r.frameId === target.frameIds?.[0])?.result ?? results[0]?.result ?? null;
  } catch {
    return null;
  }
}

/**
 * Give the site's own player API the element's fresh state after an
 * extension-initiated write (volume, player mute). Only hosts with a known
 * player API (adapter capability) get this MAIN-world call; it feature-
 * detects, writes only what differs, and never throws into the popup.
 */
async function syncSitePlayer(rec, operation) {
  if (!rec?.probe || !rec.adapter?.syncPlayer) return null;
  const target = targetFor(rec);
  try {
    const results = await chrome.scripting.executeScript({
      target,
      world: 'MAIN',
      func: rec.adapter.syncPlayer,
    });
    if (!mediaOperationCurrent(operation)) return null;
    return results.find((r) => r.frameId === target.frameIds?.[0])?.result ?? results[0]?.result ?? null;
  } catch {
    return null;
  }
}

/** Injection target: the primary frame when probed, all frames otherwise. */
function targetFor(rec) {
  return rec.probe
    ? { tabId: rec.tab.id, frameIds: [primaryOfProbe(rec.probe)?.frameId] }
    : { tabId: rec.tab.id, allFrames: true };
}

// --- settings -----------------------------------------------------------------------

function setSettingsOpen(open) {
  settingsOpen = open;
  settingsEl.classList.toggle('open', open);
  settingsEl.toggleAttribute('inert', !open);
  settingsBtn.setAttribute('aria-expanded', String(open));
  settingsBtn.classList.toggle('on', open);
}

/** Turning the recent list off drops the rows that existed only because of it. */
function pruneRecentOnlyRows() {
  void chrome.storage.session.remove('recent').catch(() => {});
  for (const rec of [...rows.values()]) {
    const t = rec.tab;
    // sound, muted, element-playing and pinned tabs earn their place on their own
    if (!rec.playing && !t.audible && !t.mutedInfo?.muted && t.id !== pinnedTabId) {
      removeRow(t.id);
    }
  }
}

async function changeSetting(key, value) {
  settings = await saveSettings({ ...settings, [key]: value });
  if (key === 'recentTabs' && !value) pruneRecentOnlyRows();
  return settings;
}

/** Apply the appearance preference to the whole popup surface. */
function applyTheme(theme) {
  document.documentElement.dataset.theme = THEMES.includes(theme) ? theme : 'system';
}

/** Reflect the stored preference on the segmented control. */
function renderTheme() {
  for (const btn of themeButtons) {
    btn.setAttribute('aria-checked', String(btn.dataset.themeValue === settings.theme));
  }
}

// --- probe ------------------------------------------------------------------------

/** Land a current probe result: primary truth + adapter/player state, then render. */
function applyProbe(rec, probe, operation) {
  if (!mediaOperationCurrent(operation)) return false;
  rec.probe = probe;
  // a new probe means a new document/media view: the previous player-state
  // read must not leak into this one
  rec.playerMuted = null;
  rec.presentMisses = 0;
  // A completed probe with no matching controls is explicit availability, not
  // permission to preserve the previous document's enabled state. A failed or
  // empty probe leaves unknown/checking state, which is also disabled.
  rec.adapterState = rec.adapter ? probe?.siteButtons ?? null : null;
  const primary = probe ? primaryOfProbe(probe) : null;
  // As with pings, a probe initiated while play was still pending refreshes
  // element truth without disproving the command's optimistic play/PiP state.
  if (!operation.commandPending && !rec.commandPending) {
    rec.mediaPlaying = probe ? (primary?.element.playing ?? null) : null;
    rec.pip = probe
      ? !!probe.frames.find((f) => f.frameId === rec.probe.primaryFrameId)?.pip
      : false;
  }
  updateRow(rec);
  return true;
}

async function probeTab(rec) {
  try {
    const results = await chrome.scripting.executeScript({
      target: { tabId: rec.tab.id, allFrames: true },
      func: pageProbe,
      args: [siteSelectors(rec)],
    });
    const frames = results
      .filter((r) => r.result && r.result.elements && r.result.elements.length)
      .map((r) => ({ frameId: r.frameId, ...r.result }));
    if (!frames.length) return null;
    let elementCount = 0;
    for (const f of frames) elementCount += f.elements.length;
    const primary = primaryOfProbe({ frames });
    const primaryFrameId = primary?.frameId ?? frames[0].frameId;
    // Availability and ownership are reduced independently per direction. The
    // primary frame wins ONLY when that direction is actually eligible there;
    // otherwise use the first deterministic eligible/found capability frame.
    const siteButtons = rec.adapter
      ? Object.fromEntries(
          ['next', 'prev'].map((direction) => {
            const candidates = frames
              .map((f) => ({ ...f.siteButtons?.[direction], frameId: f.frameId }))
              .filter((s) => typeof s.found === 'boolean');
            const found = candidates.filter((s) => s.found);
            const primaryEligible = found.find(
              (s) => s.frameId === primaryFrameId && s.disabled === false,
            );
            const selected = primaryEligible ?? found.find((s) => s.disabled === false) ?? found[0];
            return [
              direction,
              selected
                ? { found: true, disabled: selected.disabled === true, frameId: selected.frameId }
                : { found: false, disabled: true, frameId: null },
            ];
          }),
        )
      : null;
    return {
      frames,
      primaryFrameId,
      elementCount,
      artwork: frames.map((f) => f.artwork).find(Boolean) ?? null,
      siteButtons,
    };
  } catch {
    return null; // discarded tab, chrome:// page, sandboxed frame
  }
}

/**
 * The only full-probe/apply entry point. Duplicate triggers share a current
 * job; rec.probe is assigned only after the response passes row, document,
 * adapter-action and latest-media guards at its final async boundary.
 */
function refreshProbe(rec, { supersede = false } = {}) {
  if (!rec || rows.get(rec.tab.id) !== rec) {
    return Promise.resolve({ applied: false, probe: null });
  }
  const identityVersion = rec.identityVersion;
  const adapterAction = rec.adapterAction;
  if (
    !supersede &&
    rec.reprobeJob?.identityVersion === identityVersion &&
    rec.reprobeJob.adapterAction === adapterAction &&
    rec.reprobeJob.generation === rec.mediaGeneration
  ) {
    return rec.reprobeJob.promise;
  }
  const operation = beginMediaOperation(rec);
  const job = {
    identityVersion,
    adapterAction,
    generation: operation.generation,
    promise: null,
  };
  job.promise = (async () => {
    const probe = await probeTab(rec);
    if (!mediaOperationCurrent(operation) || rec.adapterAction !== adapterAction) {
      return { applied: false, probe: null };
    }
    if (!applyProbe(rec, probe, operation)) return { applied: false, probe: null };
    refreshChrome();
    return { applied: true, probe };
  })().finally(() => {
    if (rec.reprobeJob === job) rec.reprobeJob = null;
  });
  rec.reprobeJob = job;
  return job.promise;
}

// --- live updates while the popup is open ------------------------------------------

chrome.tabs.onUpdated.addListener((tabId, info) => {
  let rec = rows.get(tabId);
  if (!rec) {
    if (info.audible === true) {
      // media started in a tab that was silent when the popup opened
      void chrome.tabs
        .get(tabId)
        .then((tab) => {
          if (!tab || rows.has(tabId)) return;
          void adoptTab(tab);
        })
        .catch(() => {}); // tab closed before we could look
    }
    return;
  }
  // The event payload is authoritative for the fields it carries, and
  // applyTabState is the single truth path for tab-derived controls.
  applyTabState(rec, info);
});

const documentTransition = (tabId, url) => {
  const rec = rows.get(tabId);
  if (!rec) return;
  if (url !== undefined && rec.tab.url !== url) rec.tab.url = url;
  invalidateIdentity(rec);
  updateRow(rec);
  refreshChrome();
  void refreshProbe(rec);
};
chrome.webNavigation.onCommitted.addListener((info) => {
  if (info.frameId === 0) documentTransition(info.tabId, info.url);
});
chrome.webNavigation.onHistoryStateUpdated.addListener((info) => {
  if (info.frameId === 0) documentTransition(info.tabId, info.url);
});
chrome.webNavigation.onReferenceFragmentUpdated.addListener((info) => {
  if (info.frameId === 0) documentTransition(info.tabId, info.url);
});

chrome.tabs.onRemoved.addListener((tabId) => {
  removeRow(tabId);
});

// An action popup can lose and regain focus (or the popup-as-page document
// can be backgrounded). Re-read the listed tabs once on return instead of
// trusting a possibly-missed event; this is focus-driven, not a poll.
const reconcileOnReturn = () => {
  if (document.visibilityState !== 'hidden') void reconcileTabState();
};
window.addEventListener('focus', reconcileOnReturn);
document.addEventListener('visibilitychange', reconcileOnReturn);

// --- keyboard navigation -------------------------------------------------------------
//
// Arrows move focus between cards (landing on the card's play button; Tab then
// reaches the card's other controls natively), Home/End jump to first/last,
// and Left/Right seek ±10 s on the focused card. While a slider has focus,
// all four arrows belong to the slider instead. Pure convenience over the
// native tab order — every control stays reachable by Tab alone.

function rowRecords() {
  const byNode = new Map([...rows.values()].map((r) => [r.nodes.li, r]));
  return [...listEl.querySelectorAll('.row')].map((li) => byNode.get(li));
}

document.addEventListener('keydown', (e) => {
  if (e.key === 'Escape') {
    const anyPopover = [...rows.values()].some((r) => r.openPopover);
    if (anyPopover) {
      e.preventDefault();
      for (const r of rows.values()) closePopover(r);
      return;
    }
    if (settingsOpen) {
      e.preventDefault();
      setSettingsOpen(false);
      return;
    }
  }
  if (e.altKey || e.ctrlKey || e.metaKey) return;
  const recs = rowRecords();
  if (!recs.length) return;

  const active = document.activeElement;
  const onInput = active?.tagName === 'INPUT';
  const activeRow = active?.closest?.('.row');
  const idx = recs.findIndex((r) => r.nodes.li === activeRow);
  const focusPlay = (rec) => rec?.nodes.playBtn.focus();

  // all four arrows belong to a focused slider (a range input adjusts with
  // every one of them); card navigation only applies outside inputs
  if (e.key === 'ArrowDown' && !onInput) {
    e.preventDefault();
    focusPlay(recs[idx === -1 ? 0 : (idx + 1) % recs.length]);
  } else if (e.key === 'ArrowUp' && !onInput) {
    e.preventDefault();
    focusPlay(recs[idx === -1 ? recs.length - 1 : (idx - 1 + recs.length) % recs.length]);
  } else if (e.key === 'Home' && !onInput) {
    e.preventDefault();
    focusPlay(recs[0]);
  } else if (e.key === 'End' && !onInput) {
    e.preventDefault();
    focusPlay(recs[recs.length - 1]);
  } else if ((e.key === 'ArrowLeft' || e.key === 'ArrowRight') && !onInput && idx !== -1) {
    const rec = recs[idx];
    const element = primaryOfProbe(rec.probe)?.element;
    if (element && Number.isFinite(element.duration) && element.duration >= 0) {
      e.preventDefault();
      void exec(rec, pageSeekBy, { seconds: e.key === 'ArrowRight' ? 10 : -10 });
      setTimeout(() => void pingNow(rec), 120);
    }
  }
});

async function adoptTab(tab) {
  const rec = makeRow(tab);
  reorder();
  const { applied } = await refreshProbe(rec);
  if (!applied) return;
  refreshChrome();
}

// --- init ----------------------------------------------------------------------------

function buildHints() {
  if (/Mac/.test(navigator.userAgent)) {
    hintsEl.textContent = '⌥⇧P Pause all · ⌥⇧M Mute tabs';
    return;
  }
  hintsEl.replaceChildren(
    ...['Alt+Shift+P', ' pause all · ', 'Alt+Shift+M', ' mute tabs'].map((t, i) =>
      i % 2 === 0 ? Object.assign(document.createElement('kbd'), { textContent: t }) : document.createTextNode(t),
    ),
  );
}

async function init() {
  buildHints();
  pauseAllBtn.addEventListener('click', () => void (pausedByAll ? resumeAll() : pauseAll()));
  muteAllBtn.addEventListener('click', () => void muteAll());
  const [tabs, stored] = await Promise.all([
    chrome.tabs.query({}),
    chrome.storage.session.get(['target', 'recent', 'speedOverrides', 'boosts']).catch(() => ({})),
  ]);
  settings = await loadSettings();
  applyTheme(settings.theme);
  renderTheme();
  globalSpeed = await loadGlobalSpeed();
  overrides = new Map(
    Object.entries(
      stored.speedOverrides && typeof stored.speedOverrides === 'object' ? stored.speedOverrides : {},
    ).map(([k, v]) => [Number(k), v]),
  );
  boostStates = new Map(
    Object.entries(
      stored.boosts && typeof stored.boosts === 'object' ? stored.boosts : {},
    ).map(([k, v]) => [Number(k), v]),
  );
  settingsBtn.addEventListener('click', () => setSettingsOpen(!settingsOpen));
  for (const [key, input] of Object.entries(settingInputs)) {
    input.checked = settings[key];
    input.addEventListener('change', () => void changeSetting(key, input.checked));
  }
  for (const btn of themeButtons) {
    btn.addEventListener('click', () => {
      const theme = btn.dataset.themeValue;
      if (settings.theme === theme) return;
      // optimistic repaint; storage confirms through its change event
      settings = { ...settings, theme };
      applyTheme(theme);
      renderTheme();
      void changeSetting('theme', theme).then(() => {
        applyTheme(settings.theme);
        renderTheme();
      });
    });
  }
  gspeedDec.addEventListener('click', () => void changeGlobalSpeed(globalSpeed - SPEED_STEP));
  gspeedInc.addEventListener('click', () => void changeGlobalSpeed(globalSpeed + SPEED_STEP));
  gspeedReset.addEventListener('click', () => void changeGlobalSpeed(SPEED_DEFAULT));
  renderGlobalSpeed();

  pinnedTabId = typeof stored.target === 'number' ? stored.target : null;
  const recentIds = Array.isArray(stored.recent)
    ? stored.recent.filter((n) => typeof n === 'number')
    : [];

  // keep popup state in sync with the stores the background owns: global
  // speed, page overrides, boost truth, and the pinned target
  chrome.storage.onChanged.addListener((changes, area) => {
    if (area === 'local' && changes.settings) {
      // another popup context (or a manual write) changed a preference:
      // adopt the stored truth and repaint the surface
      void loadSettings().then((s) => {
        settings = s;
        applyTheme(s.theme);
        renderTheme();
        for (const [key, input] of Object.entries(settingInputs)) input.checked = s[key];
      });
    }
    if (area === 'local' && changes.speed) {
      // while our own serialized writes are in flight, an event carrying an
      // older value is a late echo of an earlier click — never a newer truth
      if (gspeedWritesPending > 0) return;
      globalSpeed = clampSpeed(changes.speed.newValue);
      renderGlobalSpeed();
      for (const r of rows.values()) updateRow(r);
    }
    if (area === 'session' && changes.speedOverrides) {
      const next = new Map(
        Object.entries(changes.speedOverrides.newValue ?? {}).map(([k, v]) => [Number(k), v]),
      );
      // the user's latest optimistic choice outranks a late echo of an
      // earlier page-speed command; a matching event confirms and clears it
      for (const [tabId, pending] of pendingPageSpeed) {
        const incoming = next.get(tabId);
        const confirmed =
          pending === null ? !incoming : !!incoming && Math.abs(incoming.rate - pending) < 1e-9;
        if (confirmed) pendingPageSpeed.delete(tabId);
        else if (pending === null) next.delete(tabId);
        else next.set(tabId, { url: incoming?.url ?? '', rate: pending, at: Date.now() });
      }
      overrides = next;
      renderGlobalSpeed();
      for (const r of rows.values()) updateRow(r);
    }
    if (area === 'session' && changes.boosts) {
      boostStates = new Map(
        Object.entries(changes.boosts.newValue ?? {}).map(([k, v]) => [Number(k), v]),
      );
      for (const r of rows.values()) updateRow(r);
    }
    if (area !== 'session' || !('target' in changes)) return;
    const v = changes.target.newValue;
    const next = typeof v === 'number' ? v : null;
    if (next !== pinnedTabId) {
      pinnedTabId = next;
      for (const r of rows.values()) updateRow(r);
      reorder();
    }
    updateTargetReadout();
  });

  // the viewed tab decides where boost may START (tabCapture targets need the
  // activeTab grant — only the viewed tab carries it). Real popups close when
  // focus moves, so this mostly matters for the popup-as-page test context.
  try {
    const [current] = await chrome.tabs.query({ active: true, currentWindow: true });
    activeTabId = typeof current?.id === 'number' ? current.id : null;
  } catch {
    activeTabId = null;
  }
  chrome.tabs.onActivated?.addListener?.(({ tabId }) => {
    activeTabId = tabId;
    for (const r of rows.values()) updateRow(r);
  });

  // ask the background to reconcile speed enforcement and the boost pipeline
  // once while we show the list — closes the gap for pages that predate the
  // worker's last wake
  chrome.runtime.sendMessage({ type: 'mcp-speed-sync' }).catch(() => {});

  // candidates: sounding tabs, muted tabs, the pinned target, and tabs that
  // played recently this session (so paused media stays resumable, like
  // Chrome's own media panel). Probes settle which of these really hold media.
  const candidates = tabs.filter((t) => {
    if (t.id === undefined) return false;
    return (
      t.audible ||
      (t.mutedInfo?.muted && /^https?:/.test(t.url ?? '')) ||
      t.id === pinnedTabId ||
      recentIds.includes(t.id)
    );
  });
  for (const tab of candidates) makeRow(tab);
  reorder();
  refreshChrome();
  updateTargetReadout();

  // Probe candidates in parallel; enrich rows as each lands. Tabs that turn
  // out to hold no media leave the list — and leave the recent list too, so
  // it only ever names real media tabs. Audible and pinned tabs stay even
  // without media (uninjectable pages, paused-live edge cases).
  await Promise.all(
    [...rows.values()].map(async (rec) => {
      const { applied, probe } = await refreshProbe(rec);
      if (!applied) return;
      const keepWithoutMedia = rec.tab.audible || rec.tab.id === pinnedTabId;
      if (!probe && !keepWithoutMedia) {
        removeRow(rec.tab.id);
        void pruneRecent(rec.tab.id);
        return;
      }
      refreshChrome();
    }),
  );

  // Opt-in auto-pause, strictly after the probes settle: the pause command
  // then can never race a probe snapshot back into phantom playing state,
  // and the rows show what was playing the instant the popup opened.
  if (settings.autoPauseOnOpen) await pauseAll();
  reorder();
}

async function pruneRecent(tabId) {
  try {
    const { recent } = await chrome.storage.session.get('recent');
    if (!Array.isArray(recent) || !recent.includes(tabId)) return;
    await chrome.storage.session.set({ recent: recent.filter((id) => id !== tabId) });
  } catch {
    // storage unavailable; the next open just probes a stale id once
  }
}

void init();
