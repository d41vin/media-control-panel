// In-memory chrome.* mock for testing the real popup.js (and the real
// injected functions from lib/page.js) inside a plain web page.
//
// The interesting part is scripting.executeScript: it runs the actual injected
// function against a per-tab fake document by rebinding its `document` and
// `navigator` globals — the same serialization path chrome uses
// (func.toString()), so a function that passes here generally survives real
// injection too.
//
// Used by test/popup-mock.html.

export function faviconSvg(letter, bg) {
  return `data:image/svg+xml,${encodeURIComponent(
    `<svg xmlns="http://www.w3.org/2000/svg" width="32" height="32"><rect width="32" height="32" fill="${bg}"/><text x="16" y="22" font-family="Arial" font-size="18" font-weight="bold" fill="#fff" text-anchor="middle">${letter}</text></svg>`,
  )}`;
}
function fakeMedia(tag, props) {
  return {
    tagName: tag,
    paused: !props.playing,
    ended: false,
    currentTime: props.time ?? 0,
    duration: props.duration ?? -1,
    muted: !!props.muted,
    volume: props.volume ?? 1,
    playbackRate: props.rate ?? 1,
    defaultPlaybackRate: props.defaultRate ?? 1,
    loop: !!props.loop,
    readyState: props.readyState ?? 4,
    isConnected: true,
    title: props.title ?? '',
    _attributes: {},
    setAttribute(name, value) {
      this._attributes[name] = String(value);
    },
    getAttribute(name) {
      return this._attributes[name] ?? null;
    },
    // minimal EventTarget surface so injected listeners (speed manager) attach
    _listeners: {},
    addEventListener(type, fn) {
      (this._listeners[type] ??= []).push(fn);
    },
    removeEventListener(type, fn) {
      this._listeners[type] = (this._listeners[type] ?? []).filter((f) => f !== fn);
    },
    dispatch(type) {
      for (const fn of this._listeners[type] ?? []) fn({ target: this });
    },
    play() {
      this.paused = false;
      return Promise.resolve();
    },
    pause() {
      this.paused = true;
    },
    requestPictureInPicture() {
      this._pip = true;
      return Promise.resolve();
    },
  };
}

