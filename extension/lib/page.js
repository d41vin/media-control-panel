// Functions injected into pages via chrome.scripting.executeScript.
//
// Every export is serialized with Function.prototype.toString when passed as
// `func`, so each must be fully self-contained: no imports, no closures over
// module scope. The element-collection and primary-selection helpers are
// therefore deliberately inlined inside every function — keep them identical.
//
// They run in the ISOLATED world: full DOM access, no page-JS globals. All of
// them return plain JSON-serializable data.

/**
 * Snapshot every media element in this frame (open shadow roots included).
 * Returned once per frame by executeScript({allFrames: true}).
 *
 * `site` (optional) names the site's own track buttons; when given, the
 * frame also reports whether each control exists and whether the site has
 * disabled it (no next track, etc.) — the popup mirrors that truthfully.
 */
export function pageProbe(site) {
  const siteButtonState = (sel) => {
    if (!sel) return { found: false, disabled: true };
    let candidates = [];
    try {
      candidates = [...document.querySelectorAll(sel)];
    } catch {
      return { found: false, disabled: true };
    }
    if (!candidates.length) return { found: false, disabled: true };
    // A site can express "no previous track" in more than one way: a real
    // disabled attribute, aria-disabled, or (YouTube) a hidden button. Inspect
    // every candidate: one stale hidden node must not mask an eligible peer.
    for (const b of candidates) {
      let invisible = false;
      try {
        invisible =
          b.hidden === true ||
          b.getAttribute('aria-hidden') === 'true' ||
          (typeof b.getClientRects === 'function' && b.getClientRects().length === 0) ||
          (typeof getComputedStyle === 'function' &&
            (getComputedStyle(b).display === 'none' || getComputedStyle(b).visibility === 'hidden'));
      } catch {
        // non-Element stand-ins (mock harnesses) have no layout; treat visible
      }
      const disabled = !!(b.disabled || b.getAttribute('aria-disabled') === 'true' || invisible);
      if (!disabled) return { found: true, disabled: false };
    }
    return { found: true, disabled: true };
  };
  const els = (() => {
    // root worklist: every open shadow root is another root to search, so
    // media nested inside component-in-component players is reached too
    const found = [];
    const seen = new Set();
    const roots = [document];
    while (roots.length) {
      const root = roots.pop();
      for (const el of root.querySelectorAll('video, audio')) {
        if (!seen.has(el)) {
          seen.add(el);
          if (el.isConnected) found.push(el);
        }
      }
      for (const el of root.querySelectorAll('*')) {
        if (el.shadowRoot && !seen.has(el.shadowRoot)) {
          seen.add(el.shadowRoot);
          roots.push(el.shadowRoot);
        }
      }
    }
    return found;
  })();
  const siteButtons = site
    ? {
        next: siteButtonState(site.next),
        prev: siteButtonState(site.prev),
      }
    : null;
  let sessionTitle = null;
  let artwork = null;
  try {
    sessionTitle = navigator.mediaSession?.metadata?.title || null;
    const arts = navigator.mediaSession?.metadata?.artwork ?? [];
    // prefer the largest declared size; any src beats none
    const best = [...arts]
      .filter((a) => a && a.src)
      .sort((a, b) => (parseInt(b.sizes) || 0) - (parseInt(a.sizes) || 0))[0];
    artwork = best?.src ?? null;
  } catch {
    // isolated world may refuse mediaSession access; DOM fallbacks cover it
  }
  // On-demand injections share the frame's isolated world, so a WeakMap can
  // give each actual element a stable frame-local identity across probe/ping
  // calls without retaining detached media. Collector order alone cannot tell
  // an SPA's replacement node apart from the node that previously held its slot.
  const identities = (globalThis.__mcpMediaElementIds ??= { next: 0, ids: new WeakMap() });
  const identityFor = (el) => {
    let id = identities.ids.get(el);
    if (!id) {
      id = ++identities.next;
      identities.ids.set(el, id);
    }
    return id;
  };
  const elements = els.map((el, index) => ({
    elementId: identityFor(el),
    elementIndex: index,
    tag: el.tagName === 'VIDEO' ? 'video' : 'audio',
    playing: !el.paused && !el.ended,
    currentTime: el.currentTime || 0,
    duration: el.duration === Infinity ? -1 : Number.isFinite(el.duration) ? el.duration : null,
    muted: !!el.muted,
    volume: el.volume,
    rate: el.playbackRate,
    loop: !!el.loop,
    hasVideo: el.tagName === 'VIDEO',
    title:
      el.title ||
      (els.length === 1 ? sessionTitle : null) ||
      document.title ||
      null,
  }));
  let adShowing = false;
  try {
    adShowing = !!document.querySelector('.ad-showing');
  } catch {
    // non-DOM stand-ins / unusual documents: no ad marker
  }
  return {
    docTitle: document.title,
    pip: !!document.pictureInPictureElement,
    artwork,
    elements,
    siteButtons,
    adShowing,
  };
}

