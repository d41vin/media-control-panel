// Browser harness runner: loads the two mock pages in a real headless
// browser — Google Chrome by default, Edge via MCP_BROWSER=edge — and reports
// their results. No extension is installed here: the pages run the real
// background.js / popup.js against an in-memory chrome.* mock.
//
//   node scripts/harness.mjs     (also: npm run harness)
//
//   - test/background-mock.html runs its assertions on load and encodes the
//     outcome in document.title ("PASS (n) — background harness" / "FAILED (n)").
//   - test/popup-mock.html drives the real popup UI against the mock browser;
//     it has no assertions — the runner fails on any page exception or console
//     error while it runs.
//
// Exits non-zero on any failure.

import { spawn } from 'node:child_process';
import { mkdtempSync, existsSync } from 'node:fs';
import { assertDebugPortFree, browserName, browserPath as browserPathOf, browserVersion, cleanupBrowserRig, ensureExtension, extensionArgs } from './browser.mjs';
import { tmpdir } from 'node:os';
import { join, resolve, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const PORT = 9227;
const SERVE_PORT = 8080;

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

class Cdp {
  constructor(ws) {
    this.ws = ws;
    this.id = 0;
    this.pending = new Map();
    this.pageErrors = [];
    ws.addEventListener('message', (ev) => {
      const msg = JSON.parse(ev.data);
      if (msg.id && this.pending.has(msg.id)) {
        const { resolve, reject } = this.pending.get(msg.id);
        this.pending.delete(msg.id);
        msg.error ? reject(new Error(msg.error.message)) : resolve(msg.result);
      } else if (msg.method === 'Runtime.exceptionThrown') {
        const d = msg.params.exceptionDetails;
        const text = String(d.exception?.description ?? d.text);
        // Edge injects its own password-manager script into pages; its errors
        // are browser-internal noise, not the harness page's code
        if (/passwordalert is not defined/i.test(text)) return;
        // Other extensions Edge/Chrome inject into every page (password
        // managers, built-in helpers) can throw too; their chrome-extension://
        // frames are not this harness's code. The harness pages are http
        // origins, so any such frame is external noise.
        if (d.stackTrace?.callFrames?.some((f) => (f.url ?? '').startsWith('chrome-extension://'))) return;
        // a thrown non-Error (bare object) has no useful description: keep the
        // preview properties and the top stack frame so it is still traceable
        const preview = d.exception?.preview?.properties?.map((p) => `${p.name}=${p.value}`).join(', ');
        const frame = d.stackTrace?.callFrames?.[0];
        const where = frame ? ` at ${frame.functionName || '<anonymous>'} (${frame.url}:${frame.lineNumber + 1}:${frame.columnNumber + 1})` : '';
        this.pageErrors.push(`${text}${preview ? ` {${preview}}` : ''}${where}`.slice(0, 400));
      } else if (msg.method === 'Runtime.consoleAPICalled' && msg.params.type === 'error') {
        const text = msg.params.args
          .map((a) => a.value ?? a.description ?? a.preview?.properties?.map((p) => `${p.name}=${p.value}`).join(',') ?? a.type)
          .join(' ');
        if (/passwordalert is not defined/i.test(text)) return;
        this.pageErrors.push(text.slice(0, 400));
      }
    });
  }
  send(method, params = {}, sessionId, timeoutMs = 20000) {
    const id = ++this.id;
    const payload = { id, method, params };
    if (sessionId) payload.sessionId = sessionId;
    return new Promise((resolve, reject) => {
      this.pending.set(id, { resolve, reject });
      this.ws.send(JSON.stringify(payload));
      setTimeout(() => {
        if (this.pending.has(id)) {
          this.pending.delete(id);
          reject(new Error(`CDP timeout: ${method}`));
        }
      }, timeoutMs);
    });
  }
}

async function evalIn(cdp, sessionId, expression, awaitPromise = false, timeoutMs = 20000) {
  const r = await cdp.send(
    'Runtime.evaluate',
    { expression, returnByValue: true, awaitPromise },
    sessionId,
    timeoutMs,
  );
  if (r.exceptionDetails) {
    throw new Error(`eval failed: ${r.exceptionDetails.exception?.description ?? r.exceptionDetails.text}`);
  }
  return r.result?.value;
}

async function waitFor(fn, ms = 15000, step = 250) {
  const t0 = Date.now();
  for (;;) {
    try {
      const v = await fn();
      if (v) return v;
    } catch {
      // keep polling
    }
    if (Date.now() - t0 > ms) throw new Error('waitFor: condition not met in time');
    await sleep(step);
  }
}

/**
 * Run one background-style harness page (asserts on load, encodes the
 * outcome in document.title, renders .pass/.fail divs) and print its lines.
 * Used for background-mock.html and the background-restart.html scenarios.
 */
async function runHarnessPage(cdp, url, label) {
  const target = await cdp.send('Target.createTarget', { url });
  const session = (await cdp.send('Target.attachToTarget', { targetId: target.targetId, flatten: true })).sessionId;
  await cdp.send('Runtime.enable', {}, session);
  let lastProgress = '';
  const title = await waitFor(
    () =>
      evalIn(cdp, session, `document.title`).then((t) => {
        if (t !== lastProgress) {
          lastProgress = t;
          console.log('  ..', String(t).slice(0, 110));
        }
        return /^(PASS|FAILED) \(/.test(t) ? t : null;
      }),
    120000,
  ).catch((e) => {
    // surface what the page reported instead of failing blind
    const errs = cdp.pageErrors.join('\n  ');
    throw new Error(`${label} never finished: ${e.message}\n  page errors:\n  ${errs}`);
  });
  const lines = await evalIn(
    cdp,
    session,
    `[...document.querySelectorAll('.pass, .fail')].map(d => d.className + ' ' + d.textContent.trim())`,
  );
  for (const line of lines) console.log(`  ${line}`);
  return { title, lines };
}

async function main() {
  const server = spawn(process.execPath, [join(ROOT, 'serve.mjs')], { stdio: 'ignore' });
  const profile = mkdtempSync(join(tmpdir(), 'mcp-harness-'));
  console.log(`temporary profile: ${profile}`);
  let browserProcess = null;
  let ws = null;
  let cdp = null;
  let failed = false;

  try {
    // a zombie browser from a killed/failed run holds the debug port; attaching
    // to it would drive a stale session (old tabs, old extension) and produce
    // phantom assertions — refuse to run instead
    await assertDebugPortFree(PORT);
    await waitFor(async () => {
      const r = await fetch(`http://127.0.0.1:${SERVE_PORT}/test/background-mock.html`);
      return r.ok;
    }, 8000);

    const browserPath = browserPathOf();
    console.log(`browser: ${browserName()} ${browserVersion(browserPath) ?? '(version unknown)'} — ${browserPath}`);
    browserProcess = spawn(
      browserPath,
      [
        '--headless=new',
        `--remote-debugging-port=${PORT}`,
        `--user-data-dir=${profile}`,
        '--no-first-run',
        '--no-default-browser-check',
        // the mock pages are background targets: without these, Chromium
        // clamps their timers to >=1 s and the delayed-operation tests crawl
        '--disable-background-timer-throttling',
        '--disable-backgrounding-occluded-windows',
        '--disable-renderer-backgrounding',
        '--autoplay-policy=no-user-gesture-required',
        'about:blank',
      ],
      { stdio: 'ignore' },
    );

    const wsUrl = await waitFor(async () => {
      const r = await fetch(`http://127.0.0.1:${PORT}/json/version`);
      const j = await r.json();
      return j.webSocketDebuggerUrl;
    }, 30000);
    ws = new WebSocket(wsUrl);
    await new Promise((res, rej) => {
      ws.addEventListener('open', res);
      ws.addEventListener('error', rej);
    });
    cdp = new Cdp(ws);

    // --- background command + speed harness --------------------------------
    const bg = await cdp.send('Target.createTarget', {
      url: `http://127.0.0.1:${SERVE_PORT}/test/background-mock.html`,
    });
    const bgSession = (await cdp.send('Target.attachToTarget', { targetId: bg.targetId, flatten: true })).sessionId;
    await cdp.send('Runtime.enable', {}, bgSession);
    // temporary MCPDBG diagnostics from the page (worker + offscreen) print inline
    cdp.ws.addEventListener('message', (ev) => {
      try {
        const msg = JSON.parse(ev.data);
        if (msg.method === 'Runtime.consoleAPICalled') {
          const text = msg.params.args.map((a) => a.value ?? a.description ?? '').join(' ');
          if (text.includes('MCPDBG')) console.log('  BG:', text.slice(0, 220));
        }
      } catch {}
    });
    let lastProgress = '';
    const bgTitle = await waitFor(
      () =>
        evalIn(cdp, bgSession, `document.title`).then((t) => {
          if (t !== lastProgress) {
            lastProgress = t;
            console.log('  ..', String(t).slice(0, 110));
          }
          return /^(PASS|FAILED) \(/.test(t) ? t : null;
        }),
      120000,
    ).catch((e) => {
      // surface what the page reported instead of failing blind
      const errs = cdp.pageErrors.join('\n  ');
      throw new Error(`background-mock never finished: ${e.message}\n  page errors:\n  ${errs}`);
    });
    const bgResults = await evalIn(
      cdp,
      bgSession,
      `[...document.querySelectorAll('.pass, .fail')].map(d => d.className + ' ' + d.textContent.trim())`,
    );
    for (const line of bgResults) console.log(`  ${line}`);
    if (!bgTitle.startsWith('PASS')) {
      failed = true;
      console.error(`FAIL  background-mock: ${bgTitle}`);
    } else {
      console.log(`  ok  background-mock: ${bgTitle}`);
    }

    // --- background cold-start / restart scenarios ----------------------------
    // Each page loads a FRESH module instance against a pre-seeded session —
    // the deterministic stand-in for a worker restart (a page cannot re-import
    // a module with fresh state).
    for (const [url, label] of [
      [`http://127.0.0.1:${SERVE_PORT}/test/background-restart.html?scenario=cold-race`, 'background-restart cold-race'],
      [`http://127.0.0.1:${SERVE_PORT}/test/background-restart.html?scenario=restart-reconcile&doc=1`, 'background-restart reconcile (doc live)'],
      [`http://127.0.0.1:${SERVE_PORT}/test/background-restart.html?scenario=restart-reconcile&doc=0`, 'background-restart reconcile (doc gone)'],
    ]) {
      const { title } = await runHarnessPage(cdp, url, label);
      if (!title.startsWith('PASS')) {
        failed = true;
        console.error(`FAIL  ${label}: ${title}`);
      } else {
        console.log(`  ok  ${label}: ${title}`);
      }
    }

    // --- popup mock harness (smoke: real popup.js against the mock) ----------
    const pm = await cdp.send('Target.createTarget', {
      url: `http://127.0.0.1:${SERVE_PORT}/test/popup-mock.html`,
    });
    const pmSession = (await cdp.send('Target.attachToTarget', { targetId: pm.targetId, flatten: true })).sessionId;
    await cdp.send('Runtime.enable', {}, pmSession);
    // rows, probes and fake background traffic settle asynchronously; poll for
    // the first row instead of a fixed sleep (init time varies with machine
    // load, and the interactions below assume a row exists)
    const pmReady = await waitFor(
      () => evalIn(cdp, pmSession, `document.querySelectorAll('.row').length >= 1`),
      30000,
    ).catch(() => false);
    await sleep(600); // probes + first ping pass
    const pmRows = await evalIn(cdp, pmSession, `document.querySelectorAll('.row').length`);
    if (!pmReady || pmRows < 1) {
      console.error('FAIL  popup-mock never produced a row');
      failed = true;
    }
    // exercise the visible interactions once: global speed + a card stepper
    const pmState = await evalIn(
      cdp,
      pmSession,
      `(async () => {
         // every popover starts collapsed → inert from creation
         const initialInert = [...document.querySelectorAll('.popover')].every((p) => p.hasAttribute('inert'));
         document.getElementById('gspeed-inc').click();
         await new Promise((r) => setTimeout(r, 150));
         const rows = [...document.querySelectorAll('.row')];
         const withMedia = rows.find((r) => !r.querySelector('.rate-dec').disabled);
         if (withMedia) {
           withMedia.querySelector('.rate-inc').click();
           await new Promise((r) => setTimeout(r, 150));
         }
         // appearance: all three preferences repaint through html[data-theme]
         document.getElementById('settings-toggle').click();
         const theme = {};
         for (const value of ['dark', 'light', 'system']) {
           document.querySelector('[data-theme-value="' + value + '"]').click();
           await new Promise((r) => setTimeout(r, 80));
           theme[value] = {
             attr: document.documentElement.dataset.theme,
             paper: (() => { const p = document.createElement('span'); p.style.color = 'var(--paper)'; document.body.append(p); const c = getComputedStyle(p).color; p.remove(); return c; })(),
             stored: (await chrome.storage.local.get('settings')).settings?.theme,
           };
         }
         // slider increments
         const first = document.querySelector('.row');
         const volStep = first.querySelector('.vol').step;
         const boostStep = first.querySelector('.boost').step;
         // quick mute must stay muted while the ping loop runs
         first.querySelector('.mute').click();
         await new Promise((r) => setTimeout(r, 3300));
         const mute = {
           aria: first.querySelector('.mute').getAttribute('aria-label'),
           badge: !first.querySelector('.eq-muted').hidden,
           browser: chrome._mock.tabs.get(1).mutedInfo.muted,
         };
         first.querySelector('.mute').click();
         await new Promise((r) => setTimeout(r, 200));
         mute.afterUnmute = first.querySelector('.mute').getAttribute('aria-label');
         // volume popover: the two independent audio truths, and the
         // player-audio toggle writing the element (not the tab)
         first.querySelector('.vol-btn').click();
         await new Promise((r) => setTimeout(r, 250));
         const audioTruths = {
           tab: first.querySelector('.vol-state.tab-audio .vs-value').textContent,
           player: first.querySelector('.vol-state.player-audio .vs-value').textContent,
         };
         first.querySelector('.vol-state.player-audio').click();
         await new Promise((r) => setTimeout(r, 350));
         audioTruths.playerAfterToggle =
           first.querySelector('.vol-state.player-audio .vs-value').textContent;
         audioTruths.elementMuted = chrome._mock.tabs.get(1)._elements[0].muted;
         audioTruths.tabStillUnmuted = !chrome._mock.tabs.get(1).mutedInfo.muted;
         first.querySelector('.vol-state.player-audio').click();
         await new Promise((r) => setTimeout(r, 350));
         audioTruths.playerRestored =
           first.querySelector('.vol-state.player-audio .vs-value').textContent;
         audioTruths.elementRestored = chrome._mock.tabs.get(1)._elements[0].muted;
         // a volume change on an adapter-host row also invokes the MAIN-world
         // player-API sync — the private-player channel (the YouTube case)
         const volMove = first.querySelector('.vol');
         volMove.value = '0.45';
         volMove.dispatchEvent(new Event('input', { bubbles: true }));
         volMove.dispatchEvent(new Event('change', { bubbles: true }));
         await new Promise((r) => setTimeout(r, 500));
         audioTruths.playerSyncWired = chrome._mock.scriptingCalls.some(
           (c) => c.func === 'ytSyncPlayer' && c.world === 'MAIN' && c.target.tabId === 1,
         );
         // closed popovers are inert (out of the tab order and the a11y
         // tree); the open one is interactive; click-away re-inerts all
         const popInert = (() => {
           const pops = [...document.querySelectorAll('.popover')];
           const openPop = pops.find((p) => p.classList.contains('open'));
           const openOk =
             !!openPop &&
             !openPop.hasAttribute('inert') &&
             pops.filter((p) => p !== openPop).every((p) => p.hasAttribute('inert'));
           document.body.click();
           const closedOk = pops.every((p) => p.hasAttribute('inert'));
           return { openOk, closedOk, initialInert };
         })();
         return {
           rows: rows.length,
           gspeed: document.getElementById('gspeed-value').textContent,
           overridden: rows.some((r) => r.querySelector('.speed-cluster').classList.contains('overridden')),
           theme,
           volStep,
           boostStep,
           mute,
           audioTruths,
           popInert,
         };
       })()`,
      true,
    );
    // --- songs view UI smoke -----------------------------------------------------
    // The view switch, history rendering, search filter, row actions, export
    // menu and clear-all confirm all run against the real popup DOM.
    const songsUi = await evalIn(
      cdp,
      pmSession,
      `(async () => {
         const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
         const now = Date.now();
         await chrome.storage.local.set({ songHistory: [
           { id: 's1', title: 'Song One', artist: 'Artist One', album: 'Album', art: null,
             links: { shazam: 'https://www.shazam.com/track/1' }, service: 'shazam',
             sourceUrl: 'https://www.youtube.com/watch?v=x', tabTitle: 'YouTube', positionSec: 12, at: now },
           { id: 's2', title: '=Formula', artist: '@Artist', album: '', art: null, links: {},
             service: 'shazam', sourceUrl: 'https://open.spotify.com/track/2', tabTitle: 'Spotify', positionSec: 0, at: now - 1000 },
         ] });
         await sleep(50);
         document.getElementById('identify-toggle').click();
         await sleep(50);
         const open = !document.getElementById('songs-view').hidden && document.getElementById('media-view').hidden;
         const rows = document.querySelectorAll('.song-row').length;
         const firstTitle = document.querySelector('.song-row .song-title')?.textContent;
         document.querySelector('.song-row .song-more').click();
         const marks = await (async () => {
           const end = Date.now() + 5000;
           const read = () => [...document.querySelectorAll('.brandmark > svg')].map((s) => {
             const sr = s.getBoundingClientRect();
             const gr = (s.querySelector('g') ?? s.firstElementChild ?? s).getBoundingClientRect();
             const visible =
               Math.min(sr.right, gr.right) > Math.max(sr.left, gr.left) &&
               Math.min(sr.bottom, gr.bottom) > Math.max(sr.top, gr.top);
             return { rw: Math.round(sr.width), rh: Math.round(sr.height), hw: Math.round(s.parentElement?.getBoundingClientRect().width ?? 0), visible };
           });
           while (Date.now() < end) {
             if (document.querySelectorAll('.brandmark > svg').length === 4) break;
             await sleep(50);
           }
           return read();
         })();
         const themeColors = await (async () => {
           const root = document.documentElement;
           const out = {};
           for (const theme of ['light', 'dark']) {
             root.dataset.theme = theme;
             await sleep(30);
             const mark = document.querySelector('.brandmark svg');
             const row = document.querySelector('.song-row');
             out[theme] = {
               mark: mark ? getComputedStyle(mark).color : null,
               row: row ? getComputedStyle(row).backgroundColor : null,
               card: getComputedStyle(document.querySelector('.match-card') ?? row).borderColor,
             };
           }
           root.dataset.theme = 'system';
           return out;
         })();
         await sleep(30);
         const actions = [...document.querySelectorAll('.song-row .song-actions .menu-item')].map((b) => b.getAttribute('aria-label') ?? b.textContent.trim());
         document.querySelector('.song-row .song-more').click();
         const search = document.getElementById('songs-search');
         search.value = 'Formula';
         search.dispatchEvent(new Event('input', { bubbles: true }));
         await sleep(30);
         const filtered = document.querySelectorAll('.song-row').length;
         document.getElementById('songs-export').click();
         const exportOpen = !document.getElementById('songs-export-menu').hidden;
         document.getElementById('songs-export').click();
         document.getElementById('history-clear').click();
         const confirmShown = !document.getElementById('history-confirm').hidden;
         document.getElementById('history-clear-no').click();
         document.getElementById('songs-back').click();
         const back = !document.getElementById('media-view').hidden && document.getElementById('songs-view').hidden;
         return { open, rows, firstTitle, marks, themeColors, filtered, actions, exportOpen, confirmShown, back };
       })()`,
      true,
    );
    const songsUiOk =
      songsUi?.open === true &&
      songsUi.rows === 2 &&
      songsUi.firstTitle === 'Song One' &&
      songsUi.filtered === 1 &&
      songsUi.actions?.includes('Copy') &&
      songsUi.actions?.includes('Shazam') &&
      songsUi.actions?.includes('Source') &&
      songsUi.actions?.includes('Delete') &&
      songsUi.marks?.length === 4 &&
      songsUi.marks.every((m) => m.visible === true && m.rw > 20 && m.rh > 5) &&
      new Set(songsUi.marks.map((m) => m.hw)).size === 1 &&
      songsUi.marks[0].hw > 20 &&
      songsUi.themeColors?.light?.mark === 'rgb(15, 16, 17)' &&
      songsUi.themeColors?.dark?.mark === 'rgb(229, 229, 230)' &&
      songsUi.themeColors?.light?.row !== songsUi.themeColors?.dark?.row &&
      songsUi.exportOpen === true &&
      songsUi.confirmShown === true &&
      songsUi.back === true;
    if (!songsUiOk) {
      failed = true;
      console.error(`FAIL  popup songs view: ${JSON.stringify(songsUi)}`);
    } else {
      console.log(`  ok  popup songs view: switches views, renders/filters history, row actions, export menu and clear-all confirm (marks ${JSON.stringify(songsUi.marks)})`);
    }

    // boost UI in its OWN evaluate (the belt-fairness scenario runs ~16 s in
    // the page — past the default CDP timeout for a single evaluate)
    const boost = await evalIn(
      cdp,
      pmSession,
      `(async () => {
         const first = document.querySelector('.row');
         first.querySelector('.boost-btn').click();
         await new Promise((r) => setTimeout(r, 150));
         const out = {};
         const bslider = first.querySelector('.boost');
         bslider.value = '250';
         bslider.dispatchEvent(new Event('input', { bubbles: true }));
         await new Promise((r) => setTimeout(r, 300));
         out.activeGain = (await chrome.storage.session.get('boosts')).boosts?.[1]?.gain;
         bslider.value = '300';
         bslider.dispatchEvent(new Event('input', { bubbles: true }));
         await new Promise((r) => setTimeout(r, 300));
         out.gainMoved = (await chrome.storage.session.get('boosts')).boosts?.[1]?.gain;
         first.querySelector('.boost-reset').click();
         await new Promise((r) => setTimeout(r, 200));
         out.stopped = !(await chrome.storage.session.get('boosts')).boosts?.[1];
         // belt fairness: attempt 1 fails fast (belt-1 armed at t≈0, deadline
         // t≈15); attempt 2 starts ~1 s later and is HELD pending — pre-fix,
         // belt-1 fires at t≈15 over the legitimately pending attempt and
         // stamps "Capture did not start"; post-fix, attempt 2 re-armed the
         // belt (belt-1 gone) and the start lands before attempt 2's own belt
         chrome._mock.boostFailNext = true;
         bslider.value = '150';
         bslider.dispatchEvent(new Event('input', { bubbles: true }));
         await new Promise((r) => setTimeout(r, 150));
         out.failText = first.querySelector('.boost-status').textContent;
         await new Promise((r) => setTimeout(r, 850)); // attempt 2 ~1 s after attempt 1
         chrome._mock.boostHoldPending = true;
         bslider.value = '160';
         bslider.dispatchEvent(new Event('input', { bubbles: true }));
         await new Promise((r) => setTimeout(r, 150));
         out.retryPending = first.querySelector('.boost-readout').textContent === '…';
         const errorsSeen = new Set();
         const releaseAt = Date.now() + 14200; // before attempt 2's own belt (≈16 s)
         while (Date.now() < releaseAt) {
           errorsSeen.add(first.querySelector('.boost-status').textContent);
           await new Promise((r) => setTimeout(r, 400));
         }
         chrome._mock.boostHoldPending = false; // the start lands, pipeline goes active
         const beltDeadline = Date.now() + 4000;
         while (Date.now() < beltDeadline) {
           errorsSeen.add(first.querySelector('.boost-status').textContent);
           const st = (await chrome.storage.session.get('boosts')).boosts?.[1];
           if (st?.state === 'active') break;
           await new Promise((r) => setTimeout(r, 300));
         }
         out.noLyingError = !errorsSeen.has('Capture did not start');
         out.finalActive = (await chrome.storage.session.get('boosts')).boosts?.[1]?.state === 'active';
         first.querySelector('.boost-reset').click();
         await new Promise((r) => setTimeout(r, 200));
         return out;
       })()`,
      true,
      45000,
    );
    // popup state reliability: adapter full-probe refresh, ghost-override
    // fallback, authoritative volume commit
    const reliability = await evalIn(
      cdp,
      pmSession,
      `(async () => {
         const rowFor = (needle) =>
           [...document.querySelectorAll('.row')].find((r) =>
             r.querySelector('.t-title').textContent.includes(needle));
         const out = {};
         // adapter click refreshes the card even when paused through a full
         // probe (no ping loop runs and a ping cannot refresh track metadata)
         chrome._mock.toggle(1); // pause tab 1's element
         await new Promise((r) => setTimeout(r, 300));
         const ytRow = rowFor('Big Buck Bunny —');
         const callsBefore = chrome._mock.scriptingCalls.length;
         const clicksBefore = chrome._mock.tabs.get(1)._clicks.next ?? 0;
         ytRow.querySelector('.next').click();
         await new Promise((r) => setTimeout(r, 700));
         const newCalls = chrome._mock.scriptingCalls.slice(callsBefore);
         out.adapterClicked = (chrome._mock.tabs.get(1)._clicks.next ?? 0) === clicksBefore + 1;
         out.adapterProbeFollowed = newCalls.some((c) => c.func === 'pageProbe');
         chrome._mock.toggle(1); // restore playback
         await new Promise((r) => setTimeout(r, 150));
         // page-speed fallback: a command that never lands must restore the
         // stored truth, not leave a ghost override
         chrome._mock.refuseSpeedPage = true;
         const nfRow = rowFor('Netflix');
         nfRow.querySelector('.rate-inc').click();
         await new Promise((r) => setTimeout(r, 400));
         out.ghostShownOptimistic =
           nfRow.querySelector('.speed-cluster').classList.contains('overridden');
         await new Promise((r) => setTimeout(r, 3300));
         out.ghostGone = !nfRow.querySelector('.speed-cluster').classList.contains('overridden') &&
           nfRow.querySelector('.rate-reset').hidden === true;
         // the ghost never reached the store (tab 1's real override remains)
         const ovsAfter = (await chrome.storage.session.get('speedOverrides')).speedOverrides ?? {};
         out.ghostNotInStore = !ovsAfter[3];
         // volume commit adopts the applied value: the readout holds across
         // ping ticks instead of being dragged back by a straddling ping
         const vRow = rowFor('Big Buck Bunny —');
         vRow.querySelector('.vol-btn').click();
         await new Promise((r) => setTimeout(r, 250));
         const vol = vRow.querySelector('.vol');
         vol.value = '0.3';
         vol.dispatchEvent(new Event('input', { bubbles: true }));
         vol.dispatchEvent(new Event('change', { bubbles: true }));
         await new Promise((r) => setTimeout(r, 1200));
         const r1 = vRow.querySelector('.vol-readout').textContent;
         await new Promise((r) => setTimeout(r, 1200));
         const r2 = vRow.querySelector('.vol-readout').textContent;
         out.volumeStable = r1 === '30%' && r2 === '30%';
         document.body.click(); // close the popover
         return out;
       })()`,
      true,
    );
    // --- adapter contract: all six mappings + eligibility/frame/failure cases ----
    const ap = await cdp.send('Target.createTarget', {
      url: `http://127.0.0.1:${SERVE_PORT}/test/popup-mock.html?adapters=1`,
    });
    const apSession = (await cdp.send('Target.attachToTarget', { targetId: ap.targetId, flatten: true })).sessionId;
    await cdp.send('Runtime.enable', {}, apSession);
    const adapters = await evalIn(
      cdp,
      apSession,
      `(async () => {
         const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
         const until = async (fn, label) => {
           const end = Date.now() + 5000;
           let last;
           while (Date.now() < end) {
             last = fn();
             if (last) return last;
             await sleep(25);
           }
           throw new Error(label + ': last=' + JSON.stringify(last));
         };
         const rows = () => [...document.querySelectorAll('.row')];
         const rowFor = (title) => rows().find((r) => r.querySelector('.t-title').textContent === title);
         const tabFor = (title) => [...chrome._mock.tabs.values()].find((t) => t.title === title);
         const focusRevalidate = async () => {
           window.dispatchEvent(new Event('focus'));
           await sleep(50); // let a prior focus reconciliation release its shared in-flight slot
         };
         const { ADAPTERS } = await import('../extension/lib/adapters.js');
         const out = { mappings: [], failures: {} };
         await until(() => rows().length === 6 && !rowFor('YouTube fixture track 0').querySelector('.next').disabled, 'adapter rows ready');

         for (const [name, key] of [['YouTube', 'youtube'], ['Spotify', 'spotify'], ['SoundCloud', 'soundcloud']]) {
           const firstTitle = name + ' fixture track 0';
           const secondTitle = name + ' fixture track 1';
           const tab = tabFor(firstTitle);
           const row = rowFor(firstTitle);
           const next = row.querySelector('.next');
           const prev = row.querySelector('.prev');
           await until(() => !next.disabled && prev.disabled, name + ' initial availability');
           const art0 = row.querySelector('.artwork').src;
           const callsBefore = chrome._mock.scriptingCalls.length;
           next.click();
           await until(() => {
             const current = rowFor(secondTitle);
             return current && tab._frames.get(0).trackIndex === 1 &&
               !current.querySelector('.prev').disabled && current.querySelector('.next').disabled &&
               current.querySelector('.artwork').src && current.querySelector('.artwork').src !== art0 &&
               current.querySelector('.pos-readout').textContent === '0:12 / 1:42';
           }, name + ' next identity/artwork/time refresh');
           const nextCall = chrome._mock.scriptingCalls.slice(callsBefore).find((c) => c.func === 'siteTransport');
           const prevCallsBefore = chrome._mock.scriptingCalls.length;
           rowFor(secondTitle).querySelector('.prev').click();
           await until(() => {
             const current = rowFor(firstTitle);
             return current && tab._frames.get(0).trackIndex === 0 &&
               current.querySelector('.prev').disabled && !current.querySelector('.next').disabled &&
               current.querySelector('.artwork').src === art0 &&
               current.querySelector('.pos-readout').textContent === '0:11 / 1:41';
           }, name + ' previous identity/artwork/time refresh');
           const prevCall = chrome._mock.scriptingCalls.slice(prevCallsBefore).find((c) => c.func === 'siteTransport');
           out.mappings.push({
             name,
             nextClick: tab._clicks.next === 1,
             prevClick: tab._clicks.prev === 1,
             nextSelector: nextCall?.args?.[0]?.selector === ADAPTERS[key].nextSel,
             prevSelector: prevCall?.args?.[0]?.selector === ADAPTERS[key].prevSel,
             nextFrame: JSON.stringify(nextCall?.target?.frameIds) === '[0]',
             prevFrame: JSON.stringify(prevCall?.target?.frameIds) === '[0]',
           });
         }

         const absent = rowFor('Both controls absent');
         out.failures.bothAbsent = absent.querySelector('.next').disabled && absent.querySelector('.prev').disabled &&
           absent.querySelector('.next').title === 'This site has no next-track control' &&
           absent.querySelector('.prev').title === 'This site has no previous-track control';

         const eligibilityTab = tabFor('Eligibility fixture');
         const frame = eligibilityTab._frames.get(0);
         const selector = '.ytp-next-button';
         const eligible = () => rowFor('Eligibility fixture').querySelector('.next');
         for (const prop of ['hidden', 'disabled', 'ariaDisabled', 'ariaHidden', 'zeroLayout']) {
           const specs = frame._buttonSpecs.get(selector);
           for (const spec of specs) spec[prop] = true;
           await focusRevalidate();
           await until(() => eligible().disabled && eligible().title === 'No next track', prop + ' disables');
           for (const spec of specs) spec[prop] = false;
           await focusRevalidate();
           await until(() => !eligible().disabled, prop + ' re-enables');
         }
         frame._buttonSpecs.set(selector, [
           { key: 'hiddenFirst', hidden: true },
           { key: 'secondEligible' },
         ]);
         await focusRevalidate();
         await until(() => !eligible().disabled, 'multiple candidates probe eligibility');
         eligible().click();
         await until(() => eligibilityTab._clicks.secondEligible === 1 && !eligible().disabled, 'multiple candidates click eligible peer and reconcile');
         out.failures.multipleCandidates = !eligibilityTab._clicks.hiddenFirst && eligibilityTab._clicks.secondEligible === 1;

         const currentSpecs = () => frame._buttonSpecs.get(selector);
         currentSpecs()[1].hidden = true;
         currentSpecs().splice(0, 1);
         const falseClicks = eligibilityTab._clicks.secondEligible;
         const falseCalls = chrome._mock.scriptingCalls.length;
         eligible().click();
         await until(() => eligible().disabled && eligible().title === 'No next track', 'acted false disables and reconciles');
         out.failures.actedFalse = eligibilityTab._clicks.secondEligible === falseClicks &&
           chrome._mock.scriptingCalls.slice(falseCalls).some((c) => c.func === 'siteTransport') &&
           chrome._mock.scriptingCalls.slice(falseCalls).some((c) => c.func === 'pageProbe');

         currentSpecs()[0].hidden = false;
         await focusRevalidate();
         await until(() => !eligible().disabled, 'restore before rejection');
         currentSpecs()[0].hidden = true;
         const rejectClicks = eligibilityTab._clicks.secondEligible ?? 0;
         chrome._mock.failNextExecuteScript(eligibilityTab.id, 'adapter injection rejected by fixture');
         eligible().click();
         await until(() => eligible().disabled, 'rejection disables and reconciles');
         out.failures.rejected = (eligibilityTab._clicks.secondEligible ?? 0) === rejectClicks &&
           chrome._mock._failLog.some((x) => x.msg === 'adapter injection rejected by fixture');

         currentSpecs()[0].hidden = false;
         await focusRevalidate();
         await until(() => !eligible().disabled, 'restore before supported navigation');
         const oldUrl = eligibilityTab.url;
         eligibilityTab.url = 'https://open.spotify.com/track/new-document';
         eligibilityTab.title = 'Navigated Spotify fixture';
         frame.title = eligibilityTab.title; // the replacement document has the new title too
         frame._buttonSpecs.clear();
         chrome._mock.fireUpdated(eligibilityTab.id, { url: eligibilityTab.url, title: eligibilityTab.title });
         const afterNavigation = rowFor('Navigated Spotify fixture');
         out.failures.navigationDisabledImmediately = !!afterNavigation && afterNavigation.querySelector('.next').disabled &&
           afterNavigation.querySelector('.next').title === 'Checking next-track availability…';
         await until(() => rowFor('Navigated Spotify fixture').querySelector('.next').title === 'This site has no next-track control', 'supported navigation re-probe');
         out.failures.navigationReprobed = oldUrl !== eligibilityTab.url && rowFor('Navigated Spotify fixture').querySelector('.prev').disabled;

         const multiTab = tabFor('Multi-frame primary');
         const multiRow = rowFor('Multi-frame primary');
         await until(() => !multiRow.querySelector('.next').disabled && !multiRow.querySelector('.prev').disabled, 'multi-frame capabilities');
         const multiBefore = chrome._mock.scriptingCalls.length;
         multiRow.querySelector('.next').click();
         await until(() => multiTab._frames.get(1).trackIndex === 1 && multiRow.querySelector('.next').disabled && multiRow.querySelector('.next').title === 'No next track', 'non-primary click and probe');
         const multiNext = chrome._mock.scriptingCalls.slice(multiBefore).find((c) => c.func === 'siteTransport');
         const prevBefore = chrome._mock.scriptingCalls.length;
         multiRow.querySelector('.prev').click();
         await until(() => chrome._mock.scriptingCalls.slice(prevBefore).some((c) => c.func === 'pageProbe'), 'independent previous action');
         const multiPrev = chrome._mock.scriptingCalls.slice(prevBefore).find((c) => c.func === 'siteTransport');
         out.failures.nonPrimaryFrame = JSON.stringify(multiNext?.target?.frameIds) === '[1]' &&
           multiTab._frames.get(1)._clicks.embeddedNext === 1 && !multiTab._clicks.primaryNext &&
           !multiNext?.target?.allFrames && !multiPrev?.target?.allFrames &&
           JSON.stringify(multiPrev?.target?.frameIds) === '[0]' && multiTab._clicks.primaryPrev === 1;

         const deferredTab = chrome._mock.addTab({
           title: 'Deferred control',
           url: 'https://www.youtube.com/watch?v=deferred',
           muted: true,
           siteButtons: { '.ytp-next-button': { key: 'deferredNext' } },
           elements: [{ tag: 'VIDEO', playing: false, muted: true }],
         });
         const gate = chrome._mock.deferNextExecuteScript(deferredTab.id, 'pageProbe');
         chrome._mock.fireUpdated(deferredTab.id, { audible: true });
         await until(() => !!rowFor('Deferred control'), 'deferred row exists');
         const deferredRow = rowFor('Deferred control');
         out.failures.initialChecking = deferredRow.querySelector('.next').disabled &&
           deferredRow.querySelector('.next').title === 'Checking next-track availability…';
         gate.release();
         await until(() => !rowFor('Deferred control').querySelector('.next').disabled, 'deferred initial probe finishes');
         out.failures.noAllFramesTransport = chrome._mock.scriptingCalls
           .filter((c) => c.func === 'siteTransport')
           .every((c) => !c.target.allFrames && c.target.frameIds?.length === 1);
         return out;
       })().catch((error) => ({
         error: String(error),
         rows: [...document.querySelectorAll('.row')].map((r) => ({
           title: r.querySelector('.t-title').textContent,
           nextDisabled: r.querySelector('.next').disabled,
           nextTitle: r.querySelector('.next').title,
         })),
         calls: chrome._mock.scriptingCalls.slice(-30),
       }))`,
      true,
      60000,
    );
    const adapterMappingsOk =
      adapters?.mappings?.length === 3 &&
      adapters.mappings.every((m) => Object.entries(m).every(([k, v]) => k === 'name' || v === true));
    const adapterFailuresOk =
      adapters?.failures && Object.values(adapters.failures).length === 9 &&
      Object.values(adapters.failures).every((v) => v === true);
    if (!adapterMappingsOk || !adapterFailuresOk) {
      failed = true;
      console.error(`FAIL  popup adapter contract: ${JSON.stringify(adapters)}`);
    } else {
      console.log('  ok  popup adapters: YouTube/Spotify/SoundCloud previous+next transition title, artwork, time and controls');
      console.log('  ok  popup adapters: checking/absent/hidden/disabled/ARIA/zero-layout/multiple-candidate states stay truthful');
      console.log('  ok  popup adapters: non-primary frame ownership, acted:false, rejection and navigation reconciliation');
    }

    // --- deferred popup races + current-primary movement ----------------------
    const rp = await cdp.send('Target.createTarget', {
      url: `http://127.0.0.1:${SERVE_PORT}/test/popup-mock.html?races=1`,
    });
    const rpSession = (await cdp.send('Target.attachToTarget', { targetId: rp.targetId, flatten: true })).sessionId;
    await cdp.send('Runtime.enable', {}, rpSession);
    await waitFor(() => evalIn(cdp, rpSession, `!!chrome._mock`), 15000);
    const races = await evalIn(
      cdp,
      rpSession,
      `(async () => {
         const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
         const until = async (fn, label, ms = 5000) => {
           const end = Date.now() + ms;
           let last;
           while (Date.now() < end) {
             last = fn();
             if (last) return last;
             await sleep(20);
           }
           throw new Error(label + ': last=' + JSON.stringify(last));
         };
         const settle = async (fn, ms = 3000) => {
           try { return !!(await until(fn, 'settle', ms)); } catch { return false; }
         };
         const rows = () => [...document.querySelectorAll('.row')];
         const rowFor = (title) => rows().find((r) => r.querySelector('.t-title').textContent.includes(title));
         const out = { cases: {}, evidence: {} };
         window.__raceOut = out;
         const record = (name, pass, evidence) => {
           out.cases[name] = pass === true;
           out.evidence[name] = evidence;
         };
         const add = async (def) => {
           const tab = chrome._mock.addTab({ muted: true, ...def });
           chrome._mock.fireUpdated(tab.id, { audible: true });
           const displayTitle = def.elements?.[0]?.title ?? def.frames?.[0]?.elements?.[0]?.title ?? def.title;
           await until(() => {
             const row = rowFor(displayTitle);
             return row && !row.querySelector('.pos').disabled ? row : null;
           }, def.title + ' ready');
           return { tab, row: rowFor(displayTitle) };
         };
         const media = (title, extra = {}) => ({
           tag: 'VIDEO', playing: false, title, time: 10, duration: 100, volume: 0.2, rate: 1, ...extra,
         });
         await sleep(50); // popup init installs its event listeners on the empty page

         // 1. An older element ping must not restore its captured volume after
         // a newer ping has already landed.
         {
           const { tab, row } = await add({ title: 'Race stale volume', url: 'https://example.com/stale-volume',
             elements: [media('Stale volume A')] });
           const gate = chrome._mock.deferNextExecuteScript(tab.id, 'pagePing', { frameIds: [0] });
           row.querySelector('.vol-btn').click();
           await gate.started;
           tab._elements[0].volume = 0.75;
           row.querySelector('.vol-btn').click(); // close: final ping is newer and immediate
           await until(() => row.querySelector('.vol-btn').title === 'Volume 75%', 'new volume ping');
           gate.release();
           await sleep(20);
           const title = row.querySelector('.vol-btn').title;
           record('oldPingNewPingVolume', title === 'Volume 75%', { afterRelease: title, expected: 'Volume 75%' });
         }

         // 2. Adapter availability is part of the same ordered snapshot; an
         // older ping must not re-enable a control hidden before a newer ping.
         {
           const { tab, row } = await add({ title: 'Race adapter ping', url: 'https://open.spotify.com/track/race',
             elements: [media('Adapter A')], siteButtons: { '[data-testid="control-button-skip-forward"]': { key: 'raceNext' } } });
           const gate = chrome._mock.deferNextExecuteScript(tab.id, 'pagePing', { frameIds: [0] });
           row.querySelector('.vol-btn').click();
           await gate.started;
           const specs = tab._frames.get(0)._buttonSpecs.get('[data-testid="control-button-skip-forward"]');
           specs[0].hidden = true;
           row.querySelector('.vol-btn').click();
           await until(() => row.querySelector('.next').disabled && row.querySelector('.next').title === 'No next track', 'new adapter ping');
           gate.release();
           await sleep(20);
           const next = { disabled: row.querySelector('.next').disabled, title: row.querySelector('.next').title };
           record('oldPingNewPingAdapter', next.disabled && next.title === 'No next track', next);
         }

         // 3. Hold private-player MAIN state while a quick player-mute command
         // lands. Releasing the old read must not restore unmuted state.
         {
           const { tab, row } = await add({ title: 'Race delayed MAIN', url: 'https://www.youtube.com/watch?v=race-main',
             elements: [media('MAIN A')], player: { muted: false, volume: 20, rate: 1 } });
           const gate = chrome._mock.deferNextExecuteScript(tab.id, 'ytPlayerState', { world: 'MAIN', frameIds: [0] });
           row.querySelector('.vol-btn').click();
           await gate.started;
           row.querySelector('.player-audio').click();
           await until(() => tab._frames.get(0)._player.muted && row.querySelector('.player-audio .vs-value').textContent === 'Muted', 'quick mute optimistic/API result');
           const beforeRelease = row.querySelector('.player-audio .vs-value').textContent;
           gate.release();
           await sleep(20);
           const afterRelease = row.querySelector('.player-audio .vs-value').textContent;
           record('delayedMainAfterQuickMute', beforeRelease === 'Muted' && afterRelease === 'Muted' && tab._frames.get(0)._player.muted,
             { beforeRelease, afterRelease, playerMuted: tab._frames.get(0)._player.muted });
         }

         // 4. Force identical wall-clock timestamps. Numeric operation order,
         // not >= millisecond comparisons, must keep the newer mute command.
         {
           const { tab, row } = await add({ title: 'Race same millisecond', url: 'https://example.com/same-ms',
             elements: [media('Same-ms A')] });
           const realNow = Date.now;
           try {
             Date.now = () => 1700000000000;
             const gate = chrome._mock.deferNextExecuteScript(tab.id, 'pagePing', { frameIds: [0] });
             row.querySelector('.vol-btn').click();
             await gate.started;
             row.querySelector('.player-audio').click();
             await until(() => tab._elements[0].muted && row.querySelector('.player-audio .vs-value').textContent === 'Muted', 'same-ms command');
             gate.release();
             await sleep(20);
             const ui = row.querySelector('.player-audio .vs-value').textContent;
             record('sameMillisecondCommand', tab._elements[0].muted && ui === 'Muted', { elementMuted: tab._elements[0].muted, ui });
           } finally {
             Date.now = realNow;
           }
         }

         // 5. A full probe captured for an old document resolves after both a
         // newer navigation and its newer probe; neither identity nor adapter
         // availability may roll back.
         {
           const { tab, row } = await add({ title: 'Race navigation old', url: 'https://www.youtube.com/watch?v=nav-old',
             elements: [media('Navigation old')], siteButtons: { '.ytp-next-button': { key: 'oldNext' } } });
           const gate = chrome._mock.deferNextExecuteScript(tab.id, 'pageProbe');
           chrome._mock.fireHistoryState(tab.id, 'https://www.youtube.com/watch?v=nav-old-read');
           await gate.started;
           chrome._mock.fireCommitted(tab.id, 'https://www.youtube.com/watch?v=nav-new', 'race-new-document');
           const newUrl = tab.url;
           tab.title = 'Race navigation new';
           const frame = tab._frames.get(0);
           frame.title = tab.title;
           frame._elements[0].title = 'Navigation new';
           frame._buttonSpecs.clear();
           chrome._mock.fireUpdated(tab.id, { url: newUrl, title: tab.title });
           await until(() => rowFor('Navigation new')?.querySelector('.next').title === 'This site has no next-track control', 'new navigation probe');
           gate.release();
           await sleep(20);
           const current = rowFor('Navigation new');
           const state = current ? { title: current.querySelector('.t-title').textContent,
             next: current.querySelector('.next').title, url: tab.url } : null;
           record('oldProbeAfterNavigation', !!current && state.next === 'This site has no next-track control' && tab.url.includes('nav-new'), state);
         }

         // 6/7. A paused frame-local A -> playing B switches both identity and
         // every readout. Then B pauses while C starts in another frame; one
         // bounded all-frame probe must move frame ownership too. Volume, seek
         // and PiP commands are asserted on the newly resolved element.
         {
           const { tab, row } = await add({ title: 'Race media switch', url: 'https://example.com/media-switch',
             frames: [
               { frameId: 0, title: 'Race media switch', elements: [media('A media'), media('B media', { time: 20, duration: 200, volume: 0.4, rate: 1.25 })] },
               { frameId: 1, title: 'Race media switch', elements: [media('C media', { time: 30, duration: 300, volume: 0.6, rate: 1.5 })] },
             ] });
           row.querySelector('.vol-btn').click();
           await sleep(30);
           const [a, b] = tab._frames.get(0)._elements;
           const c = tab._frames.get(1)._elements[0];
           const probeBefore = chrome._mock.scriptingCalls.filter((call) => call.func === 'pageProbe' && call.target.tabId === tab.id).length;
           a.pause(); b.play(); chrome._mock.fireUpdated(tab.id, { audible: true });
           const sameFrame = await settle(() => row.querySelector('.t-title').textContent === 'B media' &&
             row.querySelector('.pos-readout').textContent.endsWith('/ 3:20') && row.querySelector('.rate-readout').textContent === '1.25×');
           const sameProbeCount = chrome._mock.scriptingCalls.filter((call) => call.func === 'pageProbe' && call.target.tabId === tab.id).length - probeBefore;
           record('sameFrameAtoB', sameFrame && sameProbeCount === 1,
             { title: row.querySelector('.t-title').textContent, position: row.querySelector('.pos-readout').textContent,
               rate: row.querySelector('.rate-readout').textContent, probes: sameProbeCount });

           const vol = row.querySelector('.vol');
           vol.value = '0.35'; vol.dispatchEvent(new Event('input', { bubbles: true })); vol.dispatchEvent(new Event('change', { bubbles: true }));
           await sleep(140);
           const pos = row.querySelector('.pos');
           pos.value = '30'; pos.dispatchEvent(new Event('input', { bubbles: true })); pos.dispatchEvent(new Event('change', { bubbles: true }));
           row.querySelector('.pip').click();
           await sleep(40);
           record('sameFrameControlsOnB', Math.abs(b.volume - 0.35) < 0.001 && Math.abs(a.volume - 0.2) < 0.001 &&
             b.currentTime === 30 && a.currentTime === 10 && b._pip === true && !a._pip,
             { a: { volume: a.volume, time: a.currentTime, pip: !!a._pip }, b: { volume: b.volume, time: b.currentTime, pip: !!b._pip } });

           const crossBefore = chrome._mock.scriptingCalls.filter((call) => call.func === 'pageProbe' && call.target.tabId === tab.id).length;
           b.pause(); await c.play(); chrome._mock.fireUpdated(tab.id, { audible: true });
           const crossFrame = await settle(() => row.querySelector('.t-title').textContent === 'C media' &&
             row.querySelector('.pos-readout').textContent.endsWith('/ 5:00') && row.querySelector('.rate-readout').textContent === '1.50×');
           const crossProbeCount = chrome._mock.scriptingCalls.filter((call) => call.func === 'pageProbe' && call.target.tabId === tab.id).length - crossBefore;
           record('crossFrameAtoB', crossFrame && crossProbeCount === 1,
             { title: row.querySelector('.t-title').textContent, position: row.querySelector('.pos-readout').textContent,
               rate: row.querySelector('.rate-readout').textContent, probes: crossProbeCount });

           vol.value = '0.45'; vol.dispatchEvent(new Event('input', { bubbles: true })); vol.dispatchEvent(new Event('change', { bubbles: true }));
           await sleep(140);
           pos.value = '40'; pos.dispatchEvent(new Event('input', { bubbles: true })); pos.dispatchEvent(new Event('change', { bubbles: true }));
           row.querySelector('.pip').click();
           await sleep(40);
           record('crossFrameControlsOnB', Math.abs(c.volume - 0.45) < 0.001 && Math.abs(b.volume - 0.35) < 0.001 &&
             c.currentTime === 40 && b.currentTime === 30 && c._pip === true,
             { b: { volume: b.volume, time: b.currentTime }, c: { volume: c.volume, time: c.currentTime, pip: !!c._pip } });

           const quietBefore = chrome._mock.scriptingCalls.length;
           await sleep(1250);
           const quietCalls = chrome._mock.scriptingCalls.slice(quietBefore).filter((call) => call.target.tabId === tab.id);
           const steady = quietCalls.filter((call) => call.func === 'pageProbe').length === 0 &&
             quietCalls.filter((call) => call.func === 'pagePing').length >= 1 &&
             quietCalls.filter((call) => call.func === 'pagePing').every((call) => JSON.stringify(call.target.frameIds) === '[1]' && !call.target.allFrames);
           record('steadySingleFramePing', steady, quietCalls);
         }

         // Focused-card arrows share the seek controls' LIVE/loading
         // boundaries. The finite fixture has a stale paused LIVE element
         // before its playing primary, proving the guard follows primaryOfProbe.
         {
           const { pageSeekBy, pageSeekTo } = await import('../extension/lib/page.js');
           const addKeyboard = async (title, duration, { readyState = 4, staleLive = false } = {}) => {
             const current = { tag: 'VIDEO', playing: staleLive, title, time: 20, duration: 200, readyState, volume: 0.2, rate: 1 };
             const elements = staleLive
               ? [{ tag: 'VIDEO', playing: false, title: 'Keyboard stale LIVE', time: 5, duration: Infinity, volume: 0.2, rate: 1 }, current]
               : [{ ...current, duration }];
             const tab = chrome._mock.addTab({
               title,
               url: 'https://example.com/' + title.toLowerCase().replace(/\s+/g, '-'),
               muted: true,
               elements,
             });
             chrome._mock.fireUpdated(tab.id, { audible: true });
             const seekable = Number.isFinite(duration) && duration >= 0;
             await until(() => {
               const candidate = rowFor(title);
               return candidate && !candidate.querySelector('.rate-dec').disabled &&
                 candidate.querySelector('.back10').disabled === !seekable ? candidate : null;
             }, title + ' probe');
             return { tab, row: rowFor(title), el: tab._elements.at(-1), stale: staleLive ? tab._elements[0] : null };
           };
           const inject = async (tab, func, args) => {
             const results = await chrome.scripting.executeScript({
               target: { tabId: tab.id, frameIds: [0] }, func, args: [args],
             });
             return results[0]?.result;
           };
           const press = (row, key) => {
             row.querySelector('.play').focus();
             const event = new KeyboardEvent('keydown', { key, bubbles: true, cancelable: true });
             document.dispatchEvent(event);
             return event.defaultPrevented;
           };
           const seekCallCount = (tab) => chrome._mock.scriptingCalls.filter((call) =>
             call.target.tabId === tab.id && (call.func === 'pageSeekBy' || call.func === 'pageSeekTo')).length;

           const live = await addKeyboard('Keyboard LIVE', Infinity);
           const liveCalls = seekCallCount(live.tab);
           const liveKeys = [press(live.row, 'ArrowLeft'), press(live.row, 'ArrowRight')];
           record('keyboardLiveRefused', live.el.currentTime === 20 && seekCallCount(live.tab) === liveCalls &&
             liveKeys.every((prevented) => !prevented) && live.row.querySelector('.back10').disabled &&
             live.row.querySelector('.fwd10').disabled && live.row.querySelector('.card-timeline').classList.contains('live'),
             { time: live.el.currentTime, prevented: liveKeys, calls: seekCallCount(live.tab) - liveCalls });
           const liveResults = [
             await inject(live.tab, pageSeekBy, { seconds: -10 }),
             await inject(live.tab, pageSeekBy, { seconds: 10 }),
             await inject(live.tab, pageSeekTo, { time: 30 }),
           ];
           record('pageLiveRefused', liveResults.every((result) => result?.acted === false) && live.el.currentTime === 20,
             { results: liveResults, time: live.el.currentTime });

           const unknown = await addKeyboard('Keyboard metadata unloaded', NaN, { readyState: 0 });
           const unknownCalls = seekCallCount(unknown.tab);
           const unknownKeys = [press(unknown.row, 'ArrowLeft'), press(unknown.row, 'ArrowRight')];
           record('keyboardUnknownRefused', unknown.el.currentTime === 20 && seekCallCount(unknown.tab) === unknownCalls &&
             unknownKeys.every((prevented) => !prevented) && unknown.row.querySelector('.pos').disabled &&
             unknown.row.querySelector('.back10').disabled && unknown.row.querySelector('.fwd10').disabled &&
             unknown.row.querySelector('.pos-readout').textContent === '—' &&
             !unknown.row.querySelector('.card-timeline').classList.contains('live'),
             { time: unknown.el.currentTime, prevented: unknownKeys, calls: seekCallCount(unknown.tab) - unknownCalls,
               readout: unknown.row.querySelector('.pos-readout').textContent });
           const unknownResults = [];
           for (const duration of [NaN, null, -1]) {
             unknown.el.duration = duration;
             for (const [func, args] of [[pageSeekBy, { seconds: -10 }], [pageSeekBy, { seconds: 10 }], [pageSeekTo, { time: 30 }]]) {
               const result = await inject(unknown.tab, func, args);
               unknownResults.push({ duration: String(duration), func: func.name, acted: result?.acted });
             }
           }
           record('pageUnknownRefused', unknownResults.every((result) => result.acted === false) && unknown.el.currentTime === 20,
             { results: unknownResults, time: unknown.el.currentTime });

           const finite = await addKeyboard('Keyboard finite primary', 200, { staleLive: true });
           finite.el.currentTime = 20;
           const finiteCalls = seekCallCount(finite.tab);
           const finiteKeys = [press(finite.row, 'ArrowRight'), press(finite.row, 'ArrowLeft')];
           const finiteKeyboardCalls = chrome._mock.scriptingCalls.filter((call) =>
             call.target.tabId === finite.tab.id && call.func === 'pageSeekBy').slice(-2);
           record('keyboardFinitePrimary', finite.el.currentTime === 20 && finite.stale.currentTime === 5 &&
             finiteKeys.every(Boolean) && finiteKeyboardCalls.length === 2 &&
             finiteKeyboardCalls.every((call, index) => call.args[0].seconds === (index === 0 ? 10 : -10) &&
               JSON.stringify(call.target.frameIds) === '[0]' && !call.target.allFrames),
             { time: finite.el.currentTime, staleTime: finite.stale.currentTime, prevented: finiteKeys,
               calls: finiteKeyboardCalls, added: seekCallCount(finite.tab) - finiteCalls });

           finite.stale.isConnected = false;
           finite.el.pause();
           const injectFinite = async (func, args) => {
             finite.el.play();
             const result = await inject(finite.tab, func, args);
             finite.el.pause();
             return result;
           };
           const finiteByForward = await injectFinite(pageSeekBy, { seconds: 10 });
           const finiteByBack = await injectFinite(pageSeekBy, { seconds: -10 });
           const finiteTo = await injectFinite(pageSeekTo, { time: 45 });
           record('finiteSeekCommands', finiteByForward?.acted === true && finiteByBack?.acted === true && finiteTo?.acted === true &&
             finite.el.currentTime === 45 && finite.stale.currentTime === 5,
             { byForward: finiteByForward, byBack: finiteByBack, to: finiteTo,
               time: finite.el.currentTime, staleTime: finite.stale.currentTime });

           finite.el.currentTime = 20;
           const slider = finite.row.querySelector('.pos');
           slider.focus();
           const sliderCalls = seekCallCount(finite.tab);
           const sliderKeys = ['ArrowLeft', 'ArrowRight'].map((key) => {
             const event = new KeyboardEvent('keydown', { key, bubbles: true, cancelable: true });
             document.dispatchEvent(event);
             return event.defaultPrevented;
           });
           record('sliderOwnsArrows', document.activeElement === slider && finite.el.currentTime === 20 &&
             seekCallCount(finite.tab) === sliderCalls && sliderKeys.every((prevented) => !prevented),
             { focused: document.activeElement.className, time: finite.el.currentTime,
               calls: seekCallCount(finite.tab) - sliderCalls, prevented: sliderKeys });

           let rejectedWrites = 0;
           Object.defineProperty(finite.el, 'currentTime', {
             configurable: true,
             get: () => 20,
             set: () => { rejectedWrites++; throw new Error('fixture rejected currentTime write'); },
           });
           const invalidBy = await inject(finite.tab, pageSeekBy, { seconds: 10 });
           const invalidTo = await inject(finite.tab, pageSeekTo, { time: 30 });
           record('invalidNativeWritesRefused', invalidBy?.acted === false && invalidTo?.acted === false &&
             finite.el.currentTime === 20 && rejectedWrites === 2,
             { by: invalidBy, to: invalidTo, rejectedWrites, time: finite.el.currentTime });
         }

         // 8/9. Replacement at the same collector index is still a new media
         // identity. Removing all media follows the established miss threshold
         // and produces one truthful no-media reconciliation.
         {
           const { tab, row } = await add({ title: 'Race replacement', url: 'https://example.com/replacement',
             elements: [media('Original A')] });
           row.querySelector('.vol-btn').click();
           await sleep(30);
           const probesBefore = chrome._mock.scriptingCalls.filter((call) => call.func === 'pageProbe' && call.target.tabId === tab.id).length;
           chrome._mock.replaceMedia(tab.id, 0, 0, media('Replacement B', { time: 60, duration: 240, volume: 0.5, rate: 1.75 }));
           const replaced = await settle(() => row.querySelector('.t-title').textContent === 'Replacement B' &&
             row.querySelector('.rate-readout').textContent === '1.75×');
           const replacementProbes = chrome._mock.scriptingCalls.filter((call) => call.func === 'pageProbe' && call.target.tabId === tab.id).length - probesBefore;
           record('elementReplacement', replaced && replacementProbes === 1,
             { title: row.querySelector('.t-title').textContent, rate: row.querySelector('.rate-readout').textContent, probes: replacementProbes });
           tab._frames.get(0)._elements.splice(0);
           chrome._mock.fireUpdated(tab.id, { audible: false });
           const noMedia = await settle(() => row.querySelector('.pos').disabled && row.querySelector('.pos-readout').textContent === '—' &&
             row.querySelector('.t-title').textContent === 'Race replacement', 5500);
           record('noMediaReprobe', noMedia, { title: row.querySelector('.t-title').textContent,
             disabled: row.querySelector('.pos').disabled, position: row.querySelector('.pos-readout').textContent });
         }
         return out;
       })().catch((error) => ({ ...(window.__raceOut ?? {}), error: String(error), stack: error.stack }))`,
      true,
      60000,
    );
    const expectedRaces = [
      'oldPingNewPingVolume', 'oldPingNewPingAdapter', 'delayedMainAfterQuickMute',
      'sameMillisecondCommand', 'oldProbeAfterNavigation', 'sameFrameAtoB',
      'sameFrameControlsOnB', 'crossFrameAtoB', 'crossFrameControlsOnB',
      'steadySingleFramePing', 'keyboardLiveRefused', 'pageLiveRefused',
      'keyboardUnknownRefused', 'pageUnknownRefused', 'keyboardFinitePrimary',
      'finiteSeekCommands', 'sliderOwnsArrows', 'invalidNativeWritesRefused',
      'elementReplacement', 'noMediaReprobe',
    ];
    const racesOk = races?.cases && expectedRaces.every((name) => races.cases[name] === true);
    if (!racesOk) {
      failed = true;
      console.error(`FAIL  popup deferred races/current primary: ${JSON.stringify(races)}`);
    } else {
      console.log('  ok  popup deferred races: old ping/probe/MAIN responses lose, same-ms commands win, adapter reconciliation composes');
      console.log('  ok  popup current primary: same/cross-frame A→B, replacement/no-media, volume/seek/PiP on B, single-frame steady ping');
      console.log('  ok  popup keyboard seek boundaries: LIVE/unknown refuse, finite primary ±10 works, sliders own arrows, invalid writes refuse');
    }

    // let any async fallout surface
    await sleep(800);
    const themeOk =
      pmState?.theme?.dark?.attr === 'dark' &&
      pmState.theme.dark.paper === 'rgb(8, 9, 10)' &&
      pmState.theme.dark.stored === 'dark' &&
      pmState.theme.light?.attr === 'light' &&
      pmState.theme.light.paper === 'rgb(247, 248, 248)' &&
      pmState.theme.light.stored === 'light' &&
      pmState.theme.system?.attr === 'system' &&
      pmState.theme.system.stored === 'system';
    const stepsOk = pmState?.volStep === '0.05' && pmState?.boostStep === '10';
    const muteOk =
      pmState?.mute?.aria === 'Unmute tab' &&
      pmState.mute.badge === true &&
      pmState.mute.browser === true &&
      pmState.mute.afterUnmute === 'Mute tab';
    const t = pmState?.audioTruths;
    const audioTruthsOk =
      t?.tab === 'Unmuted' &&
      t?.player === 'Unmuted' &&
      t?.playerAfterToggle === 'Muted' &&
      t?.elementMuted === true &&
      t?.tabStillUnmuted === true &&
      t?.playerRestored === 'Unmuted' &&
      t?.elementRestored === false &&
      t?.playerSyncWired === true;
    const popInertOk =
      pmState?.popInert?.initialInert === true &&
      pmState.popInert.openOk === true &&
      pmState.popInert.closedOk === true;
    const b = boost;
    const boostOk =
      b?.activeGain === 250 &&
      b?.gainMoved === 300 &&
      b?.stopped === true &&
      b?.failText === 'mock capture refused' &&
      b?.retryPending === true &&
      b?.noLyingError === true &&
      b?.finalActive === true;
    const rel = reliability;
    const reliabilityOk =
      rel?.adapterClicked === true &&
      rel?.adapterProbeFollowed === true &&
      rel?.ghostShownOptimistic === true &&
      rel?.ghostGone === true &&
      rel?.ghostNotInStore === true &&
      rel?.volumeStable === true;
    if (cdp.pageErrors.length) {
      failed = true;
      for (const e of cdp.pageErrors) console.error(`FAIL  popup-mock page error: ${e}`);
    } else if (pmRows < 1 || !pmState.gspeed.startsWith('1.25')) {
      failed = true;
      console.error(`FAIL  popup-mock smoke: rows=${pmRows} state=${JSON.stringify(pmState)}`);
    } else if (!themeOk || !stepsOk || !muteOk || !audioTruthsOk || !popInertOk || !boostOk || !reliabilityOk) {
      failed = true;
      console.error(
        `FAIL  popup-mock behavior: theme=${themeOk} steps=${stepsOk} mute=${muteOk} audioTruths=${audioTruthsOk} popInert=${popInertOk} boost=${boostOk} reliability=${JSON.stringify(rel)}`,
      );
    } else {
      console.log(`  ok  popup-mock smoke: ${pmRows} row(s), global ${pmState.gspeed}, override shown: ${pmState.overridden}`);
      console.log(
        `  ok  popup-mock settings: theme dark/light/system repaint, vol step ${pmState.volStep}, boost step ${pmState.boostStep}`,
      );
      console.log('  ok  popup-mock quick mute stays muted for 3.3 s (browser + UI)');
      console.log('  ok  popup-mock volume popover: tab audio and player audio independent, player toggle writes the element');
      console.log('  ok  popup-mock popovers: collapsed popovers are inert, the open one interactive, click-away re-inerts');
      console.log('  ok  popup-mock boost: start→gain→stop, truthful failure, and the belt is per-attempt (no lying error over a retry)');
      console.log('  ok  popup-mock reliability: adapter click refreshes a paused card, a refused page-speed command falls back to the stored truth, the volume readout holds across pings');
    }

    if (failed) process.exitCode = 1;
    else console.log('\nharness: all mock pages passed');
  } catch (err) {
    console.error('Harness failure:', err.message);
    process.exitCode = 1;
  } finally {
    const cleaned = await cleanupBrowserRig({ browserProcess, cdp, ws, serverProcess: server, profile });
    if (!cleaned) process.exitCode = 1;
  }
}

main();