/** A fake tab: independent page state + fake documents for each frame. */
function fakeTab(def) {
  const tab = {
    id: def.id,
    index: typeof def.index === 'number' ? def.index : def.id - 1,
    windowId: typeof def.windowId === 'number' ? def.windowId : 1,
    title: def.title,
    url: def.url,
    favIconUrl: def.favicon ?? null,
    audible: false,
    _staleAudible: false,
    active: !!def.active,
    mutedInfo: def.muted ? { muted: true, reason: 'extension' } : { muted: false, reason: '' },
    _injectable: def.injectable !== false,
    _clicks: {},
    _frames: new Map(),
    _notify: null,
  };
  const frameDefs = def.frames ?? [
    {
      frameId: 0,
      elements: def.elements,
      siteButtons: def.siteButtons,
      player: def.player,
      tracks: def.tracks,
      trackIndex: def.trackIndex,
      title: def.title,
      artwork: def.artwork,
    },
  ];

  const setTrack = (frame, index) => {
    if (!frame.tracks.length) return;
    const nextIndex = Math.max(0, Math.min(frame.tracks.length - 1, index));
    const track = frame.tracks[nextIndex];
    frame.trackIndex = nextIndex;
    frame.title = track.title ?? frame.title;
    frame.artwork = track.artwork ?? null;
    for (const el of frame._elements) {
      el.currentTime = track.time ?? 0;
      el.duration = track.duration ?? el.duration;
      el.title = track.elementTitle ?? '';
      if (track.playing !== undefined) el.paused = !track.playing;
    }
    if (frame.frameId === 0) {
      tab.title = frame.title;
      if (track.url) tab.url = track.url;
      tab._notify?.({ title: tab.title, url: tab.url, audible: tab.audible });
    }
  };

  for (const [position, frameDef] of frameDefs.entries()) {
    const frameId = frameDef.frameId ?? position;
    const tracks = frameDef.tracks ?? [];
    const trackIndex = Math.max(0, Math.min(Math.max(0, tracks.length - 1), frameDef.trackIndex ?? 0));
    const currentTrack = tracks[trackIndex] ?? {};
    const frame = {
      frameId,
      _elements: (frameDef.elements ?? []).map((e) => fakeMedia(e.tag, e)),
      _player: frameDef.player
        ? {
            muted: !!frameDef.player.muted,
            volume: frameDef.player.volume ?? 100,
            rate: frameDef.player.rate ?? 1,
            isMuted() {
              return this.muted;
            },
            mute() {
              this.muted = true;
            },
            unMute() {
              this.muted = false;
            },
            getVolume() {
              return this.volume;
            },
            setVolume(value) {
              this.volume = value;
            },
            getPlaybackRate() {
              return this.rate;
            },
            setPlaybackRate(value) {
              this.rate = value;
            },
            querySelector() {
              return frame._elements[0] ?? null;
            },
          }
        : null,
      _siteButtons: frameDef.siteButtons ?? {},
      _clicks: {},
      _buttonSpecs: new Map(),
      tracks,
      trackIndex,
      title: currentTrack.title ?? frameDef.title ?? def.title,
      artwork: currentTrack.artwork ?? frameDef.artwork ?? null,
      _adShowing: !!frameDef.adShowing,
      setTrack(index) {
        setTrack(this, index);
      },
    };
    // Preserve the legacy single-frame fixture's initial element properties.
    if (tracks.length) {
      for (const el of frame._elements) {
        el.currentTime = currentTrack.time ?? el.currentTime;
        el.duration = currentTrack.duration ?? el.duration;
        el.title = currentTrack.elementTitle ?? el.title;
      }
    }
    for (const [selector, value] of Object.entries(frame._siteButtons)) {
      const defs = Array.isArray(value) ? value : [value];
      frame._buttonSpecs.set(
        selector,
        defs.filter((entry) => entry !== null && entry !== false).map((entry) =>
          typeof entry === 'string' ? { key: entry } : { key: selector, ...entry },
        ),
      );
    }
    tab._frames.set(frameId, frame);
  }
  const primary = tab._frames.get(0) ?? tab._frames.values().next().value;
  tab._elements = primary?._elements ?? [];
  tab._siteButtons = primary?._siteButtons ?? {};

  const candidates = (frame, selector) => {
    const specs = frame._buttonSpecs.get(selector) ?? [];
    return specs.map((spec) => ({
      get disabled() {
        return (
          spec.disabled === true ||
          (spec.action === 'prev' && frame.tracks.length > 0 && frame.trackIndex === 0) ||
          (spec.action === 'next' && frame.tracks.length > 0 && frame.trackIndex === frame.tracks.length - 1)
        );
      },
      get hidden() {
        return spec.hidden === true;
      },
      getAttribute(name) {
        if (name === 'aria-disabled') return spec.ariaDisabled === true ? 'true' : null;
        if (name === 'aria-hidden') return spec.ariaHidden === true ? 'true' : null;
        return null;
      },
      getClientRects() {
        return spec.zeroLayout === true ? [] : [{}];
      },
      click() {
        const key = spec.key ?? selector;
        tab._clicks[key] = (tab._clicks[key] ?? 0) + 1;
        frame._clicks[key] = (frame._clicks[key] ?? 0) + 1;
        if (typeof spec.onClick === 'function') spec.onClick(frame, tab);
        if (spec.action === 'next') frame.setTrack(frame.trackIndex + 1);
        if (spec.action === 'prev') frame.setTrack(frame.trackIndex - 1);
      },
    }));
  };

  const docFor = (frame) => {
    const els = frame._elements;
    return {
      // a REAL detached node: injected managers observe it with the page's
      // genuine MutationObserver, which rejects plain-object stand-ins
      documentElement: document.createElement('div'),
      querySelectorAll(sel) {
        if (sel === 'video, audio' || sel === 'video') {
          return els.filter((el) => (sel === 'video' ? el.tagName === 'VIDEO' : true));
        }
        return candidates(frame, sel); // no shadow roots in the fake pages
      },
      querySelector(sel) {
        if (sel === '.ad-showing') return frame._adShowing ? { className: 'ad-showing' } : null;
        return candidates(frame, sel)[0] ?? null;
      },
      getElementById(id) {
        return id === 'movie_player' ? frame._player : null;
      },
      get pictureInPictureElement() {
        return els.find((el) => el._pip) ?? null;
      },
      exitPictureInPicture() {
        for (const el of els) el._pip = false;
        return Promise.resolve();
      },
      get title() {
        return frame.title;
      },
    };
  };
  Object.defineProperty(tab, '_doc', { get: () => docFor(primary) });
  tab._docFor = (frameId) => docFor(tab._frames.get(frameId) ?? primary);
  tab._navigatorFor = (frameId) => {
    const frame = tab._frames.get(frameId) ?? primary;
    return {
      mediaSession: {
        get metadata() {
          return {
            title: frame?.title ?? null,
            artwork: frame?.artwork ? [{ src: frame.artwork, sizes: '512x512' }] : [],
          };
        },
      },
    };
  };
  Object.defineProperty(tab, 'audible', {
    get() {
      if (this._staleAudible === true) return true;
      return (
        !this.mutedInfo.muted &&
        [...this._frames.values()].some((f) => f._elements.some((el) => !el.paused && !el.ended))
      );
    },
  });
  return tab;
}

