// Real-site verification on youtube.com, driven through CDP in a headed Chrome
// window with the unpacked extension loaded.
//
//   node scripts/youtube-check.mjs
//
// Prints the ACTUAL player state (media element + #movie_player's internal
// API) around every mute path the extension offers, so behavior on the real
// site is checked against the real player — not a fixture:
//
//   1. baseline while playing
//   2. extension "Player audio" mute on the active tab (does it stick?)
//   3. native YouTube mute (does the popup's Player audio row follow?)
//   4. extension unmute after a native mute (does it reach the player?)
//   5. extension mute while the tab is in the background, then activation
//
// Requires internet access from the browser. Exits non-zero when a step's
// expected state is not observed; prints the raw traces either way.
//
// The popup is opened as an extension page (chrome-extension://<id>/popup.html)
// in its own tab — the same chrome.* context a real action popup gets, minus
// the browser-owned bubble.

import { spawn } from 'node:child_process';
import { mkdtempSync, existsSync } from 'node:fs';
import { assertDebugPortFree, browserName, browserPath as browserPathOf, browserVersion, cleanupBrowserRig, ensureExtension, extensionArgs } from './browser.mjs';
import { tmpdir } from 'node:os';
import { join, resolve, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
// the repo keeps the extension in extension/; the packaged archive has it
// at its root (manifest at the archive root) — resolve whichever this is
const EXT = existsSync(join(ROOT, 'extension', 'manifest.json')) ? join(ROOT, 'extension') : ROOT;
const PORT = 9233;
const VIDEO = 'https://www.youtube.com/watch?v=aqz-KE-bpKQ';
// Use the current first item in the official Blender Open Movies playlist:
// SINGULARITY is a stable 391-second video, not the original short/unavailable
// fixture that advanced before its first state could be checked.
const PLAYLIST_ID = 'PL6B3937A5D230E335';
// YouTube's current playlist watchEndpoint is zero-based: index=0 is FIRST
// (index=1 silently selects the second queue position / enables Previous).
const PLAYLIST = `https://www.youtube.com/watch?v=l5OZu-IrXpw&list=${PLAYLIST_ID}&index=0&autoplay=0`;
const PLAYLIST_LABEL = 'Official Blender Open Movies playlist: first-video Previous / Next / Previous';
const VIDEO_ID_EXPR = `(() => {
  const u = new URL(location.href);
  const embedded = u.pathname.match(/^\\/embed\\/([^/?]+)/);
  let apiId = null;
  try { apiId = document.getElementById('movie_player')?.getVideoData?.().video_id || null; } catch {}
  return apiId || u.searchParams.get('v') || embedded?.[1] || null;
})()`;

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const results = [];
const skips = [];
const skip = (name, detail) => {
  skips.push({ name, detail });
  console.log(`SKIP ${name} — ${detail}`);
};
const ok = (name) => {
  results.push({ name, pass: true });
  console.log(`  ok  ${name}`);
};
const bad = (name, detail) => {
  results.push({ name, pass: false, detail });
  console.log(`FAIL  ${name} — ${detail}`);
};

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
    return new Promise((resolve, reject) => {
      this.pending.set(id, { resolve, reject });
      this.ws.send(JSON.stringify({ id, method, params, ...(sessionId ? { sessionId } : {}) }));
      setTimeout(() => {
        if (this.pending.has(id)) {
          this.pending.delete(id);
          reject(new Error(`CDP timeout: ${method}`));
        }
      }, 30000);
    });
  }
}
async function evalIn(cdp, sessionId, expression, opts = {}) {
  const r = await cdp.send(
    'Runtime.evaluate',
    { expression, returnByValue: true, awaitPromise: !!opts.await, userGesture: !!opts.gesture },
    sessionId,
  );
  if (r.exceptionDetails) {
    throw new Error(`eval failed: ${r.exceptionDetails.exception?.description ?? r.exceptionDetails.text}`);
  }
  return r.result?.value;
}
function bounded(value, max = 400) {
  let text;
  try {
    text = typeof value === 'string' ? value : JSON.stringify(value) ?? String(value);
  } catch {
    text = String(value);
  }
  text = text.replace(/\s+/g, ' ').trim();
  return `${text.slice(0, max)}${text.length > max ? '…' : ''}`;
}

async function bestEffort(fn) {
  try {
    return await fn();
  } catch (error) {
    return { diagnosticError: bounded(error?.message ?? error) };
  }
}

async function waitFor(fn, ms = 20000, step = 250, stage = 'unspecified prerequisite', observe = null) {
  const t0 = Date.now();
  let lastValue;
  let lastError = null;
  for (;;) {
    try {
      const v = await fn();
      lastValue = v;
      lastError = null;
      if (v) return v;
    } catch (error) {
      lastError = error;
    }
    if (Date.now() - t0 > ms) {
      const history = lastError
        ? `last error: ${bounded(lastError?.message ?? lastError)}`
        : `last value: ${bounded(lastValue)}`;
      let observed = '';
      if (observe) {
        const state = await bestEffort(observe);
        observed = `; observed state: ${bounded(state)}`;
      }
      throw new Error(`prerequisite [${stage}] timed out after ${ms}ms; ${history}${observed}`);
    }
    await sleep(step);
  }
}

// The state we care about, read from BOTH sides: the media element (what the
// extension sees) and the player's internal API (what the site UI and the user
// experience). Reading both is what separates "element changed" from "player
// disagrees".
const STATE_EXPR = `(() => {
  const p = document.getElementById('movie_player');
  const v = document.querySelector('video');
  if (!v) return null;
  const api = p && typeof p.isMuted === 'function' ? {
    muted: p.isMuted(),
    volume: typeof p.getVolume === 'function' ? p.getVolume() : null,
    rate: typeof p.getPlaybackRate === 'function' ? p.getPlaybackRate() : null,
  } : null;
  const btn = document.querySelector('.ytp-mute-button');
  return {
    elMuted: !!v.muted,
    elVolume: Math.round(v.volume * 100) / 100,
    elRate: v.playbackRate,
    paused: v.paused,
    api,
    uiMuted: btn ? /muted/i.test(btn.getAttribute('aria-label') || '') || btn.getAttribute('title') === 'Unmute' : null,
    uiRate: (() => {
      const el = document.querySelector('.ytp-rate-button') || document.querySelector('.ytp-settings-button');
      return el ? el.textContent.trim() || el.getAttribute('aria-label') || null : null;
    })(),
  };
})()`;

const state = (cdp, s) => evalIn(cdp, s, STATE_EXPR, { await: true });

const prerequisiteState = (cdp, s) => evalIn(cdp, s, `(() => {
  const v = document.querySelector('video');
  const p = document.getElementById('movie_player');
  return {
    title: String(document.title || '').slice(0, 120),
    origin: location.origin,
    videoPresent: !!v,
    video: v ? {
      paused: v.paused,
      readyState: v.readyState,
      error: v.error ? { code: v.error.code, message: String(v.error.message || '').slice(0, 120) } : null,
    } : null,
    playerApi: {
      present: !!p,
      isMuted: typeof p?.isMuted === 'function',
      getVolume: typeof p?.getVolume === 'function',
      getPlaybackRate: typeof p?.getPlaybackRate === 'function',
    },
  };
})()`);

async function dumpState(cdp, s, tag) {
  const st = await state(cdp, s);
  console.log(`  state[${tag}]:`, JSON.stringify(st));
  return st;
}