/** Tiny state ping for the expanded panel's live seek/volume/rate/pip. */
export function pagePing(site) {
  const siteButtonState = (sel) => {
    if (!sel) return { found: false, disabled: true };
    let candidates = [];
    try {
      candidates = [...document.querySelectorAll(sel)];
    } catch {
      return { found: false, disabled: true };
    }
    if (!candidates.length) return { found: false, disabled: true };
    // keep this identical to pageProbe's checker: inspect all candidates and
    // exclude hidden, zero-layout, native-disabled and ARIA-disabled controls
    for (const b of candidates) {
      let invisible = false;
      try {
        invisible =
          b.hidden === true ||
          b.getAttribute('aria-hidden') === 'true' ||
          (typeof b.getClientRects === 'function' && b.getClientRects().length === 0) ||
          (typeof getComputedStyle === 'function' &&
            (getComputedStyle(b).display === 'none' || getComputedStyle(b).visibility === 'hidden'));
      } catch {
        // non-Element stand-ins (mock harnesses) have no layout; treat visible
      }
      const disabled = !!(b.disabled || b.getAttribute('aria-disabled') === 'true' || invisible);
      if (!disabled) return { found: true, disabled: false };
    }
    return { found: true, disabled: true };
  };
  // Fast path for the 1 Hz ping: light-DOM media is collected before any
  // shadow root, so a playing one there is already the primary element and the
  // full shadow-root walk cannot change the answer. Only when nothing in the
  // document itself is playing does the standard walk run.
  const quick = [...document.querySelectorAll('video, audio')];
  const quickPlaying = quick.find((m) => !m.paused && !m.ended);
  const els = quickPlaying ? quick : (() => {
    // root worklist: every open shadow root is another root to search, so
    // media nested inside component-in-component players is reached too
    const found = [];
    const seen = new Set();
    const roots = [document];
    while (roots.length) {
      const root = roots.pop();
      for (const el of root.querySelectorAll('video, audio')) {
        if (!seen.has(el)) {
          seen.add(el);
          if (el.isConnected) found.push(el);
        }
      }
      for (const el of root.querySelectorAll('*')) {
        if (el.shadowRoot && !seen.has(el.shadowRoot)) {
          seen.add(el.shadowRoot);
          roots.push(el.shadowRoot);
        }
      }
    }
    return found;
  })();
  const identities = (globalThis.__mcpMediaElementIds ??= { next: 0, ids: new WeakMap() });
  const identityFor = (el) => {
    let id = identities.ids.get(el);
    if (!id) {
      id = ++identities.next;
      identities.ids.set(el, id);
    }
    return id;
  };
  const el = els.find((m) => !m.paused && !m.ended) || els[0];
  if (!el) return { present: false };
  let adShowing = false;
  try {
    adShowing = !!document.querySelector('.ad-showing');
  } catch {
    // non-DOM stand-ins / unusual documents: no ad marker
  }
  return {
    present: true,
    elementId: identityFor(el),
    elementIndex: els.indexOf(el),
    playing: !el.paused && !el.ended,
    currentTime: el.currentTime || 0,
    duration: el.duration === Infinity ? -1 : Number.isFinite(el.duration) ? el.duration : null,
    volume: el.volume,
    muted: !!el.muted,
    rate: el.playbackRate,
    loop: !!el.loop,
    pip: !!document.pictureInPictureElement,
    adShowing,
    siteButtons: site
      ? { next: siteButtonState(site.next), prev: siteButtonState(site.prev) }
      : null,
  };
}

