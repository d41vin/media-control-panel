// Regenerates the README screenshots from the REAL extension action popup.
//
//   node scripts/screenshot.mjs     (also: npm run shots)
//
// A headed Google Chrome window opens briefly (Edge via MCP_BROWSER=edge)
// with the unpacked extension loaded and two real tabs playing (youtube.com
// when the network allows it, plus a local sample). The actual toolbar
// action popup is opened with chrome.action.openPopup() — anchored to the
// toolbar, i.e. the real browser bubble, NOT a tab rendering of popup.html —
// and its content is captured over CDP:
//
//   docs/screenshots/popup-card.png      one media card (real popup)
//   docs/screenshots/popup-volume.png    volume popover: Tab audio / Player audio
//   docs/screenshots/popup-settings.png  settings panel, light theme
//   docs/screenshots/popup-settings-dark.png  settings panel, dark theme
//   docs/screenshots/popup-light.png     light theme, multi-card
//   docs/screenshots/popup-dark.png      dark theme, multi-card
//   docs/screenshots/songs/*.png         every Songs state + Settings states,
//                                        each in dark and light, seeded through
//                                        the same chrome.storage keys real runs
//                                        write (the popup itself is the real
//                                        action popup)
//
// What a CDP screenshot of the popup contains: the popup's own document, at
// its real size, exactly what the browser renders inside the bubble. The
// bubble's OUTER frame, shadow and rounded window decorations are drawn by
// the browser's UI layer and are not part of a page capture — the shots are
// the internal popup surface only, as it actually appears. No fake backdrop
// is painted; the document's own theme background fills the frame.

import { spawn } from 'node:child_process';
import { mkdtempSync, existsSync, mkdirSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { assertDebugPortFree, browserName, browserPath as browserPathOf, browserVersion, cleanupBrowserRig, ensureExtension, extensionArgs } from './browser.mjs';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
// the repo keeps the extension in extension/; the packaged archive has it
// at its root (manifest at the archive root) — resolve whichever this is
const EXT = existsSync(join(ROOT, 'extension', 'manifest.json')) ? join(ROOT, 'extension') : ROOT;
const PORT = 9228;
const SERVE_PORT = 8080;
const OUT = join(ROOT, 'docs', 'screenshots');
const SONGS_OUT = join(OUT, 'songs');

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

class Cdp {
  constructor(ws) {
    this.ws = ws;
    this.id = 0;
    this.pending = new Map();
    ws.addEventListener('message', (ev) => {
      const msg = JSON.parse(ev.data);
      if (msg.id && this.pending.has(msg.id)) {
        const { resolve, reject } = this.pending.get(msg.id);
        this.pending.delete(msg.id);
        msg.error ? reject(new Error(msg.error.message)) : resolve(msg.result);
      }
    });
  }
  send(method, params = {}, sessionId) {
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
      }, 30000);
    });
  }
}