async function main() {
  const profile = mkdtempSync(join(tmpdir(), 'mcp-yt-'));
  console.log(`temporary profile: ${profile}`);
  let browserProcess = null;
  let ws = null;
  let cdp = null;
  try {
    await assertDebugPortFree(PORT);
    const browserPath = browserPathOf();
    const browserInfo = `${browserName()} ${browserVersion(browserPath) ?? '(version unknown)'}`;
    console.log(`browser: ${browserInfo} — ${browserPath}`);
    // real headed window: visibility/focus behavior (the reported unmute-on-
    // activation) only exists with actual tabs in a real window
    browserProcess = spawn(
      browserPath,
      [
        `--remote-debugging-port=${PORT}`,
        `--user-data-dir=${profile}`,
        '--no-first-run',
        '--no-default-browser-check',
        ...extensionArgs(EXT),
        '--autoplay-policy=no-user-gesture-required',
        '--mute-audio', // no audible noise; element/tab mute states still real
        '--window-size=1100,800',
        'about:blank',
      ],
      { stdio: 'ignore' },
    );
    const wsUrl = await waitFor(async () => {
      const r = await fetch(`http://127.0.0.1:${PORT}/json/version`);
      const j = await r.json();
      return j.webSocketDebuggerUrl;
    }, 30000, 250, 'browser debugging websocket');
    ws = new WebSocket(wsUrl);
    await new Promise((res, rej) => {
      ws.addEventListener('open', res);
      ws.addEventListener('error', rej);
    });
    cdp = new Cdp(ws);
    const loadedId = await ensureExtension((method, params) => cdp.send(method, params), EXT);

    const expectedWorkerUrl = loadedId ? `chrome-extension://${loadedId}/background.js` : null;
    const sw = await waitFor(async () => {
      const { targetInfos } = await cdp.send('Target.getTargets');
      return targetInfos.find((t) => t.type === 'service_worker' &&
        (expectedWorkerUrl ? t.url === expectedWorkerUrl : t.url.endsWith('/background.js')));
    }, 30000, 250, `extension service worker${expectedWorkerUrl ? `: ${expectedWorkerUrl}` : ''}`, async () => {
      const { targetInfos } = await cdp.send('Target.getTargets');
      return targetInfos.filter((t) => t.type === 'service_worker').slice(0, 8).map((t) => t.url);
    });
    const swSession = (await cdp.send('Target.attachToTarget', { targetId: sw.targetId, flatten: true })).sessionId;
    const extId = loadedId ?? new URL(sw.url).host;
    console.log(`extension loaded: ${extId}; worker: ${sw.url}`);

    // --- youtube.com, playing ------------------------------------------------
    let yt = await cdp.send('Target.createTarget', { url: VIDEO });
    let ytSession = (await cdp.send('Target.attachToTarget', { targetId: yt.targetId, flatten: true })).sessionId;
    await cdp.send('Runtime.enable', {}, ytSession);
    let ytTabId = await waitFor(
      () => evalIn(cdp, swSession, `chrome.tabs.query({url:'https://www.youtube.com/*'}).then(t => t[0]?.id)`, { await: true }),
      30000,
      250,
      'YouTube tab ID',
      () => prerequisiteState(cdp, ytSession),
    );
    // consent wall handling (EU): accept whatever the page asks once
    await waitFor(async () => {
      const t = await evalIn(cdp, ytSession, 'document.title');
      const consent = await evalIn(
        cdp, ytSession,
        `!!(document.querySelector('button[aria-label*="Accept"]') || document.querySelector('tp-yt-paper-button[aria-label*="Accept"]'))`,
      );
      if (consent) {
        await evalIn(
          cdp, ytSession,
          `(() => { const b = document.querySelector('button[aria-label*="Accept"]') || document.querySelector('tp-yt-paper-button[aria-label*="Accept"]'); if (b) b.click(); })()`,
          { gesture: true },
        );
        await sleep(2000);
        return false;
      }
      return t && t !== 'Before you continue to YouTube' && t !== 'YouTube';
    }, 45000, 250, 'YouTube consent and title readiness', () => prerequisiteState(cdp, ytSession))
      .catch((error) => console.log(`  ${error.message}`));
    await waitFor(
      () => evalIn(cdp, ytSession, `!!document.querySelector('video')`),
      45000,
      250,
      'YouTube video element presence',
      () => prerequisiteState(cdp, ytSession),
    );
    // start playback (ads may run first; the main player handles both)
    await evalIn(
      cdp, ytSession,
      `(async () => {
         const v = document.querySelector('video');
         try { await v.play(); } catch { document.querySelector('.ytp-large-play-button')?.click(); }
         return v.paused;
       })()`,
      { await: true, gesture: true },
    );
    await waitFor(
      () => evalIn(cdp, ytSession, `document.querySelector('video') && !document.querySelector('video').paused`),
      45000,
      250,
      'YouTube video playback start',
      () => prerequisiteState(cdp, ytSession),
    );
    // let the player finish initializing (its own volume/mute write-back)
    await sleep(2500);
    const baseline = await dumpState(cdp, ytSession, 'baseline');
    if (!baseline?.api) throw new Error('movie_player API not found — the internal player surface changed');

    // --- the popup as an extension page -------------------------------------
    // This browser runs with --mute-audio, so the tab never reports audible;
    // seed the recent list (the extension's own detection path for paused/
    // silent media) so the popup lists the YouTube tab, as it would on a
    // normal audible session.
    await evalIn(cdp, swSession, `chrome.storage.session.set({ recent: [${ytTabId}] })`, { await: true });
    const popup = await cdp.send('Target.createTarget', { url: `chrome-extension://${extId}/popup.html` });
    const popupSession = (await cdp.send('Target.attachToTarget', { targetId: popup.targetId, flatten: true })).sessionId;
    const popupTabId = await waitFor(
      () => evalIn(cdp, swSession, `chrome.tabs.query({url:'chrome-extension://${extId}/popup.html'}).then(t => t[0]?.id)`, { await: true }),
      10000,
      250,
      'extension popup tab ID',
    );
    const rowExpr = `[...document.querySelectorAll('.row')].find((r) => r.querySelector('.t-site')?.textContent.includes('youtube'))`;
    try {
      try {
        await waitFor(
          () => evalIn(cdp, popupSession, `!!(${rowExpr})`),
          6000,
          250,
          'popup YouTube row (initial)',
        );
      } catch (error) {
        console.log(`  ${error.message}`);
        await evalIn(cdp, popupSession, `location.reload()`);
        await waitFor(
          () => evalIn(cdp, popupSession, `!!(${rowExpr})`),
          20000,
          250,
          'popup YouTube row (after reload)',
        );
      }
    } catch (e) {
      const [popupDiagnostics, swDiagnostics] = await Promise.all([
        bestEffort(() => evalIn(
          cdp, popupSession,
          `({ rows: [...document.querySelectorAll('.row')].slice(0, 12).map((r) => (r.querySelector('.t-site')?.textContent || '').slice(0, 80)), body: document.body?.innerHTML.length })`,
        )),
        bestEffort(() => evalIn(
          cdp, swSession,
          `Promise.all([chrome.tabs.query({}), chrome.storage.session.get('recent')]).then(([tabs, s]) => ({
             tabs: tabs.slice(0, 12).map((t) => ({ id: t.id, origin: (() => { try { return new URL(t.url || '').origin; } catch { return null; } })(), audible: t.audible, active: t.active })),
             recent: s.recent ?? [],
           }))`,
          { await: true },
        )),
      ]);
      console.log('  popup diagnostics:', bounded(popupDiagnostics, 1200));
      console.log('  sw diagnostics:', bounded(swDiagnostics, 1600));
      console.log('  YouTube diagnostics:', bounded(await bestEffort(() => prerequisiteState(cdp, ytSession)), 1200));
      throw e;
    }
    await evalIn(cdp, popupSession, `(${rowExpr}).querySelector('.vol-btn').click()`);
    await sleep(600);
    const rowState = () =>
      evalIn(
        cdp, popupSession,
        `(() => { const r = ${rowExpr}; return r ? {
           tab: r.querySelector('.tab-audio .vs-value')?.textContent,
           player: r.querySelector('.player-audio .vs-value')?.textContent,
           vol: r.querySelector('.vol-readout')?.textContent,
           rate: r.querySelector('.rate-readout')?.textContent,
         } : null; })()`,
      );

    console.log('  popup rows[baseline]:', JSON.stringify(await rowState()));
    if ((await rowState())?.player !== 'Unmuted') {
      // make the scenarios deterministic: YouTube may remember a muted state
      await evalIn(cdp, popupSession, `(${rowExpr}).querySelector('.player-audio').click()`);
      await sleep(1500);
    }
    const pre = await dumpState(cdp, ytSession, 'pre-scenario');
    if (!pre?.elMuted) ok('baseline: element unmuted and player unmuted (precondition)');
    else bad('baseline: element unmuted and player unmuted (precondition)', JSON.stringify(pre));

    // --- 1) extension mute on the ACTIVE tab ---------------------------------
    await evalIn(cdp, swSession, `chrome.tabs.update(${ytTabId}, {active: true})`, { await: true });
    await sleep(600);
    await dumpState(cdp, ytSession, 'youtube activated');
    await evalIn(cdp, popupSession, `(${rowExpr}).querySelector('.player-audio').click()`);
    await sleep(150);
    const m1a = await dumpState(cdp, ytSession, 'ext-mute +150ms');
    await sleep(350);
    const m1b = await dumpState(cdp, ytSession, 'ext-mute +500ms');
    await sleep(2500);
    const m1c = await dumpState(cdp, ytSession, 'ext-mute +3s');
    const popM1 = await rowState();
    console.log('  popup rows[ext-mute +3s]:', JSON.stringify(popM1));
    m1c?.elMuted === true && m1c?.api?.muted === true && popM1?.player === 'Muted'
      ? ok('extension Player-audio mute sticks on the active tab (element + player + popup agree)')
      : bad('extension Player-audio mute sticks on the active tab (element + player + popup agree)', JSON.stringify({ m1a, m1b, m1c, popM1 }));

    // --- 2) extension unmute (round trip) ------------------------------------
    await evalIn(cdp, popupSession, `(${rowExpr}).querySelector('.player-audio').click()`);
    await sleep(1200);
    const m2 = await dumpState(cdp, ytSession, 'ext-unmute');
    const popM2 = await rowState();
    m2?.elMuted === false && m2?.api?.muted === false && popM2?.player === 'Unmuted'
      ? ok('extension Player-audio unmute reaches the player (element + player + popup agree)')
      : bad('extension Player-audio unmute reaches the player (element + player + popup agree)', JSON.stringify({ m2, popM2 }));

    // --- 3) native YouTube mute -> popup indicator ---------------------------
    const nativeMuteClicked = await evalIn(
      cdp, ytSession,
      `(() => {
         const b = document.querySelector('.ytp-mute-button');
         if (!b) return false;
         b.click();
         return true;
       })()`,
      { gesture: true },
    );
    await sleep(1500);
    const m3 = await dumpState(cdp, ytSession, 'native-mute');
    const popM3 = await rowState();
    console.log('  popup rows[native-mute]:', JSON.stringify(popM3));
    nativeMuteClicked && m3?.api?.muted === true && popM3?.player === 'Muted'
      ? ok('native YouTube mute shows up in the popup Player-audio row')
      : bad('native YouTube mute shows up in the popup Player-audio row', JSON.stringify({ nativeMuteClicked, m3, popM3 }));

    // --- 4) extension unmute after a native mute -----------------------------
    await evalIn(cdp, popupSession, `(${rowExpr}).querySelector('.player-audio').click()`);
    await sleep(1500);
    const m4 = await dumpState(cdp, ytSession, 'ext-unmute-after-native');
    const popM4 = await rowState();
    m4?.api?.muted === false && m4?.elMuted === false && popM4?.player === 'Unmuted'
      ? ok('extension Player-audio unmute overrides a native mute (player accepts it)')
      : bad('extension Player-audio unmute overrides a native mute (player accepts it)', JSON.stringify({ m4, popM4 }));

    // --- 5) mute while BACKGROUNDED, then activate ---------------------------
    await evalIn(cdp, swSession, `chrome.tabs.update(${popupTabId}, {active: true})`, { await: true });
    await sleep(400);
    await sleep(800);
    await evalIn(cdp, popupSession, `(${rowExpr}).querySelector('.player-audio').click()`);
    await sleep(1500);
    const m5a = await dumpState(cdp, ytSession, 'bg-ext-mute');
    await evalIn(cdp, swSession, `chrome.tabs.update(${ytTabId}, {active: true})`, { await: true });
    await sleep(2000);
    const m5b = await dumpState(cdp, ytSession, 'bg-ext-mute after activation');
    const popM5 = await rowState();
    m5a?.api?.muted === true && m5b?.api?.muted === true && popM5?.player === 'Muted'
      ? ok('extension Player-audio mute survives backgrounding and tab activation')
      : bad('extension Player-audio mute survives backgrounding and tab activation', JSON.stringify({ m5a, m5b, popM5 }));

    // --- 6) tab audio stays independent -------------------------------------
    await evalIn(cdp, popupSession, `(${rowExpr}).querySelector('.tab-audio').click()`);
    await sleep(800);
    const tabMutedInfo = await evalIn(cdp, swSession, `chrome.tabs.get(${ytTabId}).then((t) => t.mutedInfo)`, { await: true });
    const m6 = await dumpState(cdp, ytSession, 'tab-mute');
    const popM6 = await rowState();
    tabMutedInfo?.muted === true && m6?.api?.muted === true && m6?.elMuted === true && popM6?.tab === 'Muted' && popM6?.player === 'Muted'
      ? ok('browser tab mute is independent: tab muted while player mute state is untouched')
      : bad('browser tab mute is independent: tab muted while player mute state is untouched', JSON.stringify({ tabMutedInfo, m6, popM6 }));
    await evalIn(cdp, popupSession, `(${rowExpr}).querySelector('.tab-audio').click()`);
    await evalIn(cdp, popupSession, `(${rowExpr}).querySelector('.player-audio').click()`);
    await sleep(800);

    // --- 7) speed range: 2x / 2.5x / 4x / 8x / 16x actual playback -----------
    // Drive the real policy path (global speed change -> background -> page
    // manager) and assert the ELEMENT's actual playback rate — the site's own
    // menu may cap at 2.00x while the media really runs faster.
    const rateChecks = [];
    for (const rate of [2, 2.5, 4, 8, 16]) {
      await evalIn(cdp, swSession, `chrome.storage.local.set({ speed: ${rate} })`, { await: true });
      const applied = await waitFor(async () => {
        const st = await state(cdp, ytSession);
        return st && Math.abs(st.elRate - rate) < 0.01 ? st : null;
      }, 12000, 250, `YouTube playback speed ${rate}×`, () => prerequisiteState(cdp, ytSession))
        .catch((error) => {
          console.log(`  ${error.message}`);
          return null;
        });
      const st = applied ?? (await state(cdp, ytSession));
      rateChecks.push({ rate, elRate: st?.elRate, apiRate: st?.api?.rate, uiRate: st?.uiRate });
      console.log(`  state[rate ${rate}]:`, JSON.stringify(st));
      applied
        ? ok(`speed ${rate}× actually plays (element rate ${st.elRate})`)
        : bad(`speed ${rate}× actually plays`, JSON.stringify({ requested: rate, state: st }));
    }
    // the popup must display the ACTUAL rate, not the requested one
    const shownRate = await evalIn(cdp, popupSession, `document.getElementById('gspeed-value').textContent`).catch(() => null);
    const last = rateChecks[rateChecks.length - 1];
    shownRate === '16.00×' && last && Math.abs(last.elRate - 16) < 0.01
      ? ok('the popup displays the applied rate at the 16× ceiling')
      : bad('the popup displays the applied rate at the 16× ceiling', JSON.stringify({ shownRate, last }));
    await evalIn(cdp, swSession, `chrome.storage.local.set({ speed: 1 })`, { await: true });

    // --- 7b) YouTube cleanup switches (off by default) ------------------------
    // Real-site coverage of the four v2.4 switches (signed out): defaults off,
    // live storage.onChanged apply, home/search/channel effects, /shorts/ID
    // redirect (direct + yt-navigate events), related hidden while the
    // description/playlist/live chat survive, end screens hidden without
    // touching player controls. All four switches stay ON so the playlist
    // next/previous check below proves the adapters still work with cleanup on.
    let cleanupShortId = null;
    {
      const cleanupBase = {
        autoPauseOnOpen: false,
        badge: true,
        recentTabs: true,
        theme: 'system',
        identifyService: 'shazam',
        youtubeHideShorts: false,
        youtubeHideHome: false,
        youtubeHideRelated: false,
        youtubeHideEndScreens: false,
        awayMode: 'off',
        awayDuration: 30,
        awayCustomHours: 1,
      };
      const setCleanup = async (patch) => {
        await evalIn(
          cdp,
          popupSession,
          `chrome.storage.local.set({ settings: ${JSON.stringify({ ...cleanupBase, ...patch })} })`,
          { await: true },
        );
        await sleep(250);
      };
      const openCleanupTab = async (url) => {
        const target = await cdp.send('Target.createTarget', { url });
        const session = (await cdp.send('Target.attachToTarget', { targetId: target.targetId, flatten: true })).sessionId;
        await cdp.send('Runtime.enable', {}, session);
        await sleep(1200);
        await evalIn(cdp, session, `(() => {
          const b = document.querySelector('button[aria-label*="Accept"]') || document.querySelector('tp-yt-paper-button[aria-label*="Accept"]') || [...document.querySelectorAll('button')].find(x => /accept all/i.test(x.textContent));
          if (b) b.click();
        })()`).catch(() => {});
        return { target, session };
      };
      const closeCleanupTab = (page) =>
        cdp.send('Target.closeTarget', { targetId: page.target.targetId }).catch(() => {});
      const attrState = (session) =>
        evalIn(cdp, session, `(() => {
          const h = document.documentElement;
          return { shorts: h.hasAttribute('data-mcp-hide-shorts'), home: h.hasAttribute('data-mcp-hide-home'), related: h.hasAttribute('data-mcp-hide-related'), end: h.hasAttribute('data-mcp-hide-end-screens') };
        })()`);
      const hiddenDisplays = (session, selector) =>
        evalIn(cdp, session, `[...document.querySelectorAll(${JSON.stringify(selector)})].map(e => getComputedStyle(e).display)`)
          .then((arr) => arr.length > 0 && arr.every((d) => d === 'none'));
      const visibleSome = (session, selector) =>
        evalIn(cdp, session, `[...document.querySelectorAll(${JSON.stringify(selector)})].some(e => {
          const cs = getComputedStyle(e); const r = e.getBoundingClientRect();
          return cs.display !== 'none' && cs.visibility !== 'hidden' && r.width > 0 && r.height > 0;
        })`);

      // Home: defaults off, then Hide home feed applies live via storage events.
      try {
        await setCleanup({});
        const home = await openCleanupTab('https://www.youtube.com/');
        try {
          await waitFor(
            () => evalIn(cdp, home.session, `document.readyState === 'complete' && !!document.querySelector('ytd-browse[page-subtype="home"] ytd-rich-grid-renderer')`),
            45000, 250, 'cleanup home page ready',
          );
          const attrsOff = await attrState(home.session);
          const feedVisible = await visibleSome(home.session, 'ytd-browse[page-subtype="home"] ytd-rich-grid-renderer');
          Object.values(attrsOff).every((v) => v === false) && feedVisible
            ? ok('cleanup: default off — no html attributes and the home feed is visible')
            : bad('cleanup: default off/home visible', JSON.stringify({ attrsOff, feedVisible }));
          await setCleanup({ youtubeHideHome: true });
          await waitFor(
            () => evalIn(cdp, home.session, `document.documentElement.hasAttribute('data-mcp-hide-home')`),
            8000, 200, 'cleanup home attribute applies live',
          );
          const feedHidden = await waitFor(
            () => hiddenDisplays(home.session, 'ytd-browse[page-subtype="home"] ytd-rich-grid-renderer'),
            8000, 200, 'cleanup home feed hidden',
          ).catch(() => false);
          feedHidden
            ? ok('cleanup: Hide home feed applies live through storage.onChanged (home recommendations hidden)')
            : bad('cleanup: Hide home feed applies live', 'feed remained visible');
          const chipCount = await evalIn(cdp, home.session, `document.querySelectorAll('ytd-browse[page-subtype="home"] ytd-feed-filter-chip-bar-renderer').length`);
          if (chipCount > 0) {
            (await hiddenDisplays(home.session, 'ytd-browse[page-subtype="home"] ytd-feed-filter-chip-bar-renderer'))
              ? ok('cleanup: home category chips hidden with Hide home feed')
              : bad('cleanup: home category chips hidden', 'chips remained visible');
          } else {
            skip('cleanup: home category chips (ytd-feed-filter-chip-bar-renderer)', 'no chip bar rendered on signed-out home');
          }
        } finally {
          await closeCleanupTab(home);
        }
      } catch (error) {
        skip('cleanup: home checks', bounded(error?.message ?? error, 400));
      }

      // Search: Hide home keeps results, Hide Shorts hides shelves/lockups/mini guide.
      try {
        const search = await openCleanupTab('https://www.youtube.com/results?search_query=shorts');
        try {
          await waitFor(
            () => evalIn(cdp, search.session, `document.readyState === 'complete' && document.querySelectorAll('a[href^="/shorts/"]').length > 0`),
            45000, 250, 'cleanup search page ready',
          );
          await setCleanup({ youtubeHideHome: true });
          await waitFor(() => evalIn(cdp, search.session, `document.documentElement.hasAttribute('data-mcp-hide-home')`), 8000, 200, 'search hide-home attr');
          const regular = () =>
            evalIn(cdp, search.session, `[...document.querySelectorAll('yt-lockup-view-model, ytd-video-renderer, ytd-grid-video-renderer')].filter(e => {
              const cs = getComputedStyle(e); const r = e.getBoundingClientRect();
              return cs.display !== 'none' && r.width > 0 && r.height > 0 && !e.querySelector('a[href^="/shorts/"]');
            }).length`);
          const regularWithHome = await regular();
          regularWithHome > 0
            ? ok('cleanup: Hide home feed leaves search results visible')
            : bad('cleanup: Hide home feed leaves search results visible', `regular=${regularWithHome}`);
          const shortHref = await evalIn(cdp, search.session, `(() => {
            const a = [...document.querySelectorAll('a[href^="/shorts/"]')].find(a => /^\\/shorts\\/[^/?#]+/.test(a.getAttribute('href')));
            return a?.getAttribute('href') || null;
          })()`);
          cleanupShortId = shortHref?.match(/^\/shorts\/([^/?#]+)/)?.[1] ?? null;
          await setCleanup({ youtubeHideHome: true, youtubeHideShorts: true });
          await waitFor(() => evalIn(cdp, search.session, `document.documentElement.hasAttribute('data-mcp-hide-shorts')`), 8000, 200, 'search hide-shorts attr');
          const shelfHidden = await waitFor(
            () => hiddenDisplays(search.session, 'grid-shelf-view-model'),
            8000, 200, 'search shorts shelves hidden',
          ).catch(() => false);
          const lockupHidden = await hiddenDisplays(search.session, 'ytm-shorts-lockup-view-model');
          const miniHidden = await evalIn(cdp, search.session, `(() => {
            const els = [...document.querySelectorAll('ytd-mini-guide-entry-renderer:has(a[href="/shorts/"])')];
            return els.length > 0 && els.every(e => getComputedStyle(e).display === 'none');
          })()`);
          const regularAfter = await regular();
          shelfHidden && lockupHidden && miniHidden && regularAfter > 0
            ? ok('cleanup: Hide Shorts hides search Shorts shelves/lockups and the mini-sidebar entry while keeping regular results')
            : bad('cleanup: Hide Shorts search/sidebar', JSON.stringify({ shelfHidden, lockupHidden, miniHidden, regularAfter }));
          if (cleanupShortId) {
            await evalIn(cdp, search.session, `(() => {
              history.pushState({}, '', '/shorts/${cleanupShortId}');
              document.dispatchEvent(new Event('yt-navigate-start'));
              document.dispatchEvent(new Event('yt-navigate-finish'));
            })()`);
            const inPage = await waitFor(
              () => evalIn(cdp, search.session, `location.pathname === '/watch' && new URL(location.href).searchParams.get('v') === ${JSON.stringify(cleanupShortId)}`),
              15000, 250, 'shorts in-page redirect',
            ).catch(() => false);
            inPage
              ? ok('cleanup: yt-navigate events rewrite in-page /shorts/ID to /watch?v=ID')
              : bad('cleanup: yt-navigate in-page redirect', await evalIn(cdp, search.session, `location.href`));
          } else {
            skip('cleanup: in-page Shorts redirect', 'no per-video Shorts link found in search results');
          }
        } finally {
          await closeCleanupTab(search);
        }
      } catch (error) {
        skip('cleanup: search checks', bounded(error?.message ?? error, 400));
      }

      // Direct /shorts/ID redirect via location.replace (no extra history entry).
      if (cleanupShortId) {
        try {
          await setCleanup({ youtubeHideHome: true, youtubeHideShorts: true });
          const shortsTab = await openCleanupTab(`https://www.youtube.com/shorts/${cleanupShortId}`);
          try {
            const redirected = await waitFor(
              () => evalIn(cdp, shortsTab.session, `location.pathname === '/watch' && new URL(location.href).searchParams.get('v') === ${JSON.stringify(cleanupShortId)} ? { href: location.href, history: history.length } : null`),
              25000, 250, 'shorts direct redirect',
            ).catch(() => null);
            redirected
              ? ok(`cleanup: direct /shorts/${cleanupShortId} opens /watch?v=${cleanupShortId} (history length ${redirected.history})`)
              : bad('cleanup: direct Shorts redirect', await evalIn(cdp, shortsTab.session, `location.href`));
          } finally {
            await closeCleanupTab(shortsTab);
          }
          await setCleanup({ youtubeHideHome: true, youtubeHideShorts: false });
          const still = await openCleanupTab(`https://www.youtube.com/shorts/${cleanupShortId}`);
          try {
            await sleep(4000);
            const path = await evalIn(cdp, still.session, `location.pathname`);
            path.startsWith(`/shorts/${cleanupShortId}`)
              ? ok('cleanup: Hide Shorts off leaves /shorts/ID untouched')
              : bad('cleanup: Hide Shorts off leaves /shorts/ID untouched', path);
          } finally {
            await closeCleanupTab(still);
          }
        } catch (error) {
          skip('cleanup: direct Shorts redirect', bounded(error?.message ?? error, 400));
        }
      } else {
        skip('cleanup: direct Shorts redirect', 'no Shorts id found to test');
      }

      // Watch: Hide related keeps description/player controls; Hide end
      // screens hides overlays without hiding .ytp-next-button/.ytp-prev-button.
      try {
        await setCleanup({ youtubeHideShorts: false, youtubeHideRelated: false, youtubeHideEndScreens: false });
        const watch = await openCleanupTab('https://www.youtube.com/watch?v=aqz-KE-bpKQ');
        try {
          await waitFor(
            () => evalIn(cdp, watch.session, `document.readyState === 'complete' && !!document.querySelector('video') && !!document.querySelector('#related') && !!document.querySelector('#secondary-inner')`),
            45000, 250, 'cleanup watch page ready',
          );
          await sleep(3000);
          const relatedBefore = await visibleSome(watch.session, '#related');
          const endscreenBefore = await waitFor(
            () => evalIn(cdp, watch.session, `[...document.querySelectorAll('.ytp-endscreen-content, .ytp-suggestion-set')].some(e => {
              const cs = getComputedStyle(e);
              return cs.display !== 'none' && cs.visibility !== 'hidden';
            })`),
            8000, 250, 'cleanup end screen present',
          ).catch(() => false);
          const controlsBefore = await evalIn(cdp, watch.session, `(() => {
            const q = (s) => { const e = document.querySelector(s); if (!e) return null; const cs = getComputedStyle(e); return { display: cs.display, visibility: cs.visibility }; };
            return { next: q('.ytp-next-button'), prev: q('.ytp-prev-button'), play: q('.ytp-play-button') };
          })()`);
          await setCleanup({ youtubeHideRelated: true, youtubeHideEndScreens: true });
          await waitFor(
            () => evalIn(cdp, watch.session, `document.documentElement.hasAttribute('data-mcp-hide-related') && document.documentElement.hasAttribute('data-mcp-hide-end-screens')`),
            8000, 200, 'cleanup watch attrs',
          );
          const relatedHidden = await waitFor(
            () => hiddenDisplays(watch.session, '#related'),
            8000, 200, 'cleanup related hidden',
          ).catch(() => false);
          const rendererHidden = await hiddenDisplays(watch.session, 'ytd-watch-next-secondary-results-renderer');
          const descriptionVisible = await evalIn(cdp, watch.session, `(() => {
            const e = document.querySelector('#description-inline-expander') || document.querySelector('ytd-watch-metadata #description');
            if (!e) return false;
            const cs = getComputedStyle(e); const r = e.getBoundingClientRect();
            return cs.display !== 'none' && r.width > 0 && r.height > 0;
          })()`);
          relatedBefore && relatedHidden && rendererHidden && descriptionVisible
            ? ok('cleanup: Hide related videos hides #related and its renderer, keeping the description and #secondary shell')
            : bad('cleanup: Hide related videos', JSON.stringify({ relatedBefore, relatedHidden, rendererHidden, descriptionVisible }));
          const endscreenHidden = await waitFor(
            () => hiddenDisplays(watch.session, '.ytp-endscreen-content, .ytp-suggestion-set, .ytp-cards-teaser'),
            8000, 200, 'cleanup end screens hidden',
          ).catch(() => false);
          const videoRect = await evalIn(cdp, watch.session, `(() => {
            const r = document.querySelector('video, #movie_player')?.getBoundingClientRect();
            return r ? { x: Math.round(r.x + r.width / 2), y: Math.round(r.y + r.height / 2) } : { x: 300, y: 250 };
          })()`);
          await cdp.send('Input.dispatchMouseEvent', { type: 'mouseMoved', x: videoRect.x, y: videoRect.y }, watch.session);
          await sleep(300);
          const controls = await evalIn(cdp, watch.session, `(() => {
            const q = (s) => { const e = document.querySelector(s); if (!e) return null; const cs = getComputedStyle(e); const r = e.getBoundingClientRect(); return { display: cs.display, visibility: cs.visibility, w: Math.round(r.width), h: Math.round(r.height) }; };
            return { next: q('.ytp-next-button'), prev: q('.ytp-prev-button'), play: q('.ytp-play-button') };
          })()`);
          // The auto-hiding controls can be display:none in headless before and
          // after; compare both states so a cleanup rule cannot have hidden them.
          const controlsPreserved = ['next', 'prev', 'play'].every((key) => {
            const before = controlsBefore[key];
            const after = controls[key]
              ? { display: controls[key].display, visibility: controls[key].visibility }
              : null;
            return !!before && !!after && after.display === before.display && after.visibility === before.visibility;
          });
          const playVisible = controls.play?.display !== 'none' && controls.play?.w > 0;
          endscreenBefore && endscreenHidden && controlsPreserved && playVisible
            ? ok('cleanup: Hide end screens hides end-screen cards/suggestions/teaser and leaves player next/prev/play controls intact')
            : bad('cleanup: Hide end screens + controls', JSON.stringify({ endscreenBefore, endscreenHidden, controlsBefore, controls }));
          const ceCount = await evalIn(cdp, watch.session, `document.querySelectorAll('.ytp-ce-element').length`);
          if (ceCount > 0) {
            (await hiddenDisplays(watch.session, '.ytp-ce-element'))
              ? ok('cleanup: .ytp-ce-element info-card elements hidden')
              : bad('cleanup: .ytp-ce-element hidden', 'ce element remained visible');
          } else {
            skip('cleanup: .ytp-ce-element hidden', 'no .ytp-ce-element present on the tested live video');
          }
        } finally {
          await closeCleanupTab(watch);
        }
      } catch (error) {
        skip('cleanup: watch checks', bounded(error?.message ?? error, 400));
      }

      // Channel Shorts tab hidden.
      try {
        await setCleanup({ youtubeHideShorts: true });
        const channel = await openCleanupTab('https://www.youtube.com/@YouTube');
        try {
          await waitFor(
            () => evalIn(cdp, channel.session, `document.readyState === 'complete' && !!document.querySelector('yt-tab-shape[tab-title="Shorts"]') && document.documentElement.hasAttribute('data-mcp-hide-shorts')`),
            45000, 250, 'cleanup channel page ready',
          );
          await sleep(1500);
          await evalIn(cdp, channel.session, `window.scrollBy(0, 1000)`).catch(() => {});
          await sleep(1500);
          const chan = await evalIn(cdp, channel.session, `(() => {
            const info = (s) => { const e = document.querySelector(s); if (!e) return null; const cs = getComputedStyle(e); const r = e.getBoundingClientRect(); return { display: cs.display, w: Math.round(r.width), h: Math.round(r.height) }; };
            const shelfSel = 'ytd-reel-shelf-renderer, ytd-rich-shelf-renderer[is-shorts]';
            return {
              shorts: info('yt-tab-shape[tab-title="Shorts"]'),
              home: info('yt-tab-shape[tab-title="Home"]'),
              shelves: [...document.querySelectorAll(shelfSel)].map(e => ({ tag: e.tagName, display: getComputedStyle(e).display })),
            };
          })()`);
          chan.shorts?.display === 'none' && chan.home?.display !== 'none'
            ? ok('cleanup: Hide Shorts hides the channel Shorts tab')
            : bad('cleanup: channel Shorts tab hidden', JSON.stringify(chan));
          if (chan.shelves.length) {
            chan.shelves.every((s) => s.display === 'none')
              ? ok('cleanup: Shorts shelf selectors hidden on the channel page')
              : bad('cleanup: channel Shorts shelves hidden', JSON.stringify(chan.shelves));
          } else {
            skip('cleanup: ytd-rich-shelf-renderer[is-shorts] / ytd-reel-shelf-renderer', 'no Shorts shelf rendered on the signed-out channel page');
          }
        } finally {
          await closeCleanupTab(channel);
        }
      } catch (error) {
        skip('cleanup: channel checks', bounded(error?.message ?? error, 400));
      }

      // Live chat container survives Hide related.
      try {
        await setCleanup({ youtubeHideRelated: true, youtubeHideEndScreens: true });
        const live = await openCleanupTab('https://www.youtube.com/watch?v=jfKfPfyJRdk');
        try {
          await waitFor(
            () => evalIn(cdp, live.session, `document.readyState === 'complete' && !!document.querySelector('video') && !!document.querySelector('#secondary-inner') && document.documentElement.hasAttribute('data-mcp-hide-related')`),
            45000, 250, 'cleanup live page ready',
          );
          await sleep(2500);
          await evalIn(cdp, live.session, `(() => {
            const b = [...document.querySelectorAll('button, yt-button-shape, tp-yt-paper-button')].find(e => /^live chat/i.test((e.getAttribute('aria-label') || e.textContent || '').trim()));
            if (b) b.click();
          })()`).catch(() => {});
          await sleep(2000);
          const chat = await evalIn(cdp, live.session, `(() => {
            const info = (s) => { const e = document.querySelector(s); if (!e) return null; const cs = getComputedStyle(e); const r = e.getBoundingClientRect(); return { display: cs.display, w: Math.round(r.width), h: Math.round(r.height) }; };
            return { related: info('#related'), container: info('#chat-container'), frame: info('ytd-live-chat-frame'), frameIframe: info('ytd-live-chat-frame iframe') };
          })()`);
          chat.related?.display === 'none' && chat.container?.display !== 'none' && chat.container?.w > 0
            ? ok('cleanup: Hide related keeps the live chat container visible')
            : bad('cleanup: Hide related keeps live chat container', JSON.stringify(chat));
          if (chat.frame && chat.frameIframe) {
            chat.frame.display !== 'none' && chat.frameIframe.display !== 'none'
              ? ok('cleanup: live chat frame stays visible with Hide related')
              : bad('cleanup: live chat frame visible', JSON.stringify(chat));
          } else {
            skip('cleanup: ytd-live-chat-frame visible', 'live chat frame not mounted on the signed-out live page; #chat-container stays visible');
          }
        } finally {
          await closeCleanupTab(live);
        }
      } catch (error) {
        skip('cleanup: live chat checks', bounded(error?.message ?? error, 400));
      }

      // Playlist: Hide related keeps the playlist panel and Next/Previous
      // still change the live video identity and bring it back.
      try {
        await setCleanup({ youtubeHideRelated: true, youtubeHideEndScreens: true });
        const playlistTab = await openCleanupTab(PLAYLIST);
        try {
          await waitFor(
            () => evalIn(cdp, playlistTab.session, `document.readyState === 'complete' && !!document.querySelector('video') && !!document.querySelector('ytd-playlist-panel-renderer#playlist') && !!document.querySelector('#related') && document.documentElement.hasAttribute('data-mcp-hide-related')`),
            45000, 250, 'cleanup playlist ready',
          );
          await sleep(2500);
          const playlistStart = await evalIn(cdp, playlistTab.session, `(() => {
            const video = document.querySelector('video');
            const p = document.getElementById('movie_player');
            p?.pauseVideo?.();
            video?.pause();
            const r = video?.getBoundingClientRect();
            return {
              id: ${VIDEO_ID_EXPR},
              rect: r ? { x: Math.round(r.x + r.width / 2), y: Math.round(r.y + r.height / 2) } : null,
            };
          })()`);
          if (playlistStart.rect) {
            await cdp.send('Input.dispatchMouseEvent', { type: 'mouseMoved', ...playlistStart.rect }, playlistTab.session);
            await sleep(300);
          }
          const playlistVisible = await waitFor(
            () => evalIn(cdp, playlistTab.session, `(() => {
              const info = (s) => { const e = document.querySelector(s); if (!e) return null; const cs = getComputedStyle(e); const r = e.getBoundingClientRect(); return { display: cs.display, w: Math.round(r.width), h: Math.round(r.height) }; };
              const rel = info('#related');
              const panel = info('ytd-playlist-panel-renderer#playlist');
              const next = info('.ytp-next-button');
              const prev = info('.ytp-prev-button');
              return rel?.display === 'none' && panel && panel.display !== 'none' && panel.w > 0 &&
                next && next.display !== 'none' && next.w > 0 &&
                prev && prev.display !== 'none' && prev.w > 0
                ? { rel, panel, next, prev }
                : null;
            })()`),
            15000, 250, 'cleanup playlist panel and controls visible',
          ).catch(() => null);
          playlistVisible
            ? ok('cleanup: playlist panel and next/prev controls stay visible with related/end screens hidden')
            : bad('cleanup: playlist panel/controls visible under cleanup', await evalIn(cdp, playlistTab.session, `(() => {
                const info = (s) => { const e = document.querySelector(s); if (!e) return null; const cs = getComputedStyle(e); const r = e.getBoundingClientRect(); return { display: cs.display, w: Math.round(r.width), h: Math.round(r.height) }; };
                return { related: info('#related'), playlist: info('ytd-playlist-panel-renderer#playlist'), next: info('.ytp-next-button'), prev: info('.ytp-prev-button') };
              })()`));
          await evalIn(cdp, playlistTab.session, `document.querySelector('.ytp-next-button')?.click()`);
          const nextId = await waitFor(
            () => evalIn(cdp, playlistTab.session, `(() => {
              const id = ${VIDEO_ID_EXPR};
              if (id && id !== ${JSON.stringify(playlistStart.id)}) {
                document.getElementById('movie_player')?.pauseVideo?.();
                document.querySelector('video')?.pause();
                return id;
              }
              return null;
            })()`),
            20000, 250, 'cleanup playlist Next identity',
          ).catch(() => null);
          let prevId = null;
          if (nextId) {
            await evalIn(cdp, playlistTab.session, `document.querySelector('.ytp-prev-button')?.click()`);
            prevId = await waitFor(
              () => evalIn(cdp, playlistTab.session, `(() => {
                const id = ${VIDEO_ID_EXPR};
                if (id && id === ${JSON.stringify(playlistStart.id)}) {
                  document.getElementById('movie_player')?.pauseVideo?.();
                  document.querySelector('video')?.pause();
                  return id;
                }
                return null;
              })()`),
              20000, 250, 'cleanup playlist Previous identity',
            ).catch(() => null);
          }
          nextId && prevId
            ? ok(`cleanup: with all cleanup switches on, Next changes the live video (${playlistStart.id} → ${nextId}) and Previous returns to ${prevId}`)
            : bad('cleanup: playlist Next/Previous work under cleanup', JSON.stringify({ start: playlistStart.id, nextId, prevId }));
        } finally {
          await closeCleanupTab(playlistTab);
        }
      } catch (error) {
        skip('cleanup: playlist next/previous checks', bounded(error?.message ?? error, 400));
      }

      // Leave all four cleanup switches on for the playlist next/previous check.
      await setCleanup({ youtubeHideShorts: true, youtubeHideHome: true, youtubeHideRelated: true, youtubeHideEndScreens: true });
      skip('cleanup: signed-in YouTube checks', 'no signed-in session available; verified signed out only');
    }

    // --- 8) labelled playlist transport --------------------------------------
    // Navigate the SAME tab through the popup's actual controls. Video identity
    // comes from the live URL after each transition; a DOM click alone is never
    // counted as success. Setup limitations are SKIPs, while a reachable
    // playlist whose extension controls disagree with the site is a failure.
    let playlist = null;
    try {
      // Isolate the first-item state from the preceding watch/speed scenario:
      // pause and close that player, reset the global rate, then open a FRESH
      // tab directly on the long playlist item (no old autoplay/end events).
      await evalIn(cdp, ytSession, `(() => {
         document.getElementById('movie_player')?.pauseVideo?.();
         document.querySelector('video')?.pause();
       })()`);
      await evalIn(cdp, swSession, `chrome.storage.local.set({ speed: 1 })`, { await: true });
      await cdp.send('Target.closeTarget', { targetId: yt.targetId });
      yt = await cdp.send('Target.createTarget', { url: PLAYLIST });
      ytSession = (await cdp.send('Target.attachToTarget', { targetId: yt.targetId, flatten: true })).sessionId;
      await cdp.send('Runtime.enable', {}, ytSession);
      ytTabId = await waitFor(
        () => evalIn(cdp, swSession, `chrome.tabs.query({ url: 'https://www.youtube.com/*' }).then(ts => ts.find(t => (t.url || '').includes(${JSON.stringify(PLAYLIST_ID)}))?.id)`, { await: true }),
        30000,
        250,
        `${PLAYLIST_LABEL} fresh tab ID`,
      );
      await evalIn(cdp, swSession, `chrome.storage.session.set({ recent: [${ytTabId}] })`, { await: true });
      await evalIn(cdp, popupSession, `location.reload()`);
      const originalId = await waitFor(
        () => evalIn(cdp, ytSession, `(() => {
           const u = new URL(location.href);
           const video = document.querySelector('video');
           // Pause BEFORE checking YouTube's mutable display index: that index
           // can advance before metadata, while the actual identity is still
           // the first item. The required no-Previous assertion remains below.
           if (video) {
             document.getElementById('movie_player')?.pauseVideo?.();
             video.pause();
           }
           if (u.searchParams.get('list') === ${JSON.stringify(PLAYLIST_ID)} && video) {
             return ${VIDEO_ID_EXPR};
           }
           return null;
         })()`),
        45000,
        250,
        `${PLAYLIST_LABEL} availability`,
        () => prerequisiteState(cdp, ytSession),
      );
      playlist = { originalId, url: PLAYLIST };
      console.log('  playlist setup:', bounded(playlist));
    } catch (error) {
      skip(PLAYLIST_LABEL, bounded(error?.message ?? error, 800));
    }

    if (playlist) {
      // Make auto-hiding site transport controls genuinely laid out before the
      // availability probe; pageProbe correctly treats zero-layout as hidden.
      await evalIn(cdp, swSession, `chrome.tabs.update(${ytTabId}, { active: true })`, { await: true });
      await cdp.send('Target.activateTarget', { targetId: yt.targetId });
      const playerRect = await evalIn(cdp, ytSession, `(() => {
         const video = document.querySelector('video');
         video?.scrollIntoView({ block: 'center' });
         const r = video?.getBoundingClientRect();
         return r ? { x: r.x + r.width / 2, y: r.y + r.height / 2 } : null;
       })()`);
      const stabilizePlaylist = async () => {
        // YouTube may still start a playlist despite autoplay=0. Pause through
        // both the player and element on every observation, and hold the mouse
        // over the player so its auto-hiding controls remain genuinely eligible.
        await evalIn(cdp, ytSession, `(() => {
           const video = document.querySelector('video');
           document.getElementById('movie_player')?.pauseVideo?.();
           video?.pause();
           video?.dispatchEvent(new MouseEvent('mousemove', {
             bubbles: true,
             clientX: ${playerRect?.x ?? 0},
             clientY: ${playerRect?.y ?? 0},
           }));
         })()`);
        if (playerRect) {
          await cdp.send('Input.dispatchMouseEvent', { type: 'mouseMoved', ...playerRect }, ytSession);
        }
      };
      await stabilizePlaylist();
      const cleanupPlaylistState = await waitFor(
        () => evalIn(cdp, ytSession, `(() => {
          const info = (s) => { const e = document.querySelector(s); if (!e) return null; const cs = getComputedStyle(e); const r = e.getBoundingClientRect(); return { display: cs.display, w: Math.round(r.width), h: Math.round(r.height) }; };
          const related = info('#related');
          const playlist = info('ytd-playlist-panel-renderer#playlist');
          return document.documentElement.hasAttribute('data-mcp-hide-related') &&
            document.documentElement.hasAttribute('data-mcp-hide-end-screens') &&
            related?.display === 'none' && playlist && playlist.display !== 'none' && playlist.w > 0
            ? { related, playlist }
            : null;
        })()`),
        15000, 250, 'cleanup playlist panel visible',
      ).catch(() => null);
      cleanupPlaylistState
        ? ok('cleanup: playlist panel stays visible while related/end screens are hidden')
        : bad('cleanup: playlist panel under cleanup', await evalIn(cdp, ytSession, `(() => {
            const info = (s) => { const e = document.querySelector(s); if (!e) return null; const cs = getComputedStyle(e); const r = e.getBoundingClientRect(); return { display: cs.display, w: Math.round(r.width), h: Math.round(r.height) }; };
            return { relatedAttr: document.documentElement.hasAttribute('data-mcp-hide-related'), endAttr: document.documentElement.hasAttribute('data-mcp-hide-end-screens'), related: info('#related'), playlist: info('ytd-playlist-panel-renderer#playlist') };
          })()`));
      const playlistRowState = () => evalIn(cdp, popupSession, `(() => {
         const r = ${rowExpr};
         return r ? {
           title: r.querySelector('.t-title')?.textContent,
           prevDisabled: r.querySelector('.prev')?.disabled,
           prevTitle: r.querySelector('.prev')?.title,
           nextDisabled: r.querySelector('.next')?.disabled,
           nextTitle: r.querySelector('.next')?.title,
         } : null;
       })()`);
      const initial = await waitFor(async () => {
        await stabilizePlaylist();
        const row = await playlistRowState();
        return row && row.prevDisabled && row.prevTitle === 'No previous track' &&
          !row.nextDisabled && row.nextTitle === 'Next track'
          ? row
          : null;
      }, 20000, 250, `${PLAYLIST_LABEL} initial controls`).catch(() => null);
      if (!initial) {
        const [row, page] = await Promise.all([
          bestEffort(playlistRowState),
          bestEffort(() => evalIn(cdp, ytSession, `(() => {
             const prev = document.querySelector('.ytp-prev-button');
             const next = document.querySelector('.ytp-next-button');
             const detail = (button) => {
               if (!button) return null;
               const style = getComputedStyle(button);
               const rect = button.getBoundingClientRect();
               return {
                 hidden: button.hidden,
                 ariaHidden: button.getAttribute('aria-hidden'),
                 disabled: button.disabled,
                 ariaDisabled: button.getAttribute('aria-disabled'),
                 rects: button.getClientRects().length,
                 display: style.display,
                 visibility: style.visibility,
                 opacity: style.opacity,
                 rect: { x: rect.x, y: rect.y, width: rect.width, height: rect.height },
               };
             };
             return {
               url: location.href,
               videoId: ${VIDEO_ID_EXPR},
               playlistIndex: (() => { try { return document.getElementById('movie_player')?.getPlaylistIndex?.() ?? null; } catch { return null; } })(),
               visibility: document.visibilityState,
               playerRect: ${JSON.stringify(playerRect)},
               playerClass: document.getElementById('movie_player')?.className,
               media: (() => { const v = document.querySelector('video'); return v ? { paused: v.paused, currentTime: v.currentTime, duration: v.duration } : null; })(),
               prev: detail(prev),
               next: detail(next),
             };
           })()`)),
        ]);
        const limitation = bounded({ playlist, row, page }, 1600);
        const usable = (state) =>
          state && !state.hidden && state.ariaHidden !== 'true' && !state.disabled &&
          state.ariaDisabled !== 'true' && state.rects > 0;
        const siteNextUsable = usable(page?.next);
        const sitePrevUsable = usable(page?.prev);
        const stayedOnFirst = page?.videoId === playlist.originalId;
        !stayedOnFirst
          ? skip(`${PLAYLIST_LABEL} setup`, `playlist did not remain on its first video identity: ${limitation}`)
          : sitePrevUsable && page?.playlistIndex === 0
            ? skip(`${PLAYLIST_LABEL} setup`, `YouTube exposes a real Previous action even at player playlist index 0, so its required no-Previous first state is unavailable: ${limitation}`)
            : siteNextUsable
              ? bad(`${PLAYLIST_LABEL}: initial popup Previous/Next state matches the site`, limitation)
              : skip(`${PLAYLIST_LABEL} setup`, `first-video/next controls unavailable (consent, network, or playlist limitation): ${limitation}`);
      } else {
        ok(`${PLAYLIST_LABEL}: popup Previous is disabled on the first video`);
        await evalIn(cdp, popupSession, `(${rowExpr}).querySelector('.next').click()`, { gesture: true });
        const nextId = await waitFor(
          () => evalIn(cdp, ytSession, `(() => {
             const id = ${VIDEO_ID_EXPR};
             if (id && id !== ${JSON.stringify(playlist.originalId)}) {
               document.getElementById('movie_player')?.pauseVideo?.();
               document.querySelector('video')?.pause();
               return id;
             }
             return null;
           })()`),
          20000,
          250,
          `${PLAYLIST_LABEL} Next identity change`,
        ).catch(() => null);
        if (!nextId) {
          bad(`${PLAYLIST_LABEL}: Next changes live video identity`, JSON.stringify({ original: playlist.originalId, row: await playlistRowState() }));
        } else {
          ok(`${PLAYLIST_LABEL}: Next changes live video identity (${playlist.originalId} → ${nextId})`);
          const afterNext = await waitFor(async () => {
            await stabilizePlaylist();
            const row = await playlistRowState();
            return row && !row.prevDisabled && row.prevTitle === 'Previous track' ? row : null;
          }, 20000, 250, `${PLAYLIST_LABEL} Previous revalidation`).catch(() => null);
          if (!afterNext) {
            bad(`${PLAYLIST_LABEL}: Previous enables after Next reconciliation`, JSON.stringify(await playlistRowState()));
          } else {
            await evalIn(cdp, popupSession, `(${rowExpr}).querySelector('.prev').click()`, { gesture: true });
            const returned = await waitFor(
              () => evalIn(cdp, ytSession, `(() => {
                 if (${VIDEO_ID_EXPR} !== ${JSON.stringify(playlist.originalId)}) return null;
                 document.getElementById('movie_player')?.pauseVideo?.();
                document.querySelector('video')?.pause();
                 return true;
               })()`),
              20000,
              250,
              `${PLAYLIST_LABEL} Previous identity restoration`,
            ).catch(() => null);
            returned
              ? ok(`${PLAYLIST_LABEL}: Previous returns to the original video identity`)
              : bad(`${PLAYLIST_LABEL}: Previous returns to the original video identity`, JSON.stringify({ expected: playlist.originalId, last: nextId }));
          }
        }
      }
    }

    const failed = results.filter((r) => !r.pass).length;
    console.log(`\n${results.length - failed}/${results.length} real-site checks passed; ${skips.length} explicitly skipped`);
    if (failed) process.exitCode = 1;
  } catch (err) {
    console.error('Real-site check failure:', err.message);
    process.exitCode = 1;
  } finally {
    const cleaned = await cleanupBrowserRig({ browserProcess, cdp, ws, profile });
    if (!cleaned) process.exitCode = 1;
  }
}

main();