/** Toggle: any playing -> pause all in this frame; else resume what played. */
export function pageToggle() {
  const els = (() => {
    // root worklist: every open shadow root is another root to search, so
    // media nested inside component-in-component players is reached too
    const found = [];
    const seen = new Set();
    const roots = [document];
    while (roots.length) {
      const root = roots.pop();
      for (const el of root.querySelectorAll('video, audio')) {
        if (!seen.has(el)) {
          seen.add(el);
          if (el.isConnected) found.push(el);
        }
      }
      for (const el of root.querySelectorAll('*')) {
        if (el.shadowRoot && !seen.has(el.shadowRoot)) {
          seen.add(el.shadowRoot);
          roots.push(el.shadowRoot);
        }
      }
    }
    return found;
  })();
  if (!els.length) return { acted: false };
  const playing = els.filter((el) => !el.paused && !el.ended);
  if (playing.length) {
    for (const el of playing) el.pause();
    return { acted: true, state: 'paused' };
  }
  // resume the element most likely to be "the" media: one that actually
  // started before, then any loaded one, then the first available — never a
  // dead element with no sources (readyState 0)
  const paused = els.filter((el) => el.paused && !el.ended);
  const target =
    paused.find((el) => el.currentTime > 0 && el.readyState >= 2) ||
    paused.find((el) => el.readyState >= 2) ||
    paused[0];
  if (!target) return { acted: false };
  const p = target.play();
  if (p && typeof p.catch === 'function') p.catch(() => {});
  return { acted: true, state: 'played' };
}

/**
 * Force-play the primary element — the exclusive-playback primitive, and the
 * resume primitive for Pause all. Unlike pageToggle this never pauses: if
 * something already plays it reports that and leaves it alone. An optional
 * elementId (the frame-local identity a probe reported) resumes exactly the
 * element that was playing before, instead of the best-guess primary.
 */
export function pagePlay({ elementId } = {}) {
  const els = (() => {
    // root worklist: every open shadow root is another root to search, so
    // media nested inside component-in-component players is reached too
    const found = [];
    const seen = new Set();
    const roots = [document];
    while (roots.length) {
      const root = roots.pop();
      for (const el of root.querySelectorAll('video, audio')) {
        if (!seen.has(el)) {
          seen.add(el);
          if (el.isConnected) found.push(el);
        }
      }
      for (const el of root.querySelectorAll('*')) {
        if (el.shadowRoot && !seen.has(el.shadowRoot)) {
          seen.add(el.shadowRoot);
          roots.push(el.shadowRoot);
        }
      }
    }
    return found;
  })();
  if (!els.length) return { acted: false };
  if (els.some((el) => !el.paused && !el.ended)) return { acted: true, state: 'playing' };
  // Resume by identity when the caller knows which element it paused: the
  // probe/ping identity map is frame-local and shared across injections.
  const identities = (globalThis.__mcpMediaElementIds ??= { next: 0, ids: new WeakMap() });
  const wanted =
    typeof elementId === 'number'
      ? els.find((el) => el.paused && !el.ended && identities.ids.get(el) === elementId)
      : null;
  // same resume tiers as pageToggle: an element that actually started, then
  // any loaded one, then the first available — never a dead element
  const paused = els.filter((el) => el.paused && !el.ended);
  const target =
    wanted ??
    (paused.find((el) => el.currentTime > 0 && el.readyState >= 2) ||
      paused.find((el) => el.readyState >= 2) ||
      paused[0]);
  if (!target) return { acted: false };
  const p = target.play();
  if (p && typeof p.catch === 'function') p.catch(() => {});
  return { acted: true, state: 'played' };
}