export function installMockChrome({ sessionSeed = {} } = {}) {
  const tabs = new Map();
  let nextId = 1;
  const onUpdated = [];
  const onRemoved = [];
  const onCreated = [];
  const onActivated = [];
  const storageChanged = [];
  const runtimeMessageHandlers = [];
  const onCommitted = [];
  const onHistoryState = [];
  const onReferenceFragment = [];
  let docIdSeq = 0;
  const session = new Map(Object.entries(sessionSeed));
  const local = new Map();
  // extension API call logs — the background harness asserts on these
  const scriptingCalls = [];
  const pageListeners = new Map(); // tabId -> fake-page onMessage listeners
  const sentTabMessages = [];

  const addTab = (def) => {
    const tab = fakeTab({ id: nextId++, ...def });
    tab._notify = (info) => fireUpdated(tab.id, info);
    tabs.set(tab.id, tab);
    // like the real API: a created tab fires tabs.onCreated with its Tab
    for (const fn of onCreated) fn({ ...tab, id: tab.id, windowId: tab.windowId, index: tab.index });
    return tab;
  };

  const fireUpdated = (tabId, info) => {
    for (const fn of onUpdated) fn(tabId, info);
  };

  const commandHandlers = [];
  const commandChangedListeners = [];
  const commandShortcuts = new Map([
    ['toggle-target', 'Alt+Shift+Space'],
    ['pause-all', 'Alt+Shift+P'],
    ['mute-all', 'Alt+Shift+M'],
    ['identify-song', 'Alt+Shift+I'],
  ]);
  const onInstalledHandlers = [];
  const onStartupHandlers = [];
  const idleListeners = [];
  const alarmListeners = [];
  const alarms = new Map();

  const chrome = {
    action: {
      _calls: [],
      async setBadgeText(details) {
        this._calls.push({ fn: 'setBadgeText', ...details });
      },
      async setBadgeBackgroundColor(details) {
        this._calls.push({ fn: 'setBadgeBackgroundColor', ...details });
      },
      async setBadgeTextColor(details) {
        this._calls.push({ fn: 'setBadgeTextColor', ...details });
      },
    },

    commands: {
      onCommand: {
        addListener(fn) {
          commandHandlers.push(fn);
        },
      },
      onChanged: {
        addListener(fn) {
          commandChangedListeners.push(fn);
        },
      },
      async getAll() {
        return ['toggle-target', 'pause-all', 'mute-all', 'identify-song'].map((name) => ({
          name,
          shortcut: commandShortcuts.get(name) ?? '',
          description: '',
        }));
      },
    },

    runtime: {
      lastError: null,
      onInstalled: {
        addListener(fn) {
          onInstalledHandlers.push(fn);
        },
      },
      onStartup: {
        addListener(fn) {
          onStartupHandlers.push(fn);
        },
      },
      onMessage: {
        addListener(fn) {
          runtimeMessageHandlers.push(fn);
        },
        removeListener(fn) {
          const i = runtimeMessageHandlers.indexOf(fn);
          if (i !== -1) runtimeMessageHandlers.splice(i, 1);
        },
      },
      /**
       * Broadcast to every listener registered in this context. Handlers must
       * filter by msg.type — the mock, like the real bus, does not route.
       */
      async sendMessage(msg) {
        for (const fn of [...runtimeMessageHandlers]) {
          const response = await fn(msg, {
            id: 'mock-extension',
            tab: msg.__senderTab,
            documentId: msg.__senderDocId,
            frameId: msg.__senderFrameId ?? 0,
          });
          if (response !== undefined) return response;
        }
      },
      async getContexts({ contextTypes } = {}) {
        if (contextTypes?.includes('OFFSCREEN_DOCUMENT') && chrome.offscreen._created > chrome.offscreen._closed) {
          return [{ contextType: 'OFFSCREEN_DOCUMENT' }];
        }
        return [];
      },
    },

    offscreen: {
      _created: 0,
      _closed: 0,
      async createDocument() {
        // a test-installed gate holds creation open so a cancellation during
        // offscreen-document setup can be exercised deterministically
        const gate = chrome._mock.offscreenCreateGate;
        if (gate) await gate;
        this._created++;
      },
      async closeDocument() {
        this._closed++;
      },
    },

    idle: {
      _state: 'active',
      _detectionInterval: null,
      async setDetectionInterval(seconds) {
        this._detectionInterval = seconds;
      },
      async queryState(seconds) {
        if (typeof seconds === 'number') this._detectionInterval = seconds;
        return this._state;
      },
      onStateChanged: {
        addListener(fn) {
          idleListeners.push(fn);
        },
      },
    },

    alarms: {
      _alarms: alarms,
      create(name, info = {}) {
        if (typeof name === 'object' && name) {
          info = name;
          name = '';
        }
        const alarmName = String(name ?? '');
        const scheduledTime =
          typeof info.when === 'number'
            ? info.when
            : Date.now() + (Number(info.delayInMinutes) || 0) * 60000;
        alarms.set(alarmName, {
          name: alarmName,
          scheduledTime,
          periodInMinutes: info.periodInMinutes,
        });
      },
      async clear(name) {
        return alarms.delete(String(name ?? ''));
      },
      async clearAll() {
        alarms.clear();
        return true;
      },
      async get(name) {
        const a = alarms.get(String(name ?? ''));
        return a ? { ...a } : undefined;
      },
      async getAll() {
        return [...alarms.values()].map((a) => ({ ...a }));
      },
      onAlarm: {
        addListener(fn) {
          alarmListeners.push(fn);
        },
      },
    },

    tabCapture: {
      async getMediaStreamId({ targetTabId } = {}) {
        const t = tabs.get(targetTabId);
        if (!t) throw new Error('No tab with id');
        if (t._injectable === false) throw new Error('Cannot capture this tab');
        // a test-installed gate holds the resolution open so cancellation
        // paths can be exercised deterministically
        const gate = chrome._mock.tabCaptureGates.get(targetTabId);
        if (gate) await gate;
        return `mock-stream-${targetTabId}`;
      },
    },

    tabs: {
      async query(filter = {}) {
        return [...tabs.values()]
          .filter((t) => filter.audible === undefined || t.audible === filter.audible)
          .filter((t) => filter.muted === undefined || !!t.mutedInfo?.muted === filter.muted)
          .filter((t) => filter.active === undefined || !!t.active === filter.active)
          .map((t) => ({ ...t }));
      },
      async get(id) {
        const t = tabs.get(id);
        if (!t) throw new Error('No tab with id');
        return { ...t };
      },
      async update(id, props) {
        const t = tabs.get(id);
        if (!t) throw new Error('No tab with id');
        if (props.muted !== undefined && props.muted !== t.mutedInfo.muted) {
          t.mutedInfo = { muted: props.muted, reason: 'extension' };
          fireUpdated(id, { mutedInfo: t.mutedInfo, audible: t.audible });
        }
        if (props.active === true && !t.active) {
          for (const other of tabs.values()) other.active = other.id === id;
          for (const fn of onActivated) fn({ tabId: id, windowId: t.windowId });
        }
        return { ...t };
      },
      async remove(id) {
        if (!tabs.has(id)) throw new Error('No tab with id');
        tabs.delete(id);
        for (const fn of onRemoved) fn(id);
      },
      async create({ url } = {}) {
        const tab = addTab({ title: url ?? 'New tab', url: url ?? 'about:blank' });
        return { ...tab };
      },
      async sendMessage(tabId, msg) {
        // deliver to a registered fake-page listener (the manager registers
        // chrome.runtime.onMessage in its frame) AND record for assertions —
        // the real transport, so background→page applies are exercised
        sentTabMessages.push({ tabId, msg });
        for (const fn of pageListeners.get(tabId) ?? []) await fn(msg);
      },
      onUpdated: { addListener: (fn) => onUpdated.push(fn) },
      onRemoved: { addListener: (fn) => onRemoved.push(fn) },
      onCreated: { addListener: (fn) => onCreated.push(fn) },
      onActivated: { addListener: (fn) => onActivated.push(fn) },
    },

    windows: {
      async update() {},
    },

    webNavigation: {
      onCommitted: { addListener: (fn) => onCommitted.push(fn) },
      onHistoryStateUpdated: { addListener: (fn) => onHistoryState.push(fn) },
      onReferenceFragmentUpdated: { addListener: (fn) => onReferenceFragment.push(fn) },
    },

    scripting: {
      async executeScript({ target, func, args, world }) {
        scriptingCalls.push({
          target: { ...target },
          func: func?.name ?? 'anonymous',
          args,
          world: world ?? 'ISOLATED',
        });
        // the real API has no singular `frameId` on the target — Chrome would
        // silently ignore it; the mock rejects so the mistake can't return
        if ('frameId' in target) {
          throw new Error('ScriptInjectionTarget uses frameIds: [id], not frameId');
        }
        const runIn = (doc, frameNavigator) => {
          const factory = new Function(
            'document',
            'navigator',
            `"use strict"; return (${func.toString()});`,
          );
          const fn = factory(doc, frameNavigator);
          return fn(...(args ?? []));
        };
        const tab = tabs.get(target.tabId);
        if (!tab) throw new Error('No tab with id');
        if (!tab._injectable) throw new Error('Cannot access contents of this page');
        // a test-installed one-shot failure (see failNextExecuteScript) —
        // thrown BEFORE running the function, like the real API
        const failOnce = chrome._mock._failOnce;
        if (failOnce && failOnce.tabId === target.tabId && (!failOnce.func || failOnce.func === func?.name)) {
          chrome._mock._failOnce = null;
          (chrome._mock._failLog ??= []).push({ func: func?.name, msg: failOnce.message });
          throw new Error(failOnce.message);
        }
        const before = tab.audible;
        const frameIds = target.allFrames ? [...tab._frames.keys()] : target.frameIds ?? [0];
        for (const frameId of frameIds) {
          if (!tab._frames.has(frameId)) throw new Error(`No frame with id ${frameId}`);
        }
        const result = frameIds.map((frameId) => ({
          frameId,
          result: runIn(tab._docFor(frameId), tab._navigatorFor(frameId)),
        }));
        // Capture the page result immediately, then optionally hold only its
        // transport resolution. This models a real response arriving late:
        // later calls can observe newer page state and settle first, while the
        // held call still returns its original snapshot. No call is deferred
        // unless a race scenario explicitly installs a matching gate.
        const gateIndex = chrome._mock._deferGates.findIndex(
          (gate) =>
            gate.tabId === target.tabId &&
            gate.func === func?.name &&
            gate.world === (world ?? 'ISOLATED') &&
            (!gate.frameIds || frameIds.length === gate.frameIds.length && frameIds.every((id, i) => id === gate.frameIds[i])),
        );
        if (gateIndex !== -1) {
          const gate = chrome._mock._deferGates.splice(gateIndex, 1)[0];
          (chrome._mock._deferLog ??= []).push({ func: func?.name, tabId: target.tabId, world: world ?? 'ISOLATED' });
          gate.startedResolve({ target: { ...target }, result });
          await gate.promise;
        }
        // like real Chrome, where injected play/pause flips the tab's audible
        // state and that arrives as a tabs.onUpdated event
        if (tab.audible !== before) fireUpdated(target.tabId, { audible: tab.audible });
        return result;
      },
    },

    storage: (() => {
      // session and local behave identically; onChanged carries the area name
      const makeArea = (name, map) => ({
        async get(keys) {
          // test hook: a held gate keeps reads pending so a scenario can fire
          // a message INSIDE the worker's cold-start window, before its
          // startup state load completes (test/background-restart.html's
          // cold-race scenario). Never set outside that page.
          if (chrome._mock?.storageGetGate) await chrome._mock.storageGetGate;
          // pass counter: speedSyncTargets() is the only caller of this
          // exact two-key read — one per global-speed fan-out pass (the
          // coalescing regression test counts these)
          if (
            chrome._mock &&
            Array.isArray(keys) &&
            keys.length === 2 &&
            keys[0] === 'recent' &&
            keys[1] === 'target'
          ) {
            chrome._mock.speedSyncPasses = (chrome._mock.speedSyncPasses ?? 0) + 1;
          }
          if (typeof keys === 'string') return { [keys]: map.get(keys) };
          if (Array.isArray(keys)) {
            return Object.fromEntries(keys.map((k) => [k, map.get(k)]));
          }
          if (keys && typeof keys === 'object') {
            return Object.fromEntries(
              Object.keys(keys).map((k) => [k, map.has(k) ? map.get(k) : keys[k]]),
            );
          }
          return {};
        },
        async set(obj) {
          // Chrome snapshots structured-cloneable inputs when the API is
          // called, not when an asynchronous write eventually commits. Keep
          // the received reference too so a regression can verify that our
          // production persistence helper passed its own immutable snapshot.
          const received = obj;
          const input = Object.fromEntries(
            Object.entries(obj).map(([k, v]) => [k, v === undefined ? undefined : structuredClone(v)]),
          );
          const gate = name === 'session' ? chrome._mock?.speedPolicyWriteGate : null;
          if (gate) {
            const matched = Object.keys(input).filter((k) => gate.pending.delete(k));
            if (matched.length) {
              gate.calls.push({ received, args: structuredClone(input), keys: Object.keys(input) });
              await gate.promise;
            }
          }
          const changes = {};
          for (const [k, v] of Object.entries(input)) {
            changes[k] = {
              oldValue: map.get(k),
              newValue: v === undefined ? undefined : structuredClone(v),
            };
            map.set(k, v === undefined ? undefined : structuredClone(v));
          }
          // real Chrome delivers onChanged asynchronously after the write
          // commits — queue behind a microtask, values already applied
          queueMicrotask(() => {
            for (const fn of storageChanged) fn(changes, name);
          });
        },
        async remove(key) {
          const oldValue = map.get(key);
          if (!map.has(key)) return;
          map.delete(key);
          for (const fn of storageChanged) fn({ [key]: { oldValue } }, name);
        },
      });
      return {
        session: makeArea('session', session),
        local: makeArea('local', local),
        onChanged: { addListener: (fn) => storageChanged.push(fn) },
      };
    })(),

    // --- harness-only handles ----------------------------------------------

    _mock: {
      tabs,
      addTab,
      fireUpdated,
      scriptingCalls,
      sentTabMessages,
      /** Deliver a runtime message as if it came from an extension context. */
      fireMessage(msg, sender = {}) {
        return chrome.runtime.sendMessage({ ...msg, __senderTab: sender.tab });
      },
      /** Deliver a runtime message as if it came from inside a tab. */
      fireMessageFromTab(msg, tabId, documentId, frameId = 0) {
        const t = tabs.get(tabId);
        return chrome.runtime.sendMessage({
          ...msg,
          __senderTab: t ? { id: t.id, url: t.url } : undefined,
          __senderDocId: documentId ?? t?._committedDocId,
          __senderFrameId: frameId,
        });
      },
      fireActivated(tabId) {
        for (const other of tabs.values()) other.active = other.id === tabId;
        const target = tabs.get(tabId);
        for (const fn of onActivated) fn({ tabId, windowId: target?.windowId ?? 1 });
      },
      /**
       * A full top-level navigation commits: the tab's URL becomes `url` and
       * the committed document gets a fresh documentId (Chrome's identity —
       * a same-URL reload changes it). Pass `documentId` to pin one.
       */
      fireCommitted(tabId, url, documentId) {
        const t = tabs.get(tabId);
        const docId = documentId ?? `doc-${++docIdSeq}`;
        if (t) {
          t.url = url;
          t._committedDocId = docId;
        }
        for (const fn of onCommitted) fn({ tabId, frameId: 0, url, documentId: docId, transitionType: 'link' });
      },
      /** A same-document SPA transition: URL changes, document does not. */
      fireHistoryState(tabId, url) {
        const t = tabs.get(tabId);
        if (t) t.url = url;
        for (const fn of onHistoryState) fn({ tabId, frameId: 0, url });
      },
      /**
       * A subframe's document commits: record its identity WITHOUT touching
       * the tab URL (the top-level page is unchanged).
       */
      fireFrameCommitted(tabId, frameId, url, documentId) {
        const docId = documentId ?? `doc-${++docIdSeq}`;
        for (const fn of onCommitted) fn({ tabId, frameId, url, documentId: docId, transitionType: 'auto_subframe' });
      },
      /** A hash-only change: URL changes, document does not. */
      fireReferenceFragment(tabId, url) {
        const t = tabs.get(tabId);
        if (t) t.url = url;
        for (const fn of onReferenceFragment) fn({ tabId, frameId: 0, url });
      },
      /**
       * Hold getMediaStreamId for a tab open until `release()` is called —
       * the deterministic way to test cancellation mid-startup.
       */
      gateCapture(tabId) {
        let release;
        const promise = new Promise((r) => {
          release = r;
        });
        this.tabCaptureGates.set(tabId, promise);
        return {
          release: () => {
            this.tabCaptureGates.delete(tabId);
            release();
          },
        };
      },
      /**
       * Hold offscreen-document creation open until `release()` is called —
       * the deterministic way to test a cancellation during document setup.
       */
      gateOffscreenCreate() {
        let release;
        const promise = new Promise((r) => {
          release = r;
        });
        this.offscreenCreateGate = promise;
        return {
          release: () => {
            this.offscreenCreateGate = null;
            release();
          },
        };
      },
      offscreenCreateGate: null,
      tabCaptureGates: new Map(),
      /** Hold the first session write for each named policy key. Inputs and
        received references are recorded for reversed-completion/snapshot tests. */
      gateNextSpeedPolicyWrites(keys = ['speedOverrides', 'speedRevs']) {
        if (!keys.length || keys.some((k) => !['speedOverrides', 'speedRevs'].includes(k))) {
          throw new Error('speed policy storage gate accepts speedOverrides/speedRevs only');
        }
        let release;
        const promise = new Promise((r) => { release = r; });
        const gate = { pending: new Set(keys), calls: [], promise };
        this.speedPolicyWriteGate = gate;
        return {
          calls: gate.calls,
          release: () => {
            if (this.speedPolicyWriteGate === gate) this.speedPolicyWriteGate = null;
            release();
          },
        };
      },
      /** Register a fake-page onMessage listener: chrome.tabs.sendMessage
        delivers to it (the real background-to-manager transport). */
    addPageListener(tabId, fn) {
      if (!pageListeners.has(tabId)) pageListeners.set(tabId, []);
      pageListeners.get(tabId).push(fn);
    },
    /** Fail the next executeScript for this tab with this error (once) —
          the deterministic way to exercise the worker's transient-failure
          retry classification. */
      failNextExecuteScript(tabId, message, func = null) {
        this._failOnce = { tabId, message, func };
      },
      /**
       * Capture the next matching injection's result, then hold its response.
       * Defaults remain synchronous/immediate; only the named race that owns a
       * gate sees delayed completion. `started` resolves with the immutable
       * transport snapshot so a test can deterministically reverse responses.
       */
      deferNextExecuteScript(tabId, func, { world = 'ISOLATED', frameIds = null } = {}) {
        let release;
        let startedResolve;
        const promise = new Promise((r) => {
          release = r;
        });
        const started = new Promise((r) => {
          startedResolve = r;
        });
        this._deferGates.push({ tabId, func, world, frameIds, promise, startedResolve });
        return { started, release: () => release() };
      },
      _deferGates: [],
      fireCommand(command) {
        for (const fn of commandHandlers) fn(command);
      },
      /** Change a command's binding (null/'' = unassigned) like Chrome's page. */
      setCommandShortcut(name, shortcut) {
        const oldShortcut = commandShortcuts.get(name) ?? '';
        if (shortcut) commandShortcuts.set(name, shortcut);
        else commandShortcuts.delete(name);
        const newShortcut = commandShortcuts.get(name) ?? '';
        for (const fn of commandChangedListeners) fn({ name, oldShortcut, newShortcut });
      },
      fireInstalled() {
        for (const fn of onInstalledHandlers) fn();
      },
      fireStartup() {
        for (const fn of onStartupHandlers) fn();
      },
      fireIdle(state) {
        chrome.idle._state = state;
        for (const fn of idleListeners) fn(state);
      },
      fireAlarm(name) {
        const alarm = alarms.get(name);
        if (!alarm) return false;
        alarms.delete(name);
        for (const fn of alarmListeners) fn({ ...alarm });
        return true;
      },
      badgeText() {
        const calls = chrome.action._calls.filter((c) => c.fn === 'setBadgeText');
        return calls.length ? calls[calls.length - 1].text : null;
      },
      /** Replace one frame-local element without changing its collector slot. */
      replaceMedia(id, frameId, index, props) {
        const frame = tabs.get(id)?._frames.get(frameId);
        if (!frame || index < 0 || index > frame._elements.length) return null;
        const replacement = fakeMedia(props.tag ?? 'VIDEO', props);
        frame._elements[index] = replacement;
        fireUpdated(id, { audible: tabs.get(id).audible });
        return replacement;
      },
      /** Simulate a play/pause on a tab's primary element. */
      toggle(id) {
        const t = tabs.get(id);
        const el = t?._elements[0];
        if (!el) return;
        el.paused = !el.paused;
        fireUpdated(id, { audible: t.audible });
      },
      /** Keep a tab reporting audible=true (Chrome's lag after sound stops). */
      setStaleAudible(id, stale = true) {
        const t = tabs.get(id);
        if (!t) return;
        t._staleAudible = stale === true;
        fireUpdated(id, { audible: t.audible });
      },
      /** Toggle YouTube's .ad-showing marker on the primary frame. */
      setAdShowing(id, showing = true) {
        const t = tabs.get(id);
        if (!t) return;
        for (const frame of t._frames.values()) frame._adShowing = showing === true;
      },
      mute(id) {
        const t = tabs.get(id);
        t.mutedInfo = { muted: !t.mutedInfo.muted, reason: t.mutedInfo.muted ? '' : 'extension' };
        fireUpdated(id, { mutedInfo: t.mutedInfo, audible: t.audible });
      },
      /** Advance playing media one second (drives the popup's ping loop). */
      tick() {
        for (const t of tabs.values()) {
          for (const frame of t._frames.values()) {
            for (const el of frame._elements) {
              if (!el.paused && Number.isFinite(el.duration) && el.duration > 0) {
                el.currentTime = Math.min(el.duration, el.currentTime + 1);
              }
            }
          }
        }
      },
    },
  };

  window.chrome = chrome;
  return chrome;
}
