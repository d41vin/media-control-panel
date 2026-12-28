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
    // --- songs view UI + v2.3.1 regression checks --------------------------------
    // Exercises the real popup DOM: status card states, error translations,
    // history layout/dates/actions, art fallbacks, focus restoration, settings
    // shortcuts, AudD key save, and the identify-storage render isolation.
    const songsUi = await evalIn(
      cdp,
      pmSession,
      `(async () => {
         const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
         const until = async (fn, label, ms = 5000) => {
           const end = Date.now() + ms;
           let last;
           while (Date.now() < end) {
             last = await fn();
             if (last) return last;
             await sleep(25);
           }
           throw new Error(label + ' timed out; last=' + JSON.stringify(last));
         };
         const failures = [];
         const expect = (name, ok, detail) => {
           if (!ok) failures.push(detail === undefined ? name : name + ': ' + JSON.stringify(detail));
         };
         const text = (node) => (node ? node.textContent.trim() : '');
         const buttonTexts = (root) => root ? [...root.querySelectorAll('button')].map((b) => text(b)) : [];

         const createdUrls = [];
         const originalTabsCreate = chrome.tabs.create;
         chrome.tabs.create = async (props) => {
           createdUrls.push(props?.url);
           return { id: 9999 };
         };
         const clipboardWrites = [];
         const originalClipboardDesc = Object.getOwnPropertyDescriptor(navigator, 'clipboard');
         try {
           Object.defineProperty(navigator, 'clipboard', {
             configurable: true,
             value: { writeText: async (value) => { clipboardWrites.push(value); } },
           });
         } catch {}

         const tab1 = chrome._mock.tabs.get(1);
         const now = new Date();
         const nowMs = Date.now();
         const expectedToday = new Date(nowMs).toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' });
         const yesterday = new Date(now.getFullYear(), now.getMonth(), now.getDate() - 1, 15, 4).getTime();
         const otherMonth = now.getMonth() === 0 ? 6 : 0;
         const sameYearDate = new Date(now.getFullYear(), otherMonth, 14, 12, 0);
         const sameYearMs = sameYearDate.getTime();
         const expectedSameYear = sameYearDate.toLocaleDateString([], { month: 'short', day: 'numeric' });
         const prevYearDate = new Date(now.getFullYear() - 1, 5, 14, 12, 0);
         const prevYearMs = prevYearDate.getTime();
         const expectedPrevYear = prevYearDate.toLocaleDateString([], { month: 'short', day: 'numeric', year: 'numeric' });
         const baseHistory = [
           { id: 's1', title: 'Song One', artist: 'Artist One', album: 'Album', art: null,
             links: { audd: 'https://audd.io/song/1' }, service: 'audd',
             sourceUrl: 'https://www.youtube.com/watch?v=x', tabTitle: 'YouTube', positionSec: 12, at: nowMs },
           { id: 's2', title: 'Yesterday Song', artist: 'Artist Two', album: '', art: null, links: {},
             note: 'Remember the chorus\\nSecond line of the note',
             service: 'audd', sourceUrl: 'https://open.spotify.com/track/2', tabTitle: 'Spotify', positionSec: 0, at: yesterday },
           { id: 's3', title: 'Older Song', artist: 'Artist Three', album: '', art: null, links: {},
             service: 'audd', sourceUrl: 'https://vimeo.com/3', tabTitle: 'Vimeo', positionSec: 0, at: sameYearMs },
           { id: 's4', title: '=Formula', artist: '@Artist', album: '', art: null, links: {},
             service: 'audd', sourceUrl: 'https://open.spotify.com/track/4', tabTitle: 'Spotify', positionSec: 0, at: prevYearMs },
         ];
         await chrome.storage.local.set({ songHistory: baseHistory });
         await sleep(50);

         // Nothing usable yet: Songs shows the setup card and a Settings button,
         // and opening Songs must not start a capture.
         if (document.getElementById('settings').hidden) document.getElementById('settings-toggle').click();
         await until(() => !document.getElementById('settings').hidden, 'settings opens for setup');
         const initialServices = [...document.querySelectorAll('#service-choices [data-service-value]')];
         expect('registry renders AudD and the extra Shazam provider', initialServices.length === 2 && JSON.stringify(initialServices.map((b) => b.dataset.serviceValue)) === JSON.stringify(['audd', 'shazam']) && JSON.stringify(initialServices.map(text)) === JSON.stringify(['AudD', 'Shazam']), initialServices.map((b) => [b.dataset.serviceValue, text(b)]));
         expect('no service is selected by default', initialServices.every((b) => b.getAttribute('aria-checked') === 'false'), initialServices.map((b) => b.getAttribute('aria-checked')));
         expect('AudD starts disabled without a key while Shazam is available', initialServices[0].disabled && !initialServices[1].disabled, initialServices.map((b) => [b.dataset.serviceValue, b.disabled]));
         expect('service help comes from both registry providers', /300 free requests/.test(text(document.getElementById('service-help'))) && /unofficial endpoint/.test(text(document.getElementById('service-help'))), text(document.getElementById('service-help')));
         const messagesBeforeSetup = chrome._mock.identifyMessages.length;
         document.getElementById('identify-toggle').click();
         await until(() => !document.getElementById('songs-view').hidden, 'songs view opens on setup');
         const setupCard = document.querySelector('#songs-status .identify-row');
         const setupButton = setupCard?.querySelector('.text-btn');
         expect('nothing usable shows Set up song identification', text(setupCard?.querySelector('.identify-row-label')) === 'Set up song identification', text(setupCard?.querySelector('.identify-row-label')));
         expect('setup card has a button to Settings', !!setupButton && /settings/i.test(text(setupButton)), setupButton ? text(setupButton) : null);
         await sleep(80);
         expect('opening Songs without a usable service does not start a capture', chrome._mock.identifyMessages.filter((m) => m.type === 'mcp-identify-start').length === messagesBeforeSetup, chrome._mock.identifyMessages.slice(messagesBeforeSetup));
         setupButton.click();
         await until(() => !document.getElementById('settings').hidden, 'setup button opens Settings');
         expect('setup button navigates to Settings', !document.getElementById('settings').hidden && document.getElementById('songs-view').hidden);

         // AudD key: Enter saves, Saved shows briefly, AudD becomes selectable
         // but is NOT auto-selected; the user picks it explicitly.
         const keyInput = document.getElementById('audd-key');
         keyInput.value = 'secret-test-key';
         keyInput.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true }));
         await until(async () => (await chrome.storage.local.get('auddKey')).auddKey === 'secret-test-key', 'audd key saved');
         await until(() => !document.getElementById('audd-saved').hidden, 'audd saved badge');
         const auddButton = document.querySelector('[data-service-value="audd"]');
         const afterKeySettings = (await chrome.storage.local.get('settings')).settings;
         expect('Enter saves the AudD key, clears input and shows Saved', keyInput.value === '' && keyInput.placeholder === 'Saved key (masked)' && !document.getElementById('audd-remove').hidden && text(document.getElementById('audd-saved')) === 'Saved');
         expect('saving a first key enables AudD without selecting any service', !!auddButton && !auddButton.disabled && auddButton.getAttribute('aria-checked') === 'false' && document.querySelector('[data-service-value="shazam"]').getAttribute('aria-checked') === 'false' && (afterKeySettings?.identifyService ?? null) === null, { checked: auddButton?.getAttribute('aria-checked'), disabled: auddButton?.disabled, stored: afterKeySettings?.identifyService ?? null });
         await until(() => document.getElementById('audd-saved').hidden, 'Saved hides briefly', 4000);
         expect('Saved badge hides after a brief delay', document.getElementById('audd-saved').hidden);
         const shazamButton = document.querySelector('[data-service-value="shazam"]');
         shazamButton.click();
         await until(async () => (await chrome.storage.local.get('settings')).settings?.identifyService === 'shazam', 'shazam selected');
         await until(() => document.querySelector('[data-service-value="shazam"]').getAttribute('aria-checked') === 'true', 'shazam button checked');
         expect('user can pick Shazam without a key and the selection persists', document.querySelector('[data-service-value="shazam"]').getAttribute('aria-checked') === 'true' && !shazamButton.disabled);
         auddButton.click();
         await until(async () => (await chrome.storage.local.get('settings')).settings?.identifyService === 'audd', 'audd selected');
         await until(() => document.querySelector('[data-service-value="audd"]').getAttribute('aria-checked') === 'true', 'audd button checked');
         expect('user picks AudD and the selection persists', document.querySelector('[data-service-value="audd"]').getAttribute('aria-checked') === 'true');

         // Open Songs from Settings (the popup harness starts on the settings view after theme checks)
         document.getElementById('identify-toggle').click();
         await until(() => !document.getElementById('songs-view').hidden, 'songs view opens');
         expect('note button opens songs', !document.getElementById('songs-view').hidden && document.getElementById('media-view').hidden);
         expect('note button marks expanded', document.getElementById('identify-toggle').getAttribute('aria-expanded') === 'true' && document.getElementById('identify-toggle').classList.contains('on'));
         expect('opening songs focuses Back', document.activeElement === document.getElementById('songs-back'), text(document.activeElement));
         expect('idle status card is the single status card', !!document.querySelector('#songs-status .identify-row') && !document.querySelector('#songs-status .match-card') && !document.querySelector('#songs-status .result-card'));
         expect('idle card offers Identify this tab + Listen', text(document.querySelector('#songs-status .identify-row-label')) === 'Identify this tab' && !!document.querySelector('#songs-status .identify-row .text-btn'));

         // History: single container, divider rows, dates, 11px muted meta
         const historyRows = [...document.querySelectorAll('#history-list .song-row')];
         expect('history renders all four rows', historyRows.length === 4 && !document.getElementById('history-list').hidden, historyRows.length);
         expect('history footer count', text(document.getElementById('history-count')) === '4 songs', text(document.getElementById('history-count')));
         expect('history search and export visible', !document.getElementById('songs-search-wrap').hidden && !document.getElementById('songs-export-wrap').hidden);
         expect('history empty state hidden', document.getElementById('history-empty').hidden);
         const metaOf = (title) => {
           const row = [...document.querySelectorAll('#history-list .song-row')].find((r) => text(r.querySelector('.song-title')) === title);
           return row ? text(row.querySelector('.song-meta')) : '';
         };
         const metaStyle = getComputedStyle(document.querySelector('#history-list .song-meta'));
         expect('history meta is 11px', metaStyle.fontSize === '11px', metaStyle.fontSize);
         expect('today meta shows time + host', metaOf('Song One') === expectedToday + ' \u00b7 youtube.com', metaOf('Song One'));
         expect('yesterday meta shows Yesterday', metaOf('Yesterday Song') === 'Yesterday \u00b7 open.spotify.com', metaOf('Yesterday Song'));
         expect('older meta shows same-year date', metaOf('Older Song') === expectedSameYear + ' \u00b7 vimeo.com', metaOf('Older Song'));
         expect('previous-year meta includes the year', metaOf('=Formula') === expectedPrevYear + ' \u00b7 open.spotify.com', metaOf('=Formula'));
         const fallbackLetters = [...document.querySelectorAll('#history-list .song-art')].map((n) => text(n));
         expect('no-art history rows use letter tiles', fallbackLetters.includes('S') && fallbackLetters.includes('Y') && fallbackLetters.includes('O'), fallbackLetters);
         const histArtRect = document.querySelector('#history-list .song-art').getBoundingClientRect();
         expect('history art stays 32px', Math.round(histArtRect.width) === 32 && Math.round(histArtRect.height) === 32,
           { w: histArtRect.width, h: histArtRect.height });
         const rowByTitle = (title) => [...document.querySelectorAll('#history-list .song-row')].find((r) => text(r.querySelector('.song-title')) === title);
         const notedPreview = rowByTitle('Yesterday Song').querySelector('.song-note-preview');
         expect('collapsed row with a note shows its truncated first line at 11px muted',
           !!notedPreview &&
             text(notedPreview) === 'Remember the chorus' &&
             getComputedStyle(notedPreview).fontSize === '11px' &&
             getComputedStyle(notedPreview).color === getComputedStyle(document.querySelector('#history-list .song-meta')).color &&
             getComputedStyle(notedPreview).whiteSpace === 'nowrap' &&
             getComputedStyle(notedPreview).textOverflow === 'ellipsis',
           notedPreview ? { text: text(notedPreview), font: getComputedStyle(notedPreview).fontSize, color: getComputedStyle(notedPreview).color } : null);
         expect('row without a note has no note preview', !rowByTitle('Song One').querySelector('.song-note-preview'));

         // Expand the first row: 3-column action grid + right-aligned danger Delete
         document.querySelector('#history-list .song-row .song-main').click();
         await until(() => !!document.querySelector('#history-list .song-row .song-expanded'), 'row expands');
         const expanded = document.querySelector('#history-list .song-row .song-expanded');
         const actionButtons = [...expanded.querySelectorAll('.song-actions .text-btn')].map((b) => text(b));
         expect('expanded actions are the six plain text buttons', JSON.stringify(actionButtons) === JSON.stringify(['Copy', 'YouTube', 'Spotify', 'Apple Music', 'AudD', 'Source']), actionButtons);
         const gridColumns = getComputedStyle(expanded.querySelector('.song-actions')).gridTemplateColumns.split(' ').filter(Boolean).length;
         expect('expanded actions use a 3-column grid', gridColumns === 3, gridColumns);
         const del = expanded.querySelector('.song-delete .text-btn');
         const actionsRect = expanded.querySelector('.song-actions').getBoundingClientRect();
         const deleteWrapRect = expanded.querySelector('.song-delete').getBoundingClientRect();
         const delRect = del?.getBoundingClientRect();
         const deleteAligned =
           !!del && text(del) === 'Delete' &&
           Math.abs(delRect.right - actionsRect.right) <= 1 &&
           deleteWrapRect.top >= actionsRect.bottom &&
           getComputedStyle(del).color !== getComputedStyle(expanded.querySelector('.song-actions .text-btn')).color;
         expect('delete sits below right-aligned in danger style', deleteAligned, del ? { text: text(del), del: getComputedStyle(del).color, action: getComputedStyle(expanded.querySelector('.song-actions .text-btn')).color, delRight: Math.round(delRect.right), actionsRight: Math.round(actionsRect.right), deleteTop: Math.round(deleteWrapRect.top), actionsBottom: Math.round(actionsRect.bottom) } : null);
         const addNoteBtn = expanded.querySelector('.song-foot .note-btn');
         const addNoteRect = addNoteBtn?.getBoundingClientRect();
         expect('expanded row has Add note left and Delete right on the same line',
           !!addNoteBtn && text(addNoteBtn) === 'Add note' && !!delRect && !!addNoteRect &&
             addNoteRect.left <= actionsRect.left + 1 &&
             Math.abs(addNoteRect.top - delRect.top) <= 1,
           addNoteBtn && delRect ? { note: text(addNoteBtn), noteLeft: Math.round(addNoteRect.left), delLeft: Math.round(delRect.left), noteTop: Math.round(addNoteRect.top), delTop: Math.round(delRect.top) } : null);
         expect('history list is one rounded container', getComputedStyle(document.getElementById('history-list')).borderRadius !== '0px' && getComputedStyle(document.querySelector('#history-list .song-row')).borderRadius === '0px');

         // Copy + Source actions
         const actionByText = (label) => [...expanded.querySelectorAll('.song-actions .text-btn')].find((b) => text(b) === label);
         actionByText('Copy').click();
         await until(() => clipboardWrites.length > 0, 'copy writes clipboard');
         expect('expanded Copy copies Artist – Title', clipboardWrites.at(-1) === 'Artist One \u2013 Song One', clipboardWrites.at(-1));
         actionByText('Source').click();
         await until(() => createdUrls.some((u) => u && u.includes('youtube.com/watch')), 'source opens');
         expect('Source link carries the rewinded position', createdUrls.at(-1) === 'https://www.youtube.com/watch?v=x&t=12s', createdUrls.at(-1));

         // Bug 2: identify progress ticks must not rebuild history or steal focus
         const search = document.getElementById('songs-search');
         search.focus();
         const listBefore = document.getElementById('history-list');
         const rowBefore = listBefore.querySelector('.song-row');
         const expandedBefore = rowBefore.querySelector('.song-expanded');
         expect('setup: search focused and row expanded', document.activeElement === search && !!expandedBefore);

         let reqSeq = 200;
         const baseState = (extra = {}) => ({
           reqId: ++reqSeq,
           capturedSec: 0,
           targetSec: 12,
           service: 'audd',
           tabTitle: tab1.title,
           sourceUrl: tab1.url,
           startedAt: Date.now(),
           updatedAt: Date.now(),
           ...extra,
         });
         const seedIdentify = async (entry) => {
           await chrome.storage.session.set({ identify: entry ? { 1: entry } : {} });
           await sleep(30);
         };

         const progressRun = baseState({ state: 'listening', capturedSec: 2 });
         await seedIdentify(progressRun);
         await until(() => !!document.querySelector('#songs-status .listen-card'), 'listening card appears');
         expect('listening card shows progress and Cancel', text(document.querySelector('.listen-sub')) === 'Listening\u2026 2 of 12 s' && buttonTexts(document.querySelector('.listen-card')).includes('Cancel'), text(document.querySelector('.listen-sub')));
         expect('listening card replaces the idle card (no stacking)', !document.querySelector('#songs-status .identify-row'));
         const waveBefore = document.querySelector('.listen-wave');
         await seedIdentify({ ...progressRun, capturedSec: 3, updatedAt: Date.now() });
         await until(() => text(document.querySelector('.listen-sub')) === 'Listening\u2026 3 of 12 s', 'listening progress tick');
         const progressOnly = document.querySelector('.listen-wave') === waveBefore;
         expect('progress tick updates the readout without rebuilding the waveform', progressOnly);
         await seedIdentify({ ...progressRun, state: 'matching', capturedSec: 4, updatedAt: Date.now() });
         await until(() => text(document.querySelector('.listen-sub')) === 'Matching\u2026', 'matching text');
         expect('matching update keeps the same card node', document.querySelector('.listen-wave') === waveBefore);
         expect('identify ticks preserve history DOM, expansion and search focus', document.getElementById('history-list') === listBefore && rowBefore.isConnected && rowBefore.querySelector('.song-expanded') === expandedBefore && document.activeElement === search, { list: document.getElementById('history-list') === listBefore, connected: rowBefore.isConnected, focused: document.activeElement === search });
         document.querySelector('.listen-card .text-btn').click();
         await until(() => chrome._mock.identifyMessages.some((m) => m.type === 'mcp-identify-cancel' && m.tabId === 1), 'cancel message');

         // Notes: full text in expanded row, editor draft/focus across re-render,
         // Ctrl/Cmd+Enter save, Escape closes only the editor, empty save removes.
         rowByTitle('Yesterday Song').querySelector('.song-main').click();
         await until(() => !!rowByTitle('Yesterday Song')?.querySelector('.song-expanded'), 'noted row expands');
         let noted = rowByTitle('Yesterday Song');
         const fullNote = noted.querySelector('.song-expanded .song-note');
         expect('expanded row shows the whole note with line breaks preserved',
           !!fullNote && fullNote.textContent === 'Remember the chorus\\nSecond line of the note' &&
             getComputedStyle(fullNote).whiteSpace === 'pre-wrap',
           fullNote ? { text: fullNote.textContent, ws: getComputedStyle(fullNote).whiteSpace } : null);
         const editNoteBtn = noted.querySelector('.song-foot .note-btn');
         expect('noted row offers Edit note', !!editNoteBtn && text(editNoteBtn) === 'Edit note', editNoteBtn ? text(editNoteBtn) : null);
         editNoteBtn.click();
         await until(() => !!rowByTitle('Yesterday Song')?.querySelector('.song-note-input'), 'note editor opens');
         noted = rowByTitle('Yesterday Song');
         const noteInput = noted.querySelector('.song-note-input');
         const noteActionButtons = [...noted.querySelectorAll('.song-note-actions .text-btn')].map((b) => text(b));
         expect('note editor is a 3-row 500-char textarea with Save and Cancel',
           noteInput.tagName === 'TEXTAREA' && noteInput.rows === 3 && noteInput.maxLength === 500 &&
             noteInput.value === 'Remember the chorus\\nSecond line of the note' &&
             JSON.stringify(noteActionButtons) === JSON.stringify(['Save', 'Cancel']),
           { rows: noteInput?.rows, max: noteInput?.maxLength, value: noteInput?.value, buttons: noteActionButtons });
         // A history re-render while typing (e.g. a new identification arrives)
         // must keep the draft, caret and focus.
         noteInput.value = 'Draft line one\\nDraft line two';
         noteInput.dispatchEvent(new Event('input', { bubbles: true }));
         noteInput.focus();
         noteInput.setSelectionRange(5, 8);
         await chrome.storage.local.set({ songHistory: baseHistory.map((e) => ({ ...e })) });
         await sleep(80);
         const noteInputAfter = rowByTitle('Yesterday Song')?.querySelector('.song-note-input');
         expect('history re-render keeps the note draft, caret and focus',
           !!noteInputAfter && noteInputAfter.value === 'Draft line one\\nDraft line two' &&
             document.activeElement === noteInputAfter &&
             noteInputAfter.selectionStart === 5 && noteInputAfter.selectionEnd === 8,
           noteInputAfter ? { value: noteInputAfter.value, focused: document.activeElement === noteInputAfter, sel: [noteInputAfter.selectionStart, noteInputAfter.selectionEnd] } : null);
         noteInputAfter.value = '  Updated note\\nLine 2  ';
         noteInputAfter.dispatchEvent(new Event('input', { bubbles: true }));
         noteInputAfter.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', ctrlKey: true, bubbles: true, cancelable: true }));
         await until(() => chrome._mock.identifyMessages.some((m) => m.type === 'mcp-identify-history-note' && m.id === 's2' && m.note === 'Updated note\\nLine 2'), 'Ctrl+Enter saves note');
         await sleep(80);
         noted = rowByTitle('Yesterday Song');
         expect('Ctrl+Enter saves the trimmed note and closes the editor',
           !noted.querySelector('.song-note-input') &&
             noted.querySelector('.song-expanded .song-note')?.textContent === 'Updated note\\nLine 2' &&
             text(noted.querySelector('.song-foot .note-btn')) === 'Edit note',
           noted.querySelector('.song-note')?.textContent);
         // Search matches notes
         search.value = 'Updated note';
         search.dispatchEvent(new Event('input', { bubbles: true }));
         await sleep(30);
         expect('search matches note text', document.querySelectorAll('#history-list .song-row').length === 1 && text(document.querySelector('#history-list .song-title')) === 'Yesterday Song');
         search.value = '';
         search.dispatchEvent(new Event('input', { bubbles: true }));
         await sleep(30);
         expect('clearing note search restores all rows', document.querySelectorAll('#history-list .song-row').length === 4);
         // Escape closes only the editor (expanded row stays)
         rowByTitle('Yesterday Song').querySelector('.song-foot .note-btn').click();
         await until(() => !!rowByTitle('Yesterday Song')?.querySelector('.song-note-input'), 'editor reopens');
         const escInput = rowByTitle('Yesterday Song').querySelector('.song-note-input');
         escInput.value = 'discard me';
         escInput.dispatchEvent(new Event('input', { bubbles: true }));
         escInput.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }));
         await sleep(40);
         noted = rowByTitle('Yesterday Song');
         expect('Escape closes only the editor, keeping the row expanded',
           !noted.querySelector('.song-note-input') && !!noted.querySelector('.song-expanded') &&
             noted.querySelector('.song-note')?.textContent === 'Updated note\\nLine 2');
         // Saving an empty note removes it
         noted.querySelector('.song-foot .note-btn').click();
         await until(() => !!rowByTitle('Yesterday Song')?.querySelector('.song-note-input'), 'editor opens for removal');
         const emptyInput = rowByTitle('Yesterday Song').querySelector('.song-note-input');
         emptyInput.value = '   ';
         emptyInput.dispatchEvent(new Event('input', { bubbles: true }));
         rowByTitle('Yesterday Song').querySelector('.song-note-actions .note-save').click();
         await until(() => chrome._mock.identifyMessages.some((m) => m.type === 'mcp-identify-history-note' && m.id === 's2' && m.note === ''), 'empty note save message');
         await sleep(80);
         noted = rowByTitle('Yesterday Song');
         expect('saving an empty note removes it and returns to Add note',
           !noted.querySelector('.song-note') && text(noted.querySelector('.song-foot .note-btn')) === 'Add note');
         // collapse the noted row before the remaining history checks
         noted.querySelector('.song-main').click();
         await sleep(30);
         expect('collapsed row without a note has no preview', !rowByTitle('Yesterday Song').querySelector('.song-note-preview'));

         // Bug 1: terminal states are URL-scoped and expire after 5 minutes
         const match = { title: 'Midnight City', artist: 'M83', album: "Hurry Up, We're Dreaming", art: null, links: { audd: 'https://audd.io/song/2' } };
         await seedIdentify(baseState({ state: 'matched', match, sourceUrl: 'https://www.youtube.com/watch?v=somewhere-else' }));
         await until(() => !!document.querySelector('#songs-status .identify-row'), 'URL mismatch shows idle');
         expect('stored match on another URL is not shown', !document.querySelector('.match-card'));
         await seedIdentify(baseState({ state: 'matched', match, updatedAt: Date.now() - 5 * 60 * 1000 - 1000 }));
         await until(() => !!document.querySelector('#songs-status .identify-row'), 'expired result shows idle');
         expect('stored result older than 5 min is not shown', !document.querySelector('.match-card'));
         await seedIdentify(baseState({ state: 'listening', capturedSec: 2, sourceUrl: 'https://other.example/page', updatedAt: Date.now() - 10 * 60 * 1000 }));
         await until(() => !!document.querySelector('#songs-status .listen-card'), 'running state exempt from URL/TTL');
         expect('running state stays visible regardless of URL/TTL', !!document.querySelector('.listen-card'));

         // Match card: 56px art fallback, typography, buttons, link grid
         const matchState = baseState({ state: 'matched', match });
         await seedIdentify(matchState);
         await until(() => !!document.querySelector('#songs-status .match-card'), 'match card appears');
         const matchCard = document.querySelector('#songs-status .match-card');
         expect('match card replaces idle/listen card', !document.querySelector('#songs-status .identify-row') && !document.querySelector('#songs-status .listen-card'));
         const fallbackArt = matchCard.querySelector('.match-art-fallback');
         expect('match without art uses note-icon tile', !!fallbackArt && !!fallbackArt.querySelector('svg'), !!fallbackArt);
         const artBox = matchCard.querySelector('.match-art').getBoundingClientRect();
         expect('match art is 56px', Math.round(artBox.width) === 56 && Math.round(artBox.height) === 56, { w: Math.round(artBox.width), h: Math.round(artBox.height) });
         expect('match typography matches spec', text(matchCard.querySelector('.match-title')) === 'Midnight City' && getComputedStyle(matchCard.querySelector('.match-title')).fontSize === '15px' && getComputedStyle(matchCard.querySelector('.match-title')).fontWeight === '590' && getComputedStyle(matchCard.querySelector('.match-artist')).fontSize === '12px' && getComputedStyle(matchCard.querySelector('.match-album')).fontSize === '11px');
         expect('match artist/album text', text(matchCard.querySelector('.match-artist')) === 'M83' && text(matchCard.querySelector('.match-album')) === "Hurry Up, We're Dreaming");
         const primaryButtons = [...matchCard.querySelectorAll('.match-primary .text-btn')].map((b) => text(b));
         expect('match row 1 is Copy (primary) + Listen again', JSON.stringify(primaryButtons) === JSON.stringify(['Copy', 'Listen again']) && matchCard.querySelector('.match-primary .text-btn').classList.contains('primary'), primaryButtons);
         const linkButtons = [...matchCard.querySelectorAll('.match-links .text-btn')].map((b) => text(b));
         expect('match row 2 links YouTube/Spotify/Apple Music/AudD', JSON.stringify(linkButtons) === JSON.stringify(['YouTube', 'Spotify', 'Apple Music', 'AudD']), linkButtons);
         const linkColumns = getComputedStyle(matchCard.querySelector('.match-links')).gridTemplateColumns.split(' ').filter(Boolean).length;
         expect('match links use equal-width auto-fit columns', linkColumns === 4, linkColumns);
         matchCard.querySelector('.match-primary .text-btn').click();
         await until(() => clipboardWrites.at(-1) === 'M83 \u2013 Midnight City', 'match Copy');
         expect('match Copy copies Artist – Title', clipboardWrites.at(-1) === 'M83 \u2013 Midnight City', clipboardWrites.at(-1));
         [...matchCard.querySelectorAll('.match-links .text-btn')].find((b) => text(b) === 'AudD').click();
         await until(() => createdUrls.at(-1) === 'https://audd.io/song/2', 'match AudD link');
         const messagesBeforeAgain = chrome._mock.identifyMessages.length;
         [...matchCard.querySelectorAll('.match-primary .text-btn')].find((b) => text(b) === 'Listen again').click();
         await until(() => chrome._mock.identifyMessages.length > messagesBeforeAgain && chrome._mock.identifyMessages.at(-1).type === 'mcp-identify-start', 'Listen again sends start');

         // Match without a provider link: three search links; broken artwork falls back
         await seedIdentify(baseState({ state: 'matched', match: { title: 'No Art Song', artist: 'Someone', album: null, art: null, links: {} } }));
         await until(() => text(document.querySelector('.match-title')) === 'No Art Song', 'second match');
         const linkButtons3 = [...document.querySelectorAll('.match-links .text-btn')].map((b) => text(b));
         expect('match without a provider link has three links', JSON.stringify(linkButtons3) === JSON.stringify(['YouTube', 'Spotify', 'Apple Music']), linkButtons3);
         const linkTracks3 = getComputedStyle(document.querySelector('.match-links')).gridTemplateColumns.split(' ').filter((v) => parseFloat(v) > 0);
         const linkWidths3 = [...document.querySelectorAll('.match-links .text-btn')].map((b) => Math.round(b.getBoundingClientRect().width));
         expect('three match links fill three equal columns', linkTracks3.length === 3 && new Set(linkWidths3).size === 1 && linkWidths3[0] > 100, { tracks: linkTracks3, widths: linkWidths3 });
         await seedIdentify(baseState({ state: 'matched', match: { title: 'Broken Cover', artist: 'Artist', album: null, art: 'https://img.invalid/cover.jpg', links: {} } }));
         // The real network error can land before this poll sees the <img>.
         // Accept either the image (then dispatch error) or the already-swapped
         // fallback, so the test is deterministic on slow/fast DNS failures.
         const brokenMatchArt = await until(
           () => document.querySelector('#songs-status img.match-art') || document.querySelector('#songs-status .match-art-fallback svg'),
           'broken art img or fallback appears',
         );
         if (brokenMatchArt && brokenMatchArt.tagName === 'IMG') brokenMatchArt.dispatchEvent(new Event('error'));
         await until(() => !!document.querySelector('#songs-status .match-art-fallback svg'), 'broken art falls back to note tile');
         expect('failed match artwork falls back to note-icon tile', !document.querySelector('#songs-status img.match-art'));

         // Errors and result cards
         const verifyResult = async (label, extra, expected) => {
           await seedIdentify(baseState(extra));
           await until(() => text(document.querySelector('.result-title')) === expected.title && text(document.querySelector('.result-sentence')) === expected.sentence, label + ' result card');
           const card = document.querySelector('.result-card');
           expect(label + ': no idle row stacked', !document.querySelector('#songs-status .identify-row') && !document.querySelector('#songs-status .match-card'));
           expect(label + ': title style', document.querySelector('.result-title').classList.contains('error') === expected.error);
           const buttons = buttonTexts(card.querySelector('.error-actions'));
           expect(label + ': actions', JSON.stringify(buttons) === JSON.stringify(expected.buttons), buttons);
           if (expected.raw) {
             const detail = card.querySelector('.result-detail');
             expect(label + ': raw text hidden until Details', !!detail && detail.hidden && text(detail) === expected.raw && !card.textContent.replace(text(detail), '').includes(expected.raw), detail ? text(detail) : null);
             const detailsBtn = [...card.querySelectorAll('.error-actions .text-btn')].find((b) => text(b) === 'Details');
             detailsBtn.click();
             expect(label + ': Details reveals raw text', !detail.hidden && detailsBtn.getAttribute('aria-expanded') === 'true');
             detailsBtn.click();
             expect(label + ': Details collapses again', detail.hidden && detailsBtn.getAttribute('aria-expanded') === 'false');
           } else {
             expect(label + ': no Details without raw text', !card.querySelector('.result-detail'));
           }
         };
         await verifyResult('timeout', { state: 'service-error', service: 'audd', error: 'Service not responding', errorDetails: 'AudD request timed out' },
           { title: 'Request timed out', sentence: 'AudD took too long to respond. Try again in a moment.', error: true, raw: 'AudD request timed out', buttons: ['Retry', 'Try with Shazam', 'Details'] });
         await verifyResult('network', { state: 'service-error', service: 'audd', error: 'Service not responding', errorDetails: 'AudD network error: Failed to fetch' },
           { title: 'Connection failed', sentence: "Couldn't reach AudD. Check your connection and try again.", error: true, raw: 'AudD network error: Failed to fetch', buttons: ['Retry', 'Try with Shazam', 'Details'] });
         await verifyResult('429', { state: 'service-error', service: 'audd', error: 'Service not responding', errorDetails: 'AudD 429: rate limited' },
           { title: 'Too many requests', sentence: 'AudD is limiting requests. Try again shortly.', error: true, raw: 'AudD 429: rate limited', buttons: ['Retry', 'Try with Shazam', 'Details'] });
         await verifyResult('active stream', { state: 'capture-error', service: 'audd', error: 'Capture failed', errorDetails: 'Cannot capture: active stream in use' },
           { title: 'Tab already in use', sentence: 'Something else is capturing this tab.', error: true, raw: 'Cannot capture: active stream in use', buttons: ['Retry', 'Details'] });
         await verifyResult('not invoked', { state: 'capture-error', service: 'audd', error: 'Capture failed', errorDetails: 'tabCapture has not been invoked' },
           { title: "Couldn't listen", sentence: 'Open Media Control while on this tab, then try again.', error: true, raw: 'tabCapture has not been invoked', buttons: ['Retry', 'Details'] });
         await verifyResult('capture timeout', { state: 'capture-error', service: 'audd', error: 'Capture failed', errorDetails: 'Capture timed out' },
           { title: 'Listening timed out', sentence: "The recording didn't finish in time. Try again.", error: true, raw: 'Capture timed out', buttons: ['Retry', 'Details'] });
         await verifyResult('silent', { state: 'silent', service: 'audd', error: 'Nothing audible', errorDetails: null },
           { title: 'Nothing audible', sentence: 'No sound was captured from this tab. Check that audio is playing, then try again.', error: false, buttons: ['Retry', 'Try with Shazam'] });
         await verifyResult('no match', { state: 'none', service: 'audd', error: 'No match', errorDetails: null },
           { title: 'No match', sentence: "Couldn't recognize this audio with AudD. Try again when the song is playing clearly.", error: false, buttons: ['Retry', 'Try with Shazam'] });

         // Protected pages: URL decides even before raw text
         chrome._mock.fireUpdated(1, { url: 'chrome://settings' });
         await sleep(30);
         await verifyResult('protected', { state: 'capture-error', service: 'audd', error: 'Capture failed', errorDetails: 'Cannot access contents of this page', sourceUrl: 'chrome://settings' },
           { title: "Can't listen to this page", sentence: "Chrome doesn't allow listening to this page.", error: true, raw: 'Cannot access contents of this page', buttons: ['Retry', 'Details'] });
         chrome._mock.fireUpdated(1, { url: tab1.url });
         await until(() => !!document.querySelector('#songs-status .identify-row'), 'restoring the URL clears the stale protected-page error');
         expect('protected-page result hides once the tab leaves the protected URL', !document.querySelector('.result-card'));

         // Retry re-fires identification on the active tab
         await seedIdentify(baseState({ state: 'capture-error', service: 'audd', error: 'Capture failed', errorDetails: 'Capture timed out' }));
         await until(() => !!document.querySelector('.result-card'), 'retryable error card');
         const retryBefore = chrome._mock.identifyMessages.length;
         const retryCard = document.querySelector('.result-card');
         const retryButton = [...retryCard.querySelectorAll('.error-actions .text-btn')].find((b) => text(b) === 'Retry');
         retryButton.click();
         await until(() => chrome._mock.identifyMessages.length > retryBefore, 'retry start');
         expect('Retry starts identification', chrome._mock.identifyMessages.at(-1).type === 'mcp-identify-start' && chrome._mock.identifyMessages.at(-1).tabId === 1, chrome._mock.identifyMessages.at(-1));

         // Search filters history; history DOM is rebuilt only on explicit history actions
         await seedIdentify(baseState({ state: 'matched', match }));
         await until(() => !!document.querySelector('.match-card'), 'match restored');
         search.value = 'Formula';
         search.dispatchEvent(new Event('input', { bubbles: true }));
         await sleep(30);
         expect('search filters history to one row', document.querySelectorAll('#history-list .song-row').length === 1 && text(document.querySelector('#history-list .song-title')) === '=Formula');
         search.value = '';
         search.dispatchEvent(new Event('input', { bubbles: true }));
         await sleep(30);
         expect('clearing search restores all rows', document.querySelectorAll('#history-list .song-row').length === 4);

         // Export menu
         document.getElementById('songs-export').click();
         expect('export menu opens', !document.getElementById('songs-export-menu').hidden && document.getElementById('songs-export').getAttribute('aria-expanded') === 'true');
         document.getElementById('songs-export').click();
         expect('export menu closes', document.getElementById('songs-export-menu').hidden);

         // Broken history artwork falls back to the letter tile
         await chrome.storage.local.set({ songHistory: [
           { id: 'broken', title: 'Broken Art', artist: 'Artist B', album: '', art: 'https://img.invalid/hist.jpg', links: {}, service: 'audd',
             sourceUrl: 'https://vimeo.com/broken', tabTitle: 'Vimeo', positionSec: 0, at: nowMs },
         ] });
         await until(
           () => document.querySelector('#history-list img.song-art') || document.querySelector('#history-list span.song-art'),
           'broken history img or fallback',
         );
         const brokenHistoryArt = document.querySelector('#history-list img.song-art');
         if (brokenHistoryArt) brokenHistoryArt.dispatchEvent(new Event('error'));
         await until(() => !!document.querySelector('#history-list span.song-art'), 'history art fallback');
         const histFallback = document.querySelector('#history-list span.song-art');
         expect('failed history artwork falls back to letter tile', text(histFallback) === 'B' && !document.querySelector('#history-list img.song-art'), histFallback ? text(histFallback) : null);

         // Clear all confirm -> empty state hides search/export/footer
         document.getElementById('history-clear').click();
         expect('clear confirm appears', !document.getElementById('history-confirm').hidden && document.getElementById('history-clear').hidden);
         document.getElementById('history-clear-no').click();
         expect('cancel returns to Clear all', document.getElementById('history-confirm').hidden && !document.getElementById('history-clear').hidden);
         const clearMessages = chrome._mock.identifyMessages.length;
         document.getElementById('history-clear').click();
         document.getElementById('history-clear-yes').click();
         await until(() => !document.getElementById('history-empty').hidden, 'empty history state');
         expect('empty state copy', text(document.getElementById('history-empty-title')) === 'No songs yet' && text(document.getElementById('history-empty-hint')) === 'Press the note button while something is playing.');
         expect('empty state hides search/export/footer and list', document.getElementById('songs-search-wrap').hidden && document.getElementById('songs-export-wrap').hidden && document.getElementById('history-foot').hidden && document.getElementById('history-list').hidden);
         await until(() => chrome._mock.identifyMessages.length > clearMessages && chrome._mock.identifyMessages.at(-1).type === 'mcp-identify-history-clear', 'clear message');

         // Navigation/focus: Back returns focus to the opener; note button toggles like gear
         document.getElementById('songs-back').click();
         await until(() => !document.getElementById('media-view').hidden, 'back to media');
         expect('Back restores focus to note opener', document.activeElement === document.getElementById('identify-toggle'), text(document.activeElement));
         expect('Back clears note expanded state', document.getElementById('identify-toggle').getAttribute('aria-expanded') === 'false' && !document.getElementById('identify-toggle').classList.contains('on'));
         document.getElementById('identify-toggle').click();
         await until(() => !document.getElementById('songs-view').hidden, 'note opens songs');
         expect('note opens songs and focuses Back', document.activeElement === document.getElementById('songs-back'));
         document.getElementById('identify-toggle').click();
         await until(() => !document.getElementById('media-view').hidden, 'note toggles back to media');
         expect('note button toggles its view closed like gear', document.getElementById('songs-view').hidden && document.activeElement === document.getElementById('identify-toggle'));
         document.getElementById('settings-toggle').click();
         await until(() => !document.getElementById('settings').hidden, 'settings opens');
         expect('settings focuses Back', document.activeElement === document.getElementById('settings-back'));
         await until(() => text(document.getElementById('shortcut-pause-all')) === 'Alt+Shift+P' && text(document.getElementById('shortcut-identify')) === 'Alt+Shift+I', 'shortcut labels');
         expect('General shortcut line shows real bindings and excludes identify', text(document.getElementById('settings-shortcuts')).includes('Alt+Shift+P') && text(document.getElementById('settings-shortcuts')).includes('Alt+Shift+M') && !/identif/i.test(text(document.getElementById('settings-shortcuts'))) && !text(document.getElementById('settings-shortcuts')).includes('Alt+Shift+I'));
         expect('Song identification shortcut shows real binding', text(document.getElementById('shortcut-identify')) === 'Alt+Shift+I' && text(document.getElementById('identify-test')) === 'Try now');
         chrome._mock.setCommandShortcut('pause-all', '');
         chrome._mock.setCommandShortcut('identify-song', 'Ctrl+Alt+S');
         await until(() => text(document.getElementById('shortcut-pause-all')) === 'Not set' && text(document.getElementById('shortcut-identify')) === 'Ctrl+Alt+S', 'shortcut onChanged refresh');
         expect('unset shortcut reads Not set and changed binding updates', text(document.getElementById('shortcut-mute-all')) === 'Alt+Shift+M');
         chrome._mock.setCommandShortcut('pause-all', 'Alt+Shift+P');
         chrome._mock.setCommandShortcut('identify-song', 'Alt+Shift+I');
         await until(() => text(document.getElementById('shortcut-pause-all')) === 'Alt+Shift+P' && text(document.getElementById('shortcut-identify')) === 'Alt+Shift+I', 'shortcut restore');
         const urlsBeforeChange = createdUrls.length;
         document.getElementById('shortcuts-change-general').click();
         document.getElementById('shortcuts-change-identify').click();
         await until(() => createdUrls.length >= urlsBeforeChange + 2, 'shortcut change opens page');
         expect('Change buttons open chrome://extensions/shortcuts', createdUrls.slice(urlsBeforeChange).every((u) => u === 'chrome://extensions/shortcuts'), createdUrls.slice(urlsBeforeChange));

         // Settings status copy
         const atToday = new Date(now.getFullYear(), now.getMonth(), now.getDate(), 22, 56).getTime();
         const expectedStatusTime = new Date(atToday).toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' });
         await chrome.storage.local.set({ identifyStatus: { ok: true, service: 'audd', kind: 'match', title: 'Midnight City', artist: 'M83', at: atToday } });
         await until(() => text(document.getElementById('identify-status')) === 'Last match: Midnight City, ' + expectedStatusTime, 'status match copy');
         expect('settings status reads Last match: title, time', !document.getElementById('identify-status').classList.contains('error'));
         await chrome.storage.local.set({ identifyStatus: { ok: false, service: 'audd', kind: 'error', error: 'AudD 429: rate limited', at: nowMs } });
         await until(() => text(document.getElementById('identify-status')) === 'AudD is limiting requests. Try again shortly.', 'status error copy');
         expect('settings status error is one plain sentence', document.getElementById('identify-status').classList.contains('error'));

         // Try now opens Songs (focus Back) and starts identification; Back falls back to note when opener is hidden in Settings
         const tryBefore = chrome._mock.identifyMessages.length;
         document.getElementById('identify-test').click();
         await until(() => !document.getElementById('songs-view').hidden, 'Try now opens songs');
         expect('Try now opens Songs with focus on Back', document.activeElement === document.getElementById('songs-back') && document.getElementById('media-view').hidden);
         await until(() => chrome._mock.identifyMessages.length > tryBefore && chrome._mock.identifyMessages.at(-1).type === 'mcp-identify-start' && chrome._mock.identifyMessages.at(-1).tabId === 1, 'Try now starts identify');
         expect('Try now starts identification on the active tab', chrome._mock.identifyMessages.at(-1).service === undefined);
         document.querySelector('#songs-back').click();
         await until(() => !document.getElementById('media-view').hidden, 'back from Try now');
         expect('Back from hidden opener falls back to note toggle', document.activeElement === document.getElementById('identify-toggle'));

         // Shazam link rendering, error copy and generic Try with fallbacks.
         document.getElementById('identify-toggle').click();
         await until(() => !document.getElementById('songs-view').hidden, 'songs reopened for fallback check');
         await seedIdentify(baseState({
           state: 'matched',
           service: 'shazam',
           match: { ...match, links: { shazam: 'https://www.shazam.com/track/9' } },
         }));
         await until(() => !!document.querySelector('.match-card'), 'Shazam match card');
         const shazamLinkButtons = [...document.querySelectorAll('.match-links .text-btn')].map((b) => text(b));
         expect('Shazam match shows its provider link', JSON.stringify(shazamLinkButtons) === JSON.stringify(['YouTube', 'Spotify', 'Apple Music', 'Shazam']), shazamLinkButtons);
         [...document.querySelectorAll('.match-links .text-btn')].find((b) => text(b) === 'Shazam').click();
         await until(() => createdUrls.at(-1) === 'https://www.shazam.com/track/9', 'Shazam link opens');
         await seedIdentify(baseState({ state: 'service-error', service: 'audd', error: 'Service not responding', errorDetails: 'AudD request timed out' }));
         await until(() => !!document.querySelector('.result-card'), 'error card for fallback check');
         expect('AudD error offers Try with Shazam', JSON.stringify(buttonTexts(document.querySelector('.error-actions'))) === JSON.stringify(['Retry', 'Try with Shazam', 'Details']), buttonTexts(document.querySelector('.error-actions')));
         const auddBefore = chrome._mock.identifyMessages.length;
         [...document.querySelectorAll('.error-actions .text-btn')].find((b) => text(b) === 'Try with Shazam').click();
         await until(() => chrome._mock.identifyMessages.length > auddBefore, 'Try with Shazam sends');
         expect('Try with Shazam starts the Shazam service', chrome._mock.identifyMessages.at(-1).type === 'mcp-identify-start' && chrome._mock.identifyMessages.at(-1).service === 'shazam' && chrome._mock.identifyMessages.at(-1).tabId === 1, chrome._mock.identifyMessages.at(-1));
         await seedIdentify(baseState({ state: 'none', service: 'audd', error: 'No match', errorDetails: null }));
         await until(() => text(document.querySelector('.result-title')) === 'No match', 'no-match card for fallback check');
         expect('AudD no-match offers Try with Shazam', JSON.stringify(buttonTexts(document.querySelector('.error-actions'))) === JSON.stringify(['Retry', 'Try with Shazam']), buttonTexts(document.querySelector('.error-actions')));
         await seedIdentify(baseState({ state: 'service-error', service: 'shazam', error: 'Service not responding', errorDetails: 'Shazam request timed out' }));
         await until(() => text(document.querySelector('.result-sentence')).includes('Shazam took too long'), 'Shazam error copy');
         expect('Shazam error offers Try with AudD', JSON.stringify(buttonTexts(document.querySelector('.error-actions'))) === JSON.stringify(['Retry', 'Try with AudD', 'Details']), buttonTexts(document.querySelector('.error-actions')));
         const shazamBefore = chrome._mock.identifyMessages.length;
         [...document.querySelectorAll('.error-actions .text-btn')].find((b) => text(b) === 'Try with AudD').click();
         await until(() => chrome._mock.identifyMessages.length > shazamBefore, 'Try with AudD sends');
         expect('Try with AudD starts the AudD service', chrome._mock.identifyMessages.at(-1).type === 'mcp-identify-start' && chrome._mock.identifyMessages.at(-1).service === 'audd' && chrome._mock.identifyMessages.at(-1).tabId === 1, chrome._mock.identifyMessages.at(-1));
         // Remove the AudD key and return to Settings, then close Settings via gear (focus restores)
         document.getElementById('settings-toggle').click();
         await until(() => !document.getElementById('settings').hidden, 'settings reopened');
         await chrome.storage.local.set({ identifyStatus: { ok: false, service: 'shazam', kind: 'error', error: 'Shazam 429: rate limited', at: nowMs } });
         await until(() => text(document.getElementById('identify-status')) === 'Shazam is limiting requests. Try again shortly.', 'Shazam status copy');
         expect('Settings translates Shazam errors from the registry label', text(document.getElementById('identify-status')) === 'Shazam is limiting requests. Try again shortly.');
         document.getElementById('audd-remove').click();
         await until(async () => !(await chrome.storage.local.get('auddKey')).auddKey, 'audd key removed');
         await until(async () => (await chrome.storage.local.get('settings')).settings?.identifyService === null, 'service cleared after key removal');
         await sleep(40);
         expect('Remove clears the key, disables AudD and clears the service choice', document.getElementById('audd-remove').hidden && keyInput.placeholder === 'Not set' && document.querySelector('[data-service-value="audd"]').disabled && document.querySelector('[data-service-value="audd"]').getAttribute('aria-checked') === 'false');
         const shazamAfterRemove = document.querySelector('[data-service-value="shazam"]');
         expect('Shazam stays available and unselected after AudD removal', !!shazamAfterRemove && !shazamAfterRemove.disabled && shazamAfterRemove.getAttribute('aria-checked') === 'false');
         document.getElementById('settings-toggle').click();
         await until(() => !document.getElementById('media-view').hidden, 'settings closed via gear');
         expect('gear toggles its view closed and restores focus', document.activeElement === document.getElementById('settings-toggle') && document.getElementById('settings').hidden);

         chrome.tabs.create = originalTabsCreate;
         if (originalClipboardDesc) Object.defineProperty(navigator, 'clipboard', originalClipboardDesc);
         else {
           try { delete navigator.clipboard; } catch {}
         }
         return { failures, notes: { copy: clipboardWrites.length, urls: createdUrls.length, messages: chrome._mock.identifyMessages.length } };
       })()`,
      true,
      60000,
    );
    const songsUiOk = songsUi?.failures?.length === 0;
    if (!songsUiOk) {
      failed = true;
      console.error(`FAIL  popup songs/settings UI: ${JSON.stringify(songsUi)}`);
    } else {
      console.log('  ok  popup songs view: single status card, match/error cards and translations, 56px art fallback, history container/dates/actions, clear-all empty state, focus restoration');
      console.log('  ok  popup v2.6 (shazam): registry adds Shazam, setup card without a service, first-key save does not select, Shazam links/errors, generic Try with fallbacks');
    }

    // --- v2.4 Settings: YouTube cleanup switches + away timer --------------------
    const v24Ui = await evalIn(
      cdp,
      pmSession,
      `(async () => {
         const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
         const until = async (fn, label, ms = 5000) => {
           const end = Date.now() + ms;
           let last;
           while (Date.now() < end) {
             last = await fn();
             if (last) return last;
             await sleep(25);
           }
           throw new Error(label + ' timed out; last=' + JSON.stringify(last));
         };
         const failures = [];
         const expect = (name, ok, detail) => {
           if (!ok) failures.push(detail === undefined ? name : name + ': ' + JSON.stringify(detail));
         };
         const text = (node) => (node ? node.textContent.replace(/\\s+/g, ' ').trim() : '');
         const stored = async () => (await chrome.storage.local.get('settings')).settings ?? {};
         const row = document.getElementById('away-row');
         const awayText = document.getElementById('away-text');
         const awayAction = document.getElementById('away-action');
         if (document.getElementById('settings').hidden) document.getElementById('settings-toggle').click();
         await until(() => !document.getElementById('settings').hidden, 'settings opens');
         const groups = [...document.querySelectorAll('#settings .group-title')].map(text);
         expect('Settings has YouTube and Away timer groups', groups.includes('YouTube') && groups.includes('Away timer'), groups);
         const awayHelp = document.getElementById('set-away-mode-help');
         const durationRow = document.getElementById('set-away-duration-row');
         expect('away Off helper copy and hidden Duration',
           text(awayHelp) === 'Pause everything automatically.' && !!durationRow && durationRow.hidden, { help: text(awayHelp), hidden: durationRow?.hidden });

         const ytMap = [
           ['set-yt-shorts', 'youtubeHideShorts'],
           ['set-yt-home', 'youtubeHideHome'],
           ['set-yt-related', 'youtubeHideRelated'],
           ['set-yt-end', 'youtubeHideEndScreens'],
         ];
         const ytInputs = ytMap.map(([id]) => document.getElementById(id));
         expect('YouTube cleanup has four switches, all off by default', ytInputs.every((i) => i && i.checked === false));
         for (const [id, key] of ytMap) {
           document.getElementById(id).click();
           await until(async () => (await stored())[key] === true, key + ' saves on');
         }
         expect('each YouTube switch persists true', ytMap.every(([, key]) => true) && (await stored()).youtubeHideEndScreens === true && (await stored()).youtubeHideShorts === true);
         for (const [id, key] of ytMap) {
           document.getElementById(id).click();
           await until(async () => (await stored())[key] === false, key + ' saves off');
         }
         expect('each YouTube switch persists false again', ytMap.every(([id]) => document.getElementById(id).checked === false));

         const modeBtn = (v) => document.querySelector('[data-away-mode-value="' + v + '"]');
         const durBtn = (v) => document.querySelector('[data-away-duration-value="' + v + '"]');
         const hours = document.getElementById('set-away-custom-hours');
         expect('away mode defaults to Off and duration to 30 min', modeBtn('off').getAttribute('aria-checked') === 'true' && durBtn('30').getAttribute('aria-checked') === 'true' && document.getElementById('set-away-custom-row').hidden && durationRow.hidden);
         modeBtn('away').click();
         await until(async () => (await stored()).awayMode === 'away', 'away mode saves');
         expect('When I\\'m away selects, persists, shows Duration and its helper',
           modeBtn('away').getAttribute('aria-checked') === 'true' && !durationRow.hidden &&
             text(awayHelp) === 'Watching without touching the mouse or keyboard counts as away.',
           { help: text(awayHelp), hidden: durationRow.hidden });
         modeBtn('timer').click();
         await until(async () => (await stored()).awayMode === 'timer', 'timer mode saves');
         expect('After a set time helper copy matches the mode',
           text(awayHelp) === "Pauses when the time is up, whether you're here or not." && !durationRow.hidden,
           { help: text(awayHelp), hidden: durationRow.hidden });
         durBtn('15').click();
         await until(async () => (await stored()).awayDuration === 15, '15 min saves');
         expect('After a set time and 15 min persist', modeBtn('timer').getAttribute('aria-checked') === 'true' && durBtn('15').getAttribute('aria-checked') === 'true');
         durBtn('custom').click();
         await until(async () => (await stored()).awayDuration === 'custom', 'custom saves');
         expect('Custom shows the hours row', !document.getElementById('set-away-custom-row').hidden && durBtn('custom').getAttribute('aria-checked') === 'true');
         const setHours = async (value, expected) => {
           hours.value = String(value);
           hours.dispatchEvent(new Event('change', { bubbles: true }));
           await until(async () => (await stored()).awayCustomHours === expected && hours.value === String(expected), 'custom hours ' + value + ' -> ' + expected);
         };
         await setHours(0.3, 0.5);
         await setHours(13, 12);
         await setHours(1.5, 1.5);
         expect('custom hours clamp/snap into 0.5–12 in 0.5 steps', hours.min === '0.5' && hours.max === '12' && hours.step === '0.5');
         hours.value = '';
         hours.dispatchEvent(new Event('change', { bubbles: true }));
         await sleep(40);
         expect('invalid custom hours revert to the saved value', hours.value === '1.5' && (await stored()).awayCustomHours === 1.5, { value: hours.value, saved: (await stored()).awayCustomHours });
         await setHours(1, 1);
         durBtn('30').click();
         await until(async () => (await stored()).awayDuration === 30, '30 min saves again');
         modeBtn('off').click();
         await until(async () => (await stored()).awayMode === 'off', 'off saves again');
         expect('away timer resets to Off / 30 / 1 h and hides Duration + helper copy',
           document.getElementById('set-away-custom-row').hidden && durationRow.hidden &&
             modeBtn('off').getAttribute('aria-checked') === 'true' && durBtn('30').getAttribute('aria-checked') === 'true' &&
             text(awayHelp) === 'Pause everything automatically.',
           { help: text(awayHelp), durationHidden: durationRow.hidden, customHidden: document.getElementById('set-away-custom-row').hidden });

         const endsAt = Date.now() + 60 * 60000;
         await chrome.storage.local.set({ awayState: { countdown: { mode: 'away', endsAt }, notice: false } });
         await until(() => !row.hidden && text(awayText).startsWith('Pausing at ') && text(awayAction) === 'Cancel', 'countdown row appears');
         const expectedClock = new Date(endsAt).toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' });
         expect('countdown row shows Pausing at time · Cancel', text(awayText) === 'Pausing at ' + expectedClock && text(row) === 'Pausing at ' + expectedClock + ' · Cancel', { row: text(row), expected: expectedClock });
         awayAction.click();
         await until(async () => row.hidden && (await chrome.storage.local.get('awayState')).awayState?.countdown == null, 'cancel clears countdown');
         expect('Cancel dismisses the countdown row', row.hidden);
         await chrome.storage.local.set({ awayState: { countdown: null, notice: true } });
         await until(() => !row.hidden && text(awayText) === 'Paused while you were away' && text(awayAction) === 'Dismiss', 'notice row appears');
         expect('away notice row is dismissible', text(row) === 'Paused while you were away · Dismiss', text(row));
         awayAction.click();
         await until(async () => row.hidden && (await chrome.storage.local.get('awayState')).awayState?.notice === false, 'dismiss clears notice');
         expect('Dismiss hides the away notice row once', row.hidden);
         await chrome.storage.local.set({ awayState: { countdown: null, notice: false } });
         document.getElementById('settings-toggle').click();
         await until(() => !document.getElementById('media-view').hidden, 'back to media');
         return { failures };
       })()`,
      true,
      30000,
    );
    if (v24Ui?.failures?.length) {
      failed = true;
      console.error(`FAIL  popup v2.4 settings/away row: ${JSON.stringify(v24Ui)}`);
    } else {
      console.log('  ok  popup v2.4: YouTube cleanup switches + away timer settings, custom-hours validation, countdown/notice row cancel+dismiss');
    }

    // Bug 5 (popup half): a shortcut run timestamp under 60 s opens the popup
    // directly on Songs; an older stamp leaves the media list in front.
    const shortcutPopup = await (async () => {
      const out = {};
      for (const mode of ['recent', 'stale']) {
        const target = await cdp.send('Target.createTarget', {
          url: `http://127.0.0.1:${SERVE_PORT}/test/popup-mock.html?shortcut=${mode}`,
        });
        const session = (
          await cdp.send('Target.attachToTarget', { targetId: target.targetId, flatten: true })
        ).sessionId;
        await cdp.send('Runtime.enable', {}, session);
        await waitFor(
          () =>
            evalIn(
              cdp,
              session,
              `!!chrome._mock && (document.getElementById('songs-view')?.hidden === false || document.querySelectorAll('.row').length >= 1)`,
            ),
          30000,
        ).catch(() => false);
        await sleep(250);
        out[mode] = await evalIn(
          cdp,
          session,
          `({
             songsHidden: document.getElementById('songs-view').hidden,
             mediaHidden: document.getElementById('media-view').hidden,
             settingsHidden: document.getElementById('settings').hidden,
             backFocused: document.activeElement === document.getElementById('songs-back'),
             expanded: document.getElementById('identify-toggle').getAttribute('aria-expanded'),
             starts: chrome._mock.identifyMessages.filter((m) => m.type === 'mcp-identify-start').length,
           })`,
        );
      }
      return out;
    })();
    const shortcutPopupOk =
      shortcutPopup?.recent?.songsHidden === false &&
      shortcutPopup.recent.mediaHidden === true &&
      shortcutPopup.recent.settingsHidden === true &&
      shortcutPopup.recent.backFocused === true &&
      shortcutPopup.recent.expanded === 'true' &&
      shortcutPopup.recent.starts === 0 &&
      shortcutPopup?.stale?.songsHidden === true &&
      shortcutPopup.stale.mediaHidden === false &&
      shortcutPopup.stale.backFocused === false;
    if (!shortcutPopupOk) {
      failed = true;
      console.error(`FAIL  popup shortcut view: ${JSON.stringify(shortcutPopup)}`);
    } else {
      console.log('  ok  popup shortcut landing: opens on Songs within 60 s without auto-starting; stale timestamp stays on media');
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

         // 0. A stale tab.audible after an element pause must not keep the card
         // showing playing; a later external resume ends the hold at once, and
         // a failed pause command rolls back to the prior truth.
         {
           const tab = chrome._mock.addTab({
             title: 'Pause hold',
             url: 'https://example.com/pause-hold',
             elements: [media('Pause hold', { playing: true })],
           });
           chrome._mock.fireUpdated(tab.id, { audible: true });
           await until(() => {
             const candidate = rowFor('Pause hold');
             return candidate && !candidate.querySelector('.pos').disabled ? candidate : null;
           }, 'Pause hold ready');
           const row = rowFor('Pause hold');
           const el = tab._elements[0];
           const pauseAllBtn = document.getElementById('pause-all');
           chrome._mock.setStaleAudible(tab.id, true);
           const before = {
             aria: row.querySelector('.play').getAttribute('aria-label'),
             paused: row.classList.contains('paused'),
           };
           row.querySelector('.play').click();
           await sleep(300); // the mock reported "unchanged 300 ms after click"
           const afterPause = {
             elPaused: el.paused,
             audible: tab.audible,
             aria: row.querySelector('.play').getAttribute('aria-label'),
             eqHidden: row.querySelector('.eq').hidden,
             paused: row.classList.contains('paused'),
             pauseAllDisabled: pauseAllBtn.disabled,
           };
           // later external resume on the page: ping/probe reports playing
           el.play();
           chrome._mock.fireUpdated(tab.id, { audible: true });
           const resumed = await settle(
             () =>
               row.querySelector('.play').getAttribute('aria-label') === 'Pause' &&
               !row.classList.contains('paused') &&
               !row.querySelector('.eq').hidden &&
               !pauseAllBtn.disabled,
             2000,
           );
           record(
             'pauseHoldStaleAudible',
             before.aria === 'Pause' && !before.paused &&
               afterPause.elPaused && afterPause.audible === true &&
               afterPause.aria === 'Play' && afterPause.eqHidden === true &&
               afterPause.paused === true && afterPause.pauseAllDisabled === true &&
               resumed,
             { before, afterPause, resumed },
           );
           chrome._mock.setStaleAudible(tab.id, false);
           await sleep(30);
           chrome._mock.failNextExecuteScript(tab.id, 'pause command failed', 'pageToggle');
           const failBefore = {
             aria: row.querySelector('.play').getAttribute('aria-label'),
             paused: row.classList.contains('paused'),
           };
           row.querySelector('.play').click();
           const rolledBack = await settle(
             () =>
               row.querySelector('.play').getAttribute('aria-label') === 'Pause' &&
               !row.classList.contains('paused') &&
               !row.querySelector('.eq').hidden &&
               !el.paused,
             2000,
           );
           record(
             'pauseFailureRollsBack',
             failBefore.aria === 'Pause' && !failBefore.paused && rolledBack,
             { failBefore, after: {
               aria: row.querySelector('.play').getAttribute('aria-label'),
               paused: row.classList.contains('paused'),
               elPaused: el.paused,
             } },
           );
           await chrome.tabs.remove(tab.id);
           await sleep(50);
         }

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
      'pauseHoldStaleAudible', 'pauseFailureRollsBack',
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

    // --- v2.5 loop button + injected loop guard --------------------------------
    const loopTargetPage = await cdp.send('Target.createTarget', {
      url: `http://127.0.0.1:${SERVE_PORT}/test/popup-mock.html?races=1`,
    });
    const loopSession = (
      await cdp.send('Target.attachToTarget', { targetId: loopTargetPage.targetId, flatten: true })
    ).sessionId;
    await cdp.send('Runtime.enable', {}, loopSession);
    await waitFor(() => evalIn(cdp, loopSession, `!!chrome._mock`), 15000);
    const loopUi = await evalIn(
      cdp,
      loopSession,
      `(async () => {
         const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
         const until = async (fn, label, ms = 5000) => {
           const end = Date.now() + ms;
           let last;
           while (Date.now() < end) {
             last = await fn();
             if (last) return last;
             await sleep(20);
           }
           throw new Error(label + ': last=' + JSON.stringify(last));
         };
         const failures = [];
         const expect = (name, ok, detail) => {
           if (!ok) failures.push(detail === undefined ? name : name + ':' + JSON.stringify(detail));
         };
         const rows = () => [...document.querySelectorAll('.row')];
         const rowFor = (title) => rows().find((r) => r.querySelector('.t-title').textContent.includes(title));
         const videoDef = (title, extra = {}) => ({
           title,
           url: 'https://www.youtube.com/watch?v=' + encodeURIComponent(title),
           favicon: 'data:image/svg+xml,%3Csvg xmlns=%22http://www.w3.org/2000/svg%22 width=%2232%22 height=%2232%22%3E%3Crect width=%2232%22 height=%2232%22 fill=%22%23f00%22/%3E%3C/svg%3E',
           elements: [{ tag: 'VIDEO', playing: true, time: 10, duration: 100, volume: 0.8, ...extra }],
         });
         await sleep(60); // popup init on the empty page

         const tab = chrome._mock.addTab(videoDef('Loop video'));
         chrome._mock.fireUpdated(tab.id, { audible: true });
         await until(() => {
           const r = rowFor('Loop video');
           return r && !r.querySelector('.pos').disabled && !r.querySelector('.fav').hidden ? r : null;
         }, 'loop row ready');
         const row = rowFor('Loop video');
         const art = row.querySelector('.art');
         const play = row.querySelector('.play');
         const fav = row.querySelector('.fav');
         const stack = row.querySelector('.t-stack');
         const artRect = art.getBoundingClientRect();
         const playRect = play.getBoundingClientRect();
         const playIconRect = play.querySelector('svg').getBoundingClientRect();
         const stackRect = stack.getBoundingClientRect();
         const favStyle = getComputedStyle(fav);
         expect('card art and play are 44px; play icon is 20px with 8px radius',
           Math.round(artRect.width) === 44 && Math.round(artRect.height) === 44 &&
             Math.round(playRect.width) === 44 && Math.round(playRect.height) === 44 &&
             Math.round(playIconRect.width) === 20 && Math.round(playIconRect.height) === 20 &&
             getComputedStyle(play).borderRadius === '8px',
           { art: [artRect.width, artRect.height], play: [playRect.width, playRect.height],
             icon: [playIconRect.width, playIconRect.height], radius: getComputedStyle(play).borderRadius });
         expect('favicon stays 20px and centred; title/site stay vertically centred',
           !fav.hidden && favStyle.objectFit === 'contain' &&
             favStyle.paddingLeft === '12px' && favStyle.paddingRight === '12px' &&
             favStyle.paddingTop === '12px' && favStyle.paddingBottom === '12px' &&
             Math.round(fav.getBoundingClientRect().width - 24) === 20 &&
             Math.abs((stackRect.top + stackRect.height / 2) - (artRect.top + artRect.height / 2)) <= 1,
           { padding: favStyle.padding, favWidth: fav.getBoundingClientRect().width,
             stackCenter: stackRect.top + stackRect.height / 2, artCenter: artRect.top + artRect.height / 2 });
         const loopBtn = row.querySelector('.loop');
         const speedCluster = row.querySelector('.speed-cluster');
         const muteBtn = row.querySelector('.mute');
         expect('loop is a 28px icon button directly after speed and before mute',
           !!loopBtn && loopBtn.tagName === 'BUTTON' &&
             speedCluster.nextElementSibling === loopBtn &&
             loopBtn.nextElementSibling === muteBtn &&
             Math.round(loopBtn.getBoundingClientRect().width) === 28 &&
             Math.round(loopBtn.getBoundingClientRect().height) === 28 &&
             loopBtn.getAttribute('aria-label') === 'Loop' &&
             loopBtn.getAttribute('aria-pressed') === 'false' &&
             loopBtn.getAttribute('title') === 'Loop off',
           loopBtn ? {
             afterSpeed: speedCluster.nextElementSibling === loopBtn,
             beforeMute: loopBtn.nextElementSibling === muteBtn,
             w: Math.round(loopBtn.getBoundingClientRect().width),
             h: Math.round(loopBtn.getBoundingClientRect().height),
             label: loopBtn.getAttribute('aria-label'),
             pressed: loopBtn.getAttribute('aria-pressed'),
             title: loopBtn.getAttribute('title'),
           } : null);
         expect('loop glyph uses the supplied 24-grid path',
           loopBtn.querySelector('svg')?.getAttribute('viewBox') === '0 0 24 24' &&
             loopBtn.querySelector('svg path')?.getAttribute('d') ===
               'M17 2.5 20.5 6 17 9.5M3.5 12v-1.5a4.5 4.5 0 0 1 4.5-4.5h12.5M7 21.5 3.5 18 7 14.5M20.5 12v1.5A4.5 4.5 0 0 1 16 18H3.5',
           loopBtn.querySelector('svg path')?.getAttribute('d'));

         loopBtn.click();
         await until(
           () => tab._elements[0].loop === true && loopBtn.getAttribute('aria-pressed') === 'true' && loopBtn.classList.contains('on'),
           'loop on',
         );
         expect('loop click sets element.loop and burgundy .on state',
           tab._elements[0].loop === true && loopBtn.classList.contains('on') &&
             loopBtn.getAttribute('aria-pressed') === 'true' &&
             loopBtn.getAttribute('title') === 'Loop on');
         expect('enabling loop installs the self-removing loop guard',
           chrome._mock.scriptingCalls.some((c) => c.func === 'installLoopGuard' && c.target.tabId === tab.id));

         // Reset + boost + PiP all showing must stay on one line.
         row.querySelector('.rate-inc').click();
         await until(() => !row.querySelector('.rate-reset').hidden, 'reset visible');
         await chrome.storage.session.set({ boosts: { [tab.id]: { gain: 200, state: 'active' } } });
         await until(() => row.querySelector('.boost-btn').classList.contains('active'), 'boost active');
         const visibleControls = [...row.querySelectorAll('.card-controls > *')].filter(
           (el) => !el.hidden && getComputedStyle(el).display !== 'none',
         );
         const centers = visibleControls.map((el) => {
           const r = el.getBoundingClientRect();
           return Math.round(r.top + r.height / 2);
         });
         expect('controls row does not wrap with reset, boost and PiP showing',
           !row.querySelector('.rate-reset').hidden && !row.querySelector('.pip').hidden &&
             new Set(centers).size === 1 &&
             visibleControls.some((el) => el.classList.contains('loop')),
           { centers, pipHidden: row.querySelector('.pip').hidden, resetHidden: row.querySelector('.rate-reset').hidden });
         await chrome.storage.session.set({ boosts: {} });
         row.querySelector('.rate-reset').click();
         await until(() => row.querySelector('.rate-reset').hidden, 'reset hidden');

         // Turn ours off, then let the page set loop itself: state comes from
         // element.loop, and the page's loop is never claimed by the guard.
         loopBtn.click();
         await until(() => tab._elements[0].loop === false && loopBtn.getAttribute('aria-pressed') === 'false', 'loop off');
         tab._elements[0].loop = true;
         row.querySelector('.vol-btn').click(); // open popover -> fresh ping
         await until(() => loopBtn.getAttribute('aria-pressed') === 'true', 'page-set loop reflected');
         expect('page-set loop shows on and stays page-owned',
           loopBtn.classList.contains('on') && tab._elements[0].__mcpLoopOwned !== true,
           { owned: tab._elements[0].__mcpLoopOwned });
         tab._elements[0].loop = false;
         row.querySelector('.vol-btn').click(); // close
         row.querySelector('.vol-btn').click(); // reopen -> fresh ping
         await until(() => loopBtn.getAttribute('aria-pressed') === 'false', 'page loop off reflected');

         // Disabled during .ad-showing
         tab._frames.get(0)._adShowing = true;
         row.querySelector('.vol-btn').click(); // close
         row.querySelector('.vol-btn').click(); // reopen -> ping
         await until(() => loopBtn.disabled && loopBtn.title === 'Loop disabled during ads', 'ad disables loop');
         expect('loop button is disabled during .ad-showing', loopBtn.disabled && loopBtn.title === 'Loop disabled during ads');
         tab._frames.get(0)._adShowing = false;
         row.querySelector('.vol-btn').click(); // close
         row.querySelector('.vol-btn').click(); // reopen -> ping
         await until(() => !loopBtn.disabled, 'ad end re-enables loop');
         expect('loop button re-enables after the ad', !loopBtn.disabled);

         // Disabled on live streams
         const liveTab = chrome._mock.addTab({
           title: 'Loop live stream',
           url: 'https://example.com/live',
           elements: [{ tag: 'VIDEO', playing: true, time: 5, duration: Infinity }],
         });
         chrome._mock.fireUpdated(liveTab.id, { audible: true });
         await until(() => {
           const r = rowFor('Loop live stream');
           return r && r.querySelector('.card-timeline')?.classList.contains('live') ? r : null;
         }, 'live row ready');
         const liveLoop = rowFor('Loop live stream').querySelector('.loop');
         expect('loop is disabled on live streams',
           liveLoop.disabled && liveLoop.title === 'Loop is unavailable on live streams',
           { disabled: liveLoop.disabled, title: liveLoop.title });

         // Disabled with no media element
         const silentTab = chrome._mock.addTab({
           title: 'Loop no element',
           url: 'https://example.com/no-element',
         });
         chrome._mock.fireUpdated(silentTab.id, { audible: true });
         await until(() => !!rowFor('Loop no element'), 'no-element row listed');
         await sleep(80);
         const emptyLoop = rowFor('Loop no element').querySelector('.loop');
         expect('loop is disabled when there is no element', emptyLoop.disabled, { disabled: emptyLoop.disabled });

         await chrome.tabs.remove(tab.id);
         await chrome.tabs.remove(liveTab.id);
         await chrome.tabs.remove(silentTab.id);
         await sleep(50);
         return { failures };
       })()`,
      true,
      45000,
    );
    if (loopUi?.failures?.length) {
      failed = true;
      console.error(`FAIL  popup v2.5 loop button: ${JSON.stringify(loopUi)}`);
    } else {
      console.log('  ok  popup v2.5 loop: order/size/icon/aria, element truth, guard injection, no-wrap layout, ad/live/no-element disable');
    }

    // Injected loop guard in a real document: URL/v changes clear only our
    // loop, page-owned loops survive, ads suspend and restore, teardown is clean.
    const guardTarget = await cdp.send('Target.createTarget', {
      url: `http://127.0.0.1:${SERVE_PORT}/test/media-audio.html`,
    });
    const guardSession = (
      await cdp.send('Target.attachToTarget', { targetId: guardTarget.targetId, flatten: true })
    ).sessionId;
    await cdp.send('Runtime.enable', {}, guardSession);
    await waitFor(() => evalIn(cdp, guardSession, `document.readyState === 'complete' && !!document.querySelector('audio')`));
    const guardResult = await evalIn(
      cdp,
      guardSession,
      `(async () => {
         const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
         const { installLoopGuard } = await import('/extension/lib/loop.js');
         const audio = document.querySelector('audio');
         const failures = [];
         const expect = (name, ok, detail) => {
           if (!ok) failures.push(detail === undefined ? name : name + ':' + JSON.stringify(detail));
         };
         history.replaceState({}, '', '/test/media-audio.html?v=first');
         audio.loop = true;
         audio.__mcpLoopOwned = true;
         globalThis.__mcpLoopElement = audio;
         const first = installLoopGuard();
         expect('guard installs for an owned loop', first.guarded === true && !!window.__mcpLoopGuard);

         // Ad marker: suspend (no ad loop), then restore when it ends.
         const player = document.createElement('div');
         player.className = 'player';
         document.body.append(player);
         player.classList.add('ad-showing');
         await sleep(30);
         expect('guard suspends our loop during .ad-showing',
           audio.loop === false && !!window.__mcpLoopGuard, { loop: audio.loop });
         player.classList.remove('ad-showing');
         await sleep(30);
         expect('guard restores our loop after the ad', audio.loop === true);

         // Video change (YouTube v parameter) turns our loop off, even with no popup.
         history.pushState({}, '', '/test/media-audio.html?v=second');
         window.dispatchEvent(new PopStateEvent('popstate'));
         await sleep(30);
         expect('v-parameter change clears our loop and self-removes',
           audio.loop === false && !window.__mcpLoopGuard && audio.__mcpLoopOwned !== true && !globalThis.__mcpLoopElement,
           { loop: audio.loop, guard: !!window.__mcpLoopGuard, owned: audio.__mcpLoopOwned });

         // A loop the page set itself is never claimed or cleared.
         audio.loop = true;
         delete audio.__mcpLoopOwned;
         globalThis.__mcpLoopElement = null;
         const ignored = installLoopGuard();
         history.pushState({}, '', '/test/media-audio.html?v=third');
         window.dispatchEvent(new PopStateEvent('popstate'));
         await sleep(30);
         expect('page-set loop is never owned or turned off',
           ignored.guarded === false && audio.loop === true && audio.__mcpLoopOwned !== true);

         // URL elsewhere: full URL identifies the track.
         history.replaceState({}, '', '/test/media-audio.html?clip=one');
         audio.loop = true;
         audio.__mcpLoopOwned = true;
         globalThis.__mcpLoopElement = audio;
         installLoopGuard();
         history.pushState({}, '', '/test/media-audio.html?clip=two');
         window.dispatchEvent(new PopStateEvent('popstate'));
         await sleep(30);
         expect('URL change elsewhere clears our loop',
           audio.loop === false && !window.__mcpLoopGuard && audio.__mcpLoopOwned !== true);

         // The page turning our loop off releases ownership and self-removes.
         history.replaceState({}, '', '/test/media-audio.html?clip=one');
         audio.loop = true;
         audio.__mcpLoopOwned = true;
         globalThis.__mcpLoopElement = audio;
         installLoopGuard();
         audio.loop = false;
         await sleep(30);
         expect('page turning off our loop self-removes the guard',
           audio.loop === false && !window.__mcpLoopGuard && audio.__mcpLoopOwned !== true,
           { loop: audio.loop, guard: !!window.__mcpLoopGuard, owned: audio.__mcpLoopOwned });
         player.remove();
         return { failures };
       })()`,
      true,
      20000,
    );
    if (guardResult?.failures?.length) {
      failed = true;
      console.error(`FAIL  loop guard: ${JSON.stringify(guardResult)}`);
    } else {
      console.log('  ok  loop guard: v/URL changes clear only our loop, page-set loop survives, ads suspend/restore, self-removes');
    }

    // --- v2.5.1 card order + current-tab marker --------------------------------
    const orderTarget = await cdp.send('Target.createTarget', {
      url: `http://127.0.0.1:${SERVE_PORT}/test/popup-mock.html?order=1`,
    });
    const orderSession = (
      await cdp.send('Target.attachToTarget', { targetId: orderTarget.targetId, flatten: true })
    ).sessionId;
    await cdp.send('Runtime.enable', {}, orderSession);
    await waitFor(() => evalIn(cdp, orderSession, `!!chrome._mock`), 15000);
    const orderUi = await evalIn(
      cdp,
      orderSession,
      `(async () => {
         const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
         const until = async (fn, label, ms = 6000) => {
           const end = Date.now() + ms;
           let last;
           while (Date.now() < end) {
             last = await fn();
             if (last) return last;
             await sleep(25);
           }
           throw new Error(label + ': last=' + JSON.stringify(last));
         };
         const failures = [];
         const expect = (name, ok, detail) => {
           if (!ok) failures.push(detail === undefined ? name : name + ':' + JSON.stringify(detail));
         };
         const titles = () => [...document.querySelectorAll('#list .row .t-title')].map((n) => n.textContent);
         const rowByTitle = (title) =>
           [...document.querySelectorAll('#list .row')].find((r) => r.querySelector('.t-title').textContent === title);
         const markers = () =>
           [...document.querySelectorAll('#list .row')].map((r) => ({
             title: r.querySelector('.t-title').textContent,
             current: r.querySelector('.t-site').hasAttribute('data-current'),
             before: getComputedStyle(r.querySelector('.t-site'), '::before').content,
             weight: getComputedStyle(r.querySelector('.t-site'), '::before').fontWeight,
           }));
         const initialOrder = [
           'Order W1 pinned paused',
           'Order W2 active',
           'Order W1 playing 1',
           'Order W1 playing 2',
           'Order W3 playing',
           'Order W2 paused',
           'Order W1 paused low id',
           'Order W3 paused',
         ];
         await until(() => JSON.stringify(titles()) === JSON.stringify(initialOrder), 'initial current-tab order');
         expect('card order is pinned, current tab, playing, paused with current-window preference',
           JSON.stringify(titles()) === JSON.stringify(initialOrder), titles());
         const initialMarkers = markers();
         const currentMarks = initialMarkers.filter((m) => m.current);
         expect('only the active tab carries the current-tab marker and This tab · pseudo-text',
           currentMarks.length === 1 &&
             currentMarks[0].title === 'Order W2 active' &&
             currentMarks[0].before.includes('This tab') &&
             currentMarks[0].weight === '510' &&
             initialMarkers.filter((m) => !m.current).every((m) => m.before === 'none'),
           initialMarkers);

         // Play/pause never re-sorts the list.
         rowByTitle('Order W1 playing 1').querySelector('.play').click();
         await until(() => rowByTitle('Order W1 playing 1')?.classList.contains('paused'), 'play row pauses');
         await sleep(60);
         expect('pausing a card does not re-sort the list',
           JSON.stringify(titles()) === JSON.stringify(initialOrder), titles());
         rowByTitle('Order W1 playing 1').querySelector('.play').click();
         await until(() => !rowByTitle('Order W1 playing 1')?.classList.contains('paused'), 'play row resumes');
         await sleep(60);
         expect('playing a card does not re-sort the list',
           JSON.stringify(titles()) === JSON.stringify(initialOrder), titles());

         // Switching the active tab updates currentWindowId, marker and order.
         chrome._mock.fireActivated(7); // Order W1 paused low id (window 1)
         const activatedOrder = [
           'Order W1 pinned paused',
           'Order W1 paused low id',
           'Order W1 playing 1',
           'Order W1 playing 2',
           'Order W2 active',
           'Order W3 playing',
           'Order W2 paused',
           'Order W3 paused',
         ];
         await until(() => JSON.stringify(titles()) === JSON.stringify(activatedOrder), 'activation reorder');
         const afterMarkers = markers();
         const afterMarks = afterMarkers.filter((m) => m.current);
         expect('active-tab change updates the marker and current-window ordering',
           JSON.stringify(titles()) === JSON.stringify(activatedOrder) &&
             afterMarks.length === 1 &&
             afterMarks[0].title === 'Order W1 paused low id' &&
             afterMarks[0].before.includes('This tab') &&
             afterMarkers.find((m) => m.title === 'Order W2 active')?.current === false,
           { titles: titles(), markers: afterMarkers });
         return { failures };
       })()`,
      true,
      30000,
    );
    if (orderUi?.failures?.length) {
      failed = true;
      console.error(`FAIL  popup v2.5.1 card order: ${JSON.stringify(orderUi)}`);
    } else {
      console.log('  ok  popup v2.5.1 card order: pinned → current tab → playing → paused, current-window preference, This tab marker, play/pause keeps order');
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