/** Pause every playing element in this frame. No-op when nothing plays. */
export function pagePause() {
  const els = (() => {
    // root worklist: every open shadow root is another root to search, so
    // media nested inside component-in-component players is reached too
    const found = [];
    const seen = new Set();
    const roots = [document];
    while (roots.length) {
      const root = roots.pop();
      for (const el of root.querySelectorAll('video, audio')) {
        if (!seen.has(el)) {
          seen.add(el);
          if (el.isConnected) found.push(el);
        }
      }
      for (const el of root.querySelectorAll('*')) {
        if (el.shadowRoot && !seen.has(el.shadowRoot)) {
          seen.add(el.shadowRoot);
          roots.push(el.shadowRoot);
        }
      }
    }
    return found;
  })();
  const playing = els.filter((el) => !el.paused && !el.ended);
  for (const el of playing) el.pause();
  return { paused: playing.length };
}

/** Seek the primary element. Clamped; refused on live/unknown-duration media. */
export function pageSeekTo({ time }) {
  const els = (() => {
    // root worklist: every open shadow root is another root to search, so
    // media nested inside component-in-component players is reached too
    const found = [];
    const seen = new Set();
    const roots = [document];
    while (roots.length) {
      const root = roots.pop();
      for (const el of root.querySelectorAll('video, audio')) {
        if (!seen.has(el)) {
          seen.add(el);
          if (el.isConnected) found.push(el);
        }
      }
      for (const el of root.querySelectorAll('*')) {
        if (el.shadowRoot && !seen.has(el.shadowRoot)) {
          seen.add(el.shadowRoot);
          roots.push(el.shadowRoot);
        }
      }
    }
    return found;
  })();
  const el = els.find((m) => !m.paused && !m.ended) || els[0];
  // NaN/null/negative sentinels mean metadata is unavailable; Infinity is LIVE.
  // Zero remains a finite duration and retains the previous unclamped behavior.
  if (!el || !Number.isFinite(el.duration) || el.duration < 0) return { acted: false };
  const max = el.duration > 0 ? el.duration : Infinity;
  try {
    el.currentTime = Math.min(Math.max(0, time), max);
  } catch {
    return { acted: false };
  }
  return { acted: true };
}

export function pageSeekBy({ seconds }) {
  const els = (() => {
    // root worklist: every open shadow root is another root to search, so
    // media nested inside component-in-component players is reached too
    const found = [];
    const seen = new Set();
    const roots = [document];
    while (roots.length) {
      const root = roots.pop();
      for (const el of root.querySelectorAll('video, audio')) {
        if (!seen.has(el)) {
          seen.add(el);
          if (el.isConnected) found.push(el);
        }
      }
      for (const el of root.querySelectorAll('*')) {
        if (el.shadowRoot && !seen.has(el.shadowRoot)) {
          seen.add(el.shadowRoot);
          roots.push(el.shadowRoot);
        }
      }
    }
    return found;
  })();
  const el = els.find((m) => !m.paused && !m.ended) || els[0];
  if (!el || !Number.isFinite(el.duration) || el.duration < 0) return { acted: false };
  const max = el.duration > 0 ? el.duration : Infinity;
  try {
    el.currentTime = Math.min(Math.max(0, el.currentTime + seconds), max);
  } catch {
    return { acted: false };
  }
  return { acted: true };
}

/** Volume of the primary element (0..1). */
export function pageSetVolume({ volume }) {
  const els = (() => {
    // root worklist: every open shadow root is another root to search, so
    // media nested inside component-in-component players is reached too
    const found = [];
    const seen = new Set();
    const roots = [document];
    while (roots.length) {
      const root = roots.pop();
      for (const el of root.querySelectorAll('video, audio')) {
        if (!seen.has(el)) {
          seen.add(el);
          if (el.isConnected) found.push(el);
        }
      }
      for (const el of root.querySelectorAll('*')) {
        if (el.shadowRoot && !seen.has(el.shadowRoot)) {
          seen.add(el.shadowRoot);
          roots.push(el.shadowRoot);
        }
      }
    }
    return found;
  })();
  const el = els.find((m) => !m.paused && !m.ended) || els[0];
  if (!el) return { acted: false };
  el.volume = Math.min(1, Math.max(0, volume));
  return { acted: true, volume: el.volume };
}