async function evalIn(cdp, sessionId, expression, awaitPromise = false) {
  const r = await cdp.send('Runtime.evaluate', { expression, returnByValue: true, awaitPromise }, sessionId);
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

async function main() {
  const server = spawn(process.execPath, [join(ROOT, 'serve.mjs')], { stdio: 'ignore' });
  const profile = mkdtempSync(join(tmpdir(), 'mcp-shots-'));
  console.log(`temporary profile: ${profile}`);
  let browserProcess = null;
  let ws = null;
  let cdp = null;

  try {
    await assertDebugPortFree(PORT);
    await waitFor(async () => {
      const r = await fetch(`http://127.0.0.1:${SERVE_PORT}/test/media-page.html`);
      return r.ok;
    }, 8000);

    const browserPath = browserPathOf();
    console.log(`browser: ${browserName()} ${browserVersion(browserPath) ?? '(version unknown)'} — ${browserPath}`);
    // headed: the real action popup needs a focused window; no headless flag
    browserProcess = spawn(
      browserPath,
      [
        `--remote-debugging-port=${PORT}`,
        `--user-data-dir=${profile}`,
        '--no-first-run',
        '--no-default-browser-check',
        ...extensionArgs(EXT),
        '--autoplay-policy=no-user-gesture-required',
        '--mute-audio', // no audible noise while capturing
        '--window-size=760,900',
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
    const loadedId = await ensureExtension((method, params) => cdp.send(method, params), EXT);
    const expectedWorkerUrl = loadedId ? `chrome-extension://${loadedId}/background.js` : null;

    console.log('browser up; waiting for the service worker');
    const sw = await waitFor(async () => {
      const { targetInfos } = await cdp.send('Target.getTargets');
      // Match OUR worker: Chrome ships built-in extensions that also have a
      // background.js, and attaching to one of those has no chrome.storage.
      return targetInfos.find(
        (t) =>
          t.type === 'service_worker' &&
          (expectedWorkerUrl ? t.url === expectedWorkerUrl : t.url.endsWith('/background.js')),
      );
    }, 30000);
    const extId = new URL(sw.url).host;
    console.log('extension loaded:', extId);
    const swSession = (await cdp.send('Target.attachToTarget', { targetId: sw.targetId, flatten: true })).sessionId;

    // --- real content: a YouTube video (when reachable) + a local sample -----
    const yt = await cdp.send('Target.createTarget', { url: 'https://www.youtube.com/watch?v=aqz-KE-bpKQ' });
    const ytSession = (await cdp.send('Target.attachToTarget', { targetId: yt.targetId, flatten: true })).sessionId;
    let ytPlaying = false;
    try {
      await waitFor(() => evalIn(cdp, ytSession, `!!document.querySelector('video')`), 45000);
      await evalIn(
        cdp, ytSession,
        `(async () => { const v = document.querySelector('video'); try { await v.play(); } catch { document.querySelector('.ytp-large-play-button')?.click(); } })()`,
        true,
      );
      await waitFor(() => evalIn(cdp, ytSession, `document.querySelector('video') && !document.querySelector('video').paused`), 45000);
      await waitFor(() => evalIn(cdp, ytSession, `!/ad-showing/.test(document.querySelector('.html5-video-player')?.className || '')`), 60000).catch(() => {});
      await waitFor(() => evalIn(cdp, ytSession, `!!navigator.mediaSession?.metadata?.title`), 20000).catch(() => {});
      ytPlaying = true;
    } catch (e) {
      console.log(`youtube unavailable for the shots (${e.message.slice(0, 80)}) — using local content only`);
    }
    const ytTabId = await evalIn(cdp, swSession, `chrome.tabs.query({url:'https://www.youtube.com/*'}).then(t => t[0]?.id)`, true);

    // single-audio fixture: the media-page's live canvas element would take
    // primacy once its tone ends and truthfully render as LIVE in the card
    const local = await cdp.send('Target.createTarget', { url: `http://localhost:${SERVE_PORT}/test/media-audio.html` });
    const localSession = (await cdp.send('Target.attachToTarget', { targetId: local.targetId, flatten: true })).sessionId;
    await waitFor(() => evalIn(cdp, localSession, `!!document.querySelector('audio')`));
    await evalIn(cdp, localSession, `document.title = 'Big Buck Bunny — sample media'`);
    await evalIn(
      cdp, localSession,
      `(() => { const a = document.querySelector('audio'); a.loop = true; a.currentTime = 0; a.play().catch(() => {}); })()`,
    ).catch(() => {});
    await sleep(500);
    const localTabId = await evalIn(cdp, swSession, `chrome.tabs.query({url:'http://localhost:${SERVE_PORT}/*'}).then(t => t[0]?.id)`, true);

    const seedRecent = (ids) =>
      evalIn(cdp, swSession, `chrome.storage.session.set({ recent: ${JSON.stringify(ids)} })`, true);

    /** Open the REAL toolbar action popup; returns its target + session. */
    const openActionPopup = async (recentIds, { waitRows = 1, settleMs = 700 } = {}) => {
      await seedRecent(recentIds);
      const winId = await evalIn(cdp, swSession, `chrome.windows.getCurrent().then((w) => w.id)`, true);
      await evalIn(cdp, swSession, `chrome.windows.update(${winId}, { focused: true }).catch(() => {})`, true);
      await sleep(400);
      await evalIn(cdp, swSession, `chrome.action.openPopup()`, true);
      const target = await waitFor(async () => {
        const { targetInfos } = await cdp.send('Target.getTargets');
        return targetInfos.find((t) => t.type === 'page' && t.url.endsWith('/popup.html'));
      }, 15000);
      const session = (await cdp.send('Target.attachToTarget', { targetId: target.targetId, flatten: true })).sessionId;
      await waitFor(
        () =>
          evalIn(
            cdp,
            session,
            `document.readyState === 'complete' && !!document.getElementById('identify-toggle')`,
          ),
        20000,
      );
      if (waitRows > 0) {
        await waitFor(
          () => evalIn(cdp, session, `document.querySelectorAll('.row').length >= ${waitRows}`),
          20000,
        );
      }
      await sleep(settleMs); // probes/init settle (artwork/titles)
      await evalIn(cdp, session, `document.fonts.ready.then(() => true)`, true).catch(() => {});
      return { target, session };
    };

    const closeActionPopup = async (target) => {
      await cdp.send('Target.closeTarget', { targetId: target.targetId }).catch(() => {});
      await sleep(500);
    };

    const artSettled = (s) =>
      evalIn(
        cdp, s,
        `(() => {
           const imgs = [...document.querySelectorAll('.art img:not([hidden]), img.match-art, img.song-art')];
           return imgs.every((img) => img.complete && img.naturalWidth > 0);
         })()`,
      ).catch(() => true);

    // The capture is the popup document itself at its real size — the bubble
    // frame/shadow is browser UI and is not part of a page capture.
    const shot = async (s, name, subdir = null) => {
      await waitFor(() => artSettled(s), 8000).catch(() => {});
      await sleep(350);
      const img = await cdp.send('Page.captureScreenshot', { format: 'png' }, s);
      const out = subdir ? join(subdir, name) : join(OUT, name);
      writeFileSync(out, Buffer.from(img.data, 'base64'));
      console.log(`wrote ${out}`);
    };

    // --- 1) real popup with one media card -----------------------------------
    let popup = await openActionPopup(ytPlaying ? [ytTabId] : [localTabId]);
    const geom = await evalIn(
      cdp, popup.session,
      `({ w: innerWidth, h: innerHeight,
         htmlBg: getComputedStyle(document.documentElement).backgroundColor,
         bodyBg: getComputedStyle(document.body).backgroundColor,
         bodyRadius: getComputedStyle(document.body).borderRadius })`,
    );
    console.log('real popup geometry:', JSON.stringify(geom));
    // explicit light theme so the shot is deterministic (real selector)
    await evalIn(cdp, popup.session, `document.getElementById('settings-toggle').click()`);
    await evalIn(cdp, popup.session, `document.querySelector('[data-theme-value="light"]').click()`);
    await sleep(300);
    await evalIn(cdp, popup.session, `document.getElementById('settings-toggle').click()`);
    await sleep(400);
    await evalIn(cdp, popup.session, `document.activeElement?.blur?.()`);
    await shot(popup.session, 'popup-card.png');
    await closeActionPopup(popup.target);

    // --- 2..6) real popup with two cards, volume, settings, light/dark -------
    popup = await openActionPopup(ytPlaying ? [ytTabId, localTabId] : [localTabId]);
    await waitFor(() => evalIn(cdp, popup.session, `document.querySelectorAll('.row').length >= ${ytPlaying ? 2 : 1}`), 15000);
    await evalIn(cdp, popup.session, `document.getElementById('settings-toggle').click()`);
    await evalIn(cdp, popup.session, `document.querySelector('[data-theme-value="light"]').click()`);
    await sleep(300);
    await evalIn(cdp, popup.session, `document.getElementById('settings-toggle').click()`);
    await sleep(400);

    // volume popover: both audio truths, with the player muted to show the
    // accent state (tab audio stays independent)
    const rowExpr = `[...document.querySelectorAll('.row')].find((r) => r.querySelector('.t-site').textContent.includes(${ytPlaying ? "'youtube'" : "'localhost'"}))`;
    await evalIn(cdp, popup.session, `((${rowExpr}) || document.querySelector('.row')).querySelector('.vol-btn').click()`);
    await sleep(700);
    await evalIn(cdp, popup.session, `((${rowExpr}) || document.querySelector('.row')).querySelector('.player-audio').click()`).catch(() => {});
    await sleep(900);
    await evalIn(cdp, popup.session, `document.activeElement?.blur?.()`);
    await shot(popup.session, 'popup-volume.png');

    // settings panel (close any open popover first)
    await evalIn(cdp, popup.session, `[...document.querySelectorAll('.row')].forEach((r) => { if (r.querySelector('.vol-pop').classList.contains('open')) r.querySelector('.vol-btn').click(); })`).catch(() => {});
    await sleep(300);
    await evalIn(cdp, popup.session, `document.getElementById('settings-toggle').click()`);
    await sleep(500);
    await shot(popup.session, 'popup-settings.png');

    // light + dark multi-card (settings closed, theme via the real selector)
    await evalIn(cdp, popup.session, `document.getElementById('settings-toggle').click()`);
    await evalIn(cdp, popup.session, `document.querySelector('[data-theme-value="light"]').click()`);
    await sleep(500);
    await evalIn(cdp, popup.session, `document.activeElement?.blur?.()`);
    await shot(popup.session, 'popup-light.png');
    await evalIn(cdp, popup.session, `document.getElementById('settings-toggle').click()`);
    await evalIn(cdp, popup.session, `document.querySelector('[data-theme-value="dark"]').click()`);
    await sleep(300);
    await evalIn(cdp, popup.session, `document.getElementById('settings-toggle').click()`);
    await sleep(500);
    await evalIn(cdp, popup.session, `document.activeElement?.blur?.()`);
    await shot(popup.session, 'popup-dark.png');
    await closeActionPopup(popup.target);

    // --- 7) Songs state + Settings gallery (dark + light) --------------------
    // Every state is rendered by the real action popup from the same
    // chrome.storage.session/local keys a real run writes. An idle local tab
    // is active so opening Songs cannot auto-start a real capture run.
    mkdirSync(SONGS_OUT, { recursive: true });
    const idleUrl = `http://localhost:${SERVE_PORT}/test/media-audio.html?shots=idle`;
    const idleTarget = await cdp.send('Target.createTarget', { url: idleUrl });
    const idleSession = (await cdp.send('Target.attachToTarget', { targetId: idleTarget.targetId, flatten: true })).sessionId;
    await waitFor(() => evalIn(cdp, idleSession, `document.readyState === 'complete' && !!document.querySelector('audio')`));
    await evalIn(
      cdp,
      idleSession,
      `(() => {
         const a = document.querySelector('audio');
         a.pause();
         document.title = 'Midnight City — sample audio';
       })()`,
    );
    const idleTabId = await waitFor(
      () =>
        evalIn(
          cdp,
          swSession,
          `chrome.tabs.query({ url: ${JSON.stringify(idleUrl)} }).then((t) => t[0]?.id)`,
          true,
        ),
      10000,
    );
    await evalIn(cdp, swSession, `chrome.tabs.update(${idleTabId}, { active: true })`, true);
    await waitFor(
      () =>
        evalIn(
          cdp,
          swSession,
          `chrome.tabs.query({ active: true, currentWindow: true }).then((t) => t[0]?.id === ${idleTabId})`,
          true,
        ),
      5000,
    );
    await waitFor(
      () =>
        evalIn(
          cdp,
          swSession,
          `chrome.tabs.get(${idleTabId}).then((t) => t.title === 'Midnight City — sample audio')`,
          true,
        ),
      5000,
    ).catch(() => {});
    const idleTab = await evalIn(
      cdp,
      swSession,
      `chrome.tabs.query({ active: true, currentWindow: true }).then((t) => ({ id: t[0].id, url: t[0].url }))`,
      true,
    );

    const sessionSet = (patch) =>
      evalIn(cdp, swSession, `chrome.storage.session.set(${JSON.stringify(patch)})`, true);
    const sessionRemove = (keys) =>
      evalIn(cdp, swSession, `chrome.storage.session.remove(${JSON.stringify(keys)})`, true);
    const localSet = (patch) =>
      evalIn(cdp, swSession, `chrome.storage.local.set(${JSON.stringify(patch)})`, true);
    const localRemove = (keys) =>
      evalIn(cdp, swSession, `chrome.storage.local.remove(${JSON.stringify(keys)})`, true);

    const ART = {
      midnight:
        'https://is1-ssl.mzstatic.com/image/thumb/Music221/v4/73/c6/ed/73c6edb3-924c-27f0-28f8-1470906d6780/cover.jpg/100x100bb.jpg',
      odysseus:
        'https://is1-ssl.mzstatic.com/image/thumb/Music211/v4/85/28/de/8528de5e-6fbb-012a-0c8b-b75562b426e0/961.jpg/100x100bb.jpg',
    };
    const SHAZAM_TRACK = 'https://www.shazam.com/track/519160166/midnight-city';
    const nowMs = Date.now();
    const atToday = nowMs - 9 * 60 * 1000;
    const dYesterday = new Date(nowMs);
    dYesterday.setDate(dYesterday.getDate() - 1);
    dYesterday.setHours(20, 14, 0, 0);
    const dOlder = new Date(nowMs);
    dOlder.setDate(dOlder.getDate() - 10);
    dOlder.setHours(19, 5, 0, 0);

    const midnightEntry = (extra = {}) => ({
      id: 'shot-midnight',
      title: 'Midnight City',
      artist: 'M83',
      album: "Hurry up, We're Dreaming",
      art: ART.midnight,
      links: { shazam: SHAZAM_TRACK },
      service: 'shazam',
      sourceUrl: 'https://www.youtube.com/watch?v=dX3k_QDnzHE',
      tabTitle: 'Midnight City — M83 (Official Video) - YouTube',
      positionSec: 42,
      at: atToday,
      note: 'Play this one again soon\nSecond line stays in the full note',
      ...extra,
    });
    const odysseusEntry = {
      id: 'shot-odysseus',
      title: 'Odysseus',
      artist: 'Ludwig Göransson',
      album: 'The Odyssey (Original Motion Picture Soundtrack)',
      art: ART.odysseus,
      links: {},
      service: 'shazam',
      sourceUrl: 'https://open.spotify.com/track/4cOdK2wGLETKBW3PvgPWqT',
      tabTitle: 'The Odyssey | Official Soundtrack',
      positionSec: 0,
      at: dYesterday.getTime(),
    };
    const bohemianEntry = {
      id: 'shot-bohemian',
      title: 'Bohemian Rhapsody',
      artist: 'Queen',
      album: 'A Night At The Opera (Deluxe Edition)',
      art: null,
      links: {},
      service: 'shazam',
      sourceUrl: 'https://www.youtube.com/watch?v=fJ9rUzIMcZQ',
      tabTitle: 'Queen – Bohemian Rhapsody (Official Video Remastered)',
      positionSec: 0,
      at: dOlder.getTime(),
    };
    const historyOne = [midnightEntry()];
    const historyThree = [midnightEntry(), odysseusEntry, bohemianEntry];
    const matchMidnight = {
      title: 'Midnight City',
      artist: 'M83',
      album: "Hurry up, We're Dreaming",
      art: ART.midnight,
      links: { shazam: SHAZAM_TRACK },
    };

    let reqSeq = 0;
    const setIdentify = (fixture) => {
      if (!fixture) return sessionSet({ identify: {} });
      reqSeq += 1;
      const entry = {
        reqId: reqSeq,
        state: fixture.state,
        capturedSec: fixture.capturedSec ?? 0,
        targetSec: fixture.targetSec ?? 12,
        service: fixture.service ?? 'shazam',
        tabTitle: 'Midnight City — sample audio',
        sourceUrl: idleTab.url,
        startedAt: nowMs,
        updatedAt: Date.now(),
      };
      if ('match' in fixture) entry.match = fixture.match;
      if ('error' in fixture) entry.error = fixture.error;
      if ('errorDetails' in fixture) entry.errorDetails = fixture.errorDetails;
      return sessionSet({ identify: { [idleTab.id]: entry } });
    };

    const seedLocal = async ({ history = [], audd = false, status = null } = {}) => {
      await localSet({ songHistory: history });
      if (status) await localSet({ identifyStatus: status });
      else await localRemove(['identifyStatus']);
      if (audd) await localSet({ auddKey: 'audd-key-placeholder' });
      else await localRemove(['auddKey']);
      await sleep(60);
    };
    const baseSettings = (theme, identifyService = 'shazam') => ({
      autoPauseOnOpen: false,
      badge: true,
      recentTabs: true,
      theme,
      identifyService,
    });

    const popupClick = (ps, selector) =>
      evalIn(
        cdp,
        ps,
        `(() => {
           const el = document.querySelector(${JSON.stringify(selector)});
           if (!el) return false;
           el.click();
           return true;
         })()`,
      );
    const popupClickText = (ps, selector, label) =>
      evalIn(
        cdp,
        ps,
        `(() => {
           const b = [...document.querySelectorAll(${JSON.stringify(selector)})].find(
             (x) => x.textContent.trim() === ${JSON.stringify(label)},
           );
           if (!b) return false;
           b.click();
           return true;
         })()`,
      );
    const waitPopup = (ps, expr, ms = 10000) => waitFor(() => evalIn(cdp, ps, expr), ms);

    const captureSongsTheme = async (theme) => {
      await sessionRemove(['identify', 'identifyShortcutAt']);
      await localRemove(['songHistory', 'auddKey', 'identifyStatus']);
      await localSet({ settings: baseSettings(theme) });
      const galleryPopup = await openActionPopup([], { waitRows: 0, settleMs: 1500 });
      const ps = galleryPopup.session;
      const stateShot = (name) => shot(ps, `${name}-${theme}.png`, SONGS_OUT);

      await popupClick(ps, '#identify-toggle');
      await waitPopup(
        ps,
        `!document.getElementById('songs-view').hidden && !!document.querySelector('#songs-status > *')`,
      );
      await sleep(200);
      const idleExpr = `(() => {
        const label = document.querySelector('#songs-status .identify-row-label');
        return label && label.textContent.trim() === 'Identify this tab';
      })()`;

      // empty history + idle status
      await seedLocal({ history: [] });
      await setIdentify(null);
      await waitPopup(ps, `${idleExpr} && !document.getElementById('history-empty').hidden`);
      await stateShot('empty');

      // listening / matching
      await setIdentify({ state: 'listening', capturedSec: 4, targetSec: 12 });
      await waitPopup(ps, `document.querySelector('#songs-status .listen-sub')?.textContent.includes('Listening… 4 of 12 s')`);
      await stateShot('listening');
      await setIdentify({ state: 'matching', capturedSec: 12, targetSec: 12 });
      await waitPopup(ps, `document.querySelector('#songs-status .listen-sub')?.textContent.trim() === 'Matching…'`);
      await stateShot('matching');

      // match with artwork + Shazam link, plus its history row
      await seedLocal({ history: historyOne });
      await setIdentify({ state: 'matched', capturedSec: 12, match: matchMidnight });
      await waitPopup(
        ps,
        `document.querySelector('#songs-status .match-title')?.textContent === 'Midnight City' && document.querySelectorAll('#history-list .song-row').length === 1`,
      );
      await stateShot('match-art');

      // match without artwork -> note-icon fallback
      await setIdentify({
        state: 'matched',
        capturedSec: 12,
        match: {
          title: 'Odysseus',
          artist: 'Ludwig Göransson',
          album: 'The Odyssey (Original Motion Picture Soundtrack)',
          art: null,
          links: {},
        },
      });
      await waitPopup(
        ps,
        `document.querySelector('#songs-status .match-title')?.textContent === 'Odysseus' && !!document.querySelector('#songs-status .match-art-fallback')`,
      );
      await stateShot('match-no-art');

      // broken artwork URL -> note-icon fallback after the image error
      await setIdentify({
        state: 'matched',
        capturedSec: 12,
        match: {
          title: 'Bohemian Rhapsody',
          artist: 'Queen',
          album: 'A Night At The Opera (Deluxe Edition)',
          art: 'https://127.0.0.1:8080/__missing-art__.png',
          links: {},
        },
      });
      await waitPopup(
        ps,
        `document.querySelector('#songs-status .match-title')?.textContent === 'Bohemian Rhapsody' && !!document.querySelector('#songs-status .match-art-fallback')`,
      );
      await stateShot('match-broken-art');

      // match with only the three search links (provider returned no Shazam link)
      await setIdentify({ state: 'matched', capturedSec: 12, match: { ...matchMidnight, links: {} } });
      await waitPopup(
        ps,
        `document.querySelector('#songs-status .match-title')?.textContent === 'Midnight City' && document.querySelectorAll('#songs-status .match-links .text-btn').length === 3`,
      );
      await stateShot('match-no-shazam');

      // no match / silent (saved AudD key shows Try with AudD)
      await seedLocal({ history: [], audd: true });
      await setIdentify({ state: 'none', capturedSec: 12 });
      await waitPopup(
        ps,
        `document.querySelector('#songs-status .result-title')?.textContent === 'No match' && [...document.querySelectorAll('#songs-status .error-actions .text-btn')].some((b) => b.textContent === 'Try with AudD')`,
      );
      await stateShot('no-match');
      await setIdentify({ state: 'silent', capturedSec: 12 });
      await waitPopup(ps, `document.querySelector('#songs-status .result-title')?.textContent === 'Nothing audible'`);
      await stateShot('silent');

      // provider timeout without a key
      await seedLocal({ history: [], audd: false });
      await setIdentify({
        state: 'service-error',
        capturedSec: 12,
        service: 'shazam',
        error: 'Service not responding',
        errorDetails: 'Shazam request timed out',
      });
      await waitPopup(
        ps,
        `document.querySelector('#songs-status .result-title')?.textContent === 'Request timed out' && ![...document.querySelectorAll('#songs-status .error-actions .text-btn')].some((b) => b.textContent === 'Try with AudD')`,
      );
      await stateShot('error-timeout');

      // timeout with Details expanded and Try with AudD (key saved)
      await seedLocal({ history: [], audd: true });
      await setIdentify({
        state: 'service-error',
        capturedSec: 12,
        service: 'shazam',
        error: 'Service not responding',
        errorDetails: 'Shazam request timed out',
      });
      await waitPopup(
        ps,
        `document.querySelector('#songs-status .result-title')?.textContent === 'Request timed out' && [...document.querySelectorAll('#songs-status .error-actions .text-btn')].some((b) => b.textContent === 'Try with AudD')`,
      );
      await popupClickText(ps, '#songs-status .error-actions .text-btn', 'Details');
      await waitPopup(
        ps,
        `(() => {
           const d = document.querySelector('#songs-status .result-detail');
           return d && !d.hidden && d.textContent === 'Shazam request timed out';
         })()`,
      );
      await stateShot('error-timeout-details');

      // network failure
      await seedLocal({ history: [], audd: false });
      await setIdentify({
        state: 'service-error',
        capturedSec: 12,
        service: 'shazam',
        error: 'Service not responding',
        errorDetails: 'Shazam network error: Failed to fetch',
      });
      await waitPopup(
        ps,
        `document.querySelector('#songs-status .result-title')?.textContent === 'Connection failed' && document.querySelector('#songs-status .result-sentence')?.textContent.includes('Shazam')`,
      );
      await stateShot('error-network');

      // HTTP 429
      await setIdentify({
        state: 'service-error',
        capturedSec: 12,
        service: 'shazam',
        error: 'Service not responding',
        errorDetails: 'Shazam 429: Too Many Requests',
      });
      await waitPopup(ps, `document.querySelector('#songs-status .result-title')?.textContent === 'Too many requests'`);
      await stateShot('error-429');

      // AudD rejected key / missing key
      await seedLocal({ history: [], audd: true });
      await setIdentify({
        state: 'service-error',
        capturedSec: 12,
        service: 'audd',
        error: 'Service not responding',
        errorDetails: 'AudD 401: Unauthorized',
      });
      await waitPopup(
        ps,
        `document.querySelector('#songs-status .result-sentence')?.textContent.includes('AudD rejected the API key')`,
      );
      await stateShot('error-audd-key');
      await seedLocal({ history: [], audd: false });
      await setIdentify({
        state: 'service-error',
        capturedSec: 12,
        service: 'audd',
        error: 'Service not responding',
        errorDetails: 'AudD needs an API key (add one in Settings)',
      });
      await waitPopup(ps, `document.querySelector('#songs-status .result-title')?.textContent === 'AudD key needed'`);
      await stateShot('error-audd-no-key');

      // capture timeout (a capture error, not a provider timeout)
      await setIdentify({ state: 'capture-error', capturedSec: 12, service: 'shazam', error: 'Capture timed out' });
      await waitPopup(ps, `document.querySelector('#songs-status .result-title')?.textContent === 'Listening timed out'`);
      await stateShot('error-capture-timeout');

      // active stream / not invoked / protected page
      await setIdentify({
        state: 'capture-error',
        capturedSec: 0,
        service: 'shazam',
        error: 'Cannot capture a tab with an active stream.',
      });
      await waitPopup(
        ps,
        `document.querySelector('#songs-status .result-sentence')?.textContent === 'Something else is capturing this tab.'`,
      );
      await stateShot('error-active-stream');
      await setIdentify({
        state: 'capture-error',
        capturedSec: 0,
        service: 'shazam',
        error: 'Extension has not been invoked for the current page (see activeTab permission).',
      });
      await waitPopup(
        ps,
        `document.querySelector('#songs-status .result-title')?.textContent === "Couldn't listen" && document.querySelector('#songs-status .result-sentence')?.textContent === 'Open Media Control while on this tab, then try again.'`,
      );
      await stateShot('error-not-invoked');
      await setIdentify({
        state: 'capture-error',
        capturedSec: 0,
        service: 'shazam',
        error: 'Cannot access a chrome:// URL',
      });
      await waitPopup(
        ps,
        `document.querySelector('#songs-status .result-title')?.textContent === "Can't listen to this page" && document.querySelector('#songs-status .result-sentence')?.textContent === "Chrome doesn't allow listening to this page."`,
      );
      await stateShot('error-protected-page');

      // interrupted
      await setIdentify({ state: 'interrupted', capturedSec: 4, service: 'shazam' });
      await waitPopup(ps, `document.querySelector('#songs-status .result-title')?.textContent === 'Identification was interrupted'`);
      await stateShot('interrupted');

      // idle + history list (today, yesterday, older; artwork + letter fallback)
      await seedLocal({ history: historyThree, audd: false });
      await setIdentify(null);
      await waitPopup(
        ps,
        `document.querySelectorAll('#history-list .song-row').length === 3 && !!document.querySelector('#songs-status .identify-row-label')`,
      );
      await stateShot('idle');

      // expanded row with Shazam + Source (six buttons in the 3-column grid)
      await popupClick(ps, '#history-list .song-row:nth-child(1) .song-main');
      await waitPopup(ps, `!!document.querySelector('#history-list .song-row:nth-child(1) .song-expanded')`);
      await stateShot('history-expanded');

      // expanded row without Shazam (five buttons -> 3 + 2), row 2 Yesterday
      await popupClick(ps, '#history-list .song-row:nth-child(2) .song-main');
      await waitPopup(ps, `!!document.querySelector('#history-list .song-row:nth-child(2) .song-expanded')`);
      await stateShot('history-expanded-plain');
      // collapse before the next history shape
      await popupClick(ps, '#history-list .song-row:nth-child(2) .song-main');
      await waitPopup(ps, `!document.querySelector('#history-list .song-expanded')`);

      // one-row history
      await seedLocal({ history: historyOne });
      await waitPopup(ps, `document.querySelectorAll('#history-list .song-row').length === 1`);
      await stateShot('history-single');

      // export menu open
      await seedLocal({ history: historyThree });
      await waitPopup(ps, `document.querySelectorAll('#history-list .song-row').length === 3`);
      await popupClick(ps, '#songs-export');
      await waitPopup(ps, `!document.getElementById('songs-export-menu').hidden`);
      await stateShot('history-export-menu');
      await popupClick(ps, '#songs-export');
      await waitPopup(ps, `document.getElementById('songs-export-menu').hidden`);

      // clear-all inline confirm
      await popupClick(ps, '#history-clear');
      await waitPopup(ps, `!document.getElementById('history-confirm').hidden`);
      await stateShot('history-clear-confirm');
      await popupClick(ps, '#history-clear-no');
      await waitPopup(ps, `document.getElementById('history-confirm').hidden`);

      // search with no matches (search/export stay because history exists)
      await evalIn(
        cdp,
        ps,
        `(() => {
           const input = document.getElementById('songs-search');
           input.value = 'zzz';
           input.dispatchEvent(new Event('input', { bubbles: true }));
         })()`,
      );
      await waitPopup(
        ps,
        `document.querySelectorAll('#history-list .song-row').length === 0 && document.getElementById('history-empty-title').textContent === 'No matching songs'`,
      );
      await stateShot('history-search-empty');

      // Settings states for this theme
      await popupClick(ps, '#settings-toggle');
      await waitPopup(ps, `!document.getElementById('settings').hidden`);
      await localRemove(['auddKey', 'identifyStatus']);
      await localSet({ settings: baseSettings(theme, 'shazam') });
      await waitPopup(
        ps,
        `document.getElementById('identify-status').textContent.trim() === 'No identification yet.' && document.querySelector('[data-service-value="shazam"]').getAttribute('aria-checked') === 'true' && document.getElementById('audd-remove').hidden`,
      );
      await sleep(250); // command bindings refresh
      await stateShot('settings-no-key');

      await localSet({ auddKey: 'audd-key-placeholder' });
      await localSet({ settings: baseSettings(theme, 'audd') });
      await localSet({
        identifyStatus: {
          ok: true,
          service: 'audd',
          kind: 'match',
          title: 'Midnight City',
          artist: 'M83',
          error: null,
          at: Date.now(),
        },
      });
      await waitPopup(
        ps,
        `document.querySelector('[data-service-value="audd"]').getAttribute('aria-checked') === 'true' && !document.getElementById('audd-remove').hidden && document.getElementById('identify-status').textContent.startsWith('Last match: Midnight City, ')`,
      );
      await sleep(250);
      await stateShot('settings-saved');
      await shot(
        ps,
        theme === 'light' ? 'popup-settings.png' : 'popup-settings-dark.png',
      );
      await evalIn(
        cdp,
        ps,
        `(() => {
           const sc = document.querySelector('.settings-scroll');
           sc.scrollTop = sc.scrollHeight;
         })()`,
      );
      await sleep(200);
      await stateShot('settings-saved-bottom');
      await evalIn(cdp, ps, `document.querySelector('.settings-scroll').scrollTop = 0`);
      await sleep(150);

      await localRemove(['auddKey']);
      await localSet({ settings: baseSettings(theme, 'shazam') });
      await localSet({
        identifyStatus: {
          ok: false,
          service: 'shazam',
          kind: 'error',
          error: 'Shazam request timed out',
          at: Date.now(),
        },
      });
      await waitPopup(
        ps,
        `document.querySelector('[data-service-value="shazam"]').getAttribute('aria-checked') === 'true' && document.getElementById('identify-status').textContent.trim() === 'Shazam took too long to respond. Try again in a moment.' && document.getElementById('identify-status').classList.contains('error')`,
      );
      await stateShot('settings-error');
      await evalIn(
        cdp,
        ps,
        `(() => {
           const sc = document.querySelector('.settings-scroll');
           sc.scrollTop = sc.scrollHeight;
         })()`,
      );
      await sleep(200);
      await stateShot('settings-error-bottom');

      await closeActionPopup(galleryPopup.target);
    };

    await captureSongsTheme('light');
    await captureSongsTheme('dark');

    console.log('screenshots written to docs/screenshots/ (real action popup)');
  } catch (err) {
    console.error('Screenshot failure:', err.message);
    process.exitCode = 1;
  } finally {
    const cleaned = await cleanupBrowserRig({ browserProcess, cdp, ws, serverProcess: server, profile });
    if (!cleaned) process.exitCode = 1;
  }
}

main();