/**
 * Mute / unmute the primary element — the NATIVE player mute, distinct from
 * the browser tab mute (chrome.tabs.update). The write fires the standard
 * volumechange event, so a site listening to it follows on its own; sites
 * with a private player model are handled by the site adapters.
 */
export function pageSetMuted({ muted }) {
  const els = (() => {
    // root worklist: every open shadow root is another root to search, so
    // media nested inside component-in-component players is reached too
    const found = [];
    const seen = new Set();
    const roots = [document];
    while (roots.length) {
      const root = roots.pop();
      for (const el of root.querySelectorAll('video, audio')) {
        if (!seen.has(el)) {
          seen.add(el);
          if (el.isConnected) found.push(el);
        }
      }
      for (const el of root.querySelectorAll('*')) {
        if (el.shadowRoot && !seen.has(el.shadowRoot)) {
          seen.add(el.shadowRoot);
          roots.push(el.shadowRoot);
        }
      }
    }
    return found;
  })();
  const el = els.find((m) => !m.paused && !m.ended) || els[0];
  if (!el) return { acted: false };
  el.muted = !!muted;
  return { acted: true, muted: el.muted };
}

/**
 * Loop the primary media element on its track. Ownership is marked in the
 * isolated world so the injected loop guard can tell our loop from one the
 * page set itself (and never clears a page-owned loop).
 */
export function pageSetLoop({ loop } = {}) {
  const els = (() => {
    // root worklist: every open shadow root is another root to search, so
    // media nested inside component-in-component players is reached too
    const found = [];
    const seen = new Set();
    const roots = [document];
    while (roots.length) {
      const root = roots.pop();
      for (const el of root.querySelectorAll('video, audio')) {
        if (!seen.has(el)) {
          seen.add(el);
          if (el.isConnected) found.push(el);
        }
      }
      for (const el of root.querySelectorAll('*')) {
        if (el.shadowRoot && !seen.has(el.shadowRoot)) {
          seen.add(el.shadowRoot);
          roots.push(el.shadowRoot);
        }
      }
    }
    return found;
  })();
  const el = els.find((m) => !m.paused && !m.ended) || els[0];
  if (!el) return { acted: false };
  const next = !!loop;
  try {
    if (next) {
      const prev = globalThis.__mcpLoopElement;
      if (prev && prev !== el) {
        try {
          if (prev.__mcpLoopOwned === true) prev.loop = false;
          delete prev.__mcpLoopOwned;
        } catch {
          // detached/wrapped previous element
        }
      }
      el.loop = true;
      el.__mcpLoopOwned = true;
      globalThis.__mcpLoopElement = el;
    } else {
      el.loop = false;
      delete el.__mcpLoopOwned;
      if (globalThis.__mcpLoopElement === el) globalThis.__mcpLoopElement = null;
    }
  } catch {
    return { acted: false };
  }
  try {
    globalThis.__mcpLoopGuard?.check?.();
  } catch {
    // guard is optional; the popup installs it after enabling
  }
  return { acted: true, loop: !!el.loop };
}

/** Toggle Picture-in-Picture on the primary video. */
export function pagePiP() {
  if (document.pictureInPictureElement) {
    document.exitPictureInPicture().catch(() => {});
    return { acted: true, pip: false };
  }
  const els = (() => {
    // root worklist (video-only variant): every open shadow root is another
    // root to search, so nested component-in-component players are reached
    const found = [];
    const seen = new Set();
    const roots = [document];
    while (roots.length) {
      const root = roots.pop();
      for (const el of root.querySelectorAll('video')) {
        if (!seen.has(el)) {
          seen.add(el);
          if (el.isConnected) found.push(el);
        }
      }
      for (const el of root.querySelectorAll('*')) {
        if (el.shadowRoot && !seen.has(el.shadowRoot)) {
          seen.add(el.shadowRoot);
          roots.push(el.shadowRoot);
        }
      }
    }
    return found;
  })();
  const el = els.find((m) => !m.paused && !m.ended) || els[0];
  if (!el || !el.requestPictureInPicture) return { acted: false };
  el.requestPictureInPicture().catch(() => {});
  return { acted: true, pip: true };
}
