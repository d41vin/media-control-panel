// Page-level loop guard, injected with chrome.scripting.executeScript when the
// popup turns loop on for a media element. It follows the injected,
// self-removing pattern of lib/manager.js: event-driven listeners plus one
// MutationObserver, no polling, and every listener/observer/global is removed
// as soon as the extension-owned loop is no longer active.
//
// The loop belongs to the track it was turned on for. On YouTube the player
// reuses its <video>, so the URL's `v` parameter identifies the track; on
// other sites the URL identifies it. While `.ad-showing` is present the loop
// is suspended (the ad plays once) and restored when the ad ends. A loop the
// page set itself is never owned or turned off by this guard.
//
// Serialization rules as lib/page.js / lib/manager.js: the export is fully
// self-contained (no imports, no module-scope references).

export function installLoopGuard() {
  const prior = window.__mcpLoopGuard;
  const currentEl = globalThis.__mcpLoopElement;
  if (prior && typeof prior.teardown === 'function' && prior.element === currentEl) {
    prior.check();
    return { guarded: !!window.__mcpLoopGuard };
  }
  if (prior && typeof prior.teardown === 'function') {
    try {
      prior.teardown();
    } catch {
      // a stale guard from another element/session
    }
  }
  const el = currentEl;
  if (!el || el.isConnected === false || el.__mcpLoopOwned !== true) {
    return { guarded: false };
  }

  const trackKey = (href) => {
    try {
      const u = new URL(String(href));
      const host = u.hostname.replace(/^www\./, '');
      const youtube =
        host === 'youtube.com' ||
        host.endsWith('.youtube.com') ||
        host === 'youtube-nocookie.com' ||
        host.endsWith('.youtube-nocookie.com');
      if (youtube) {
        const v = u.searchParams.get('v');
        if (v) return `yt:${v}`;
      }
      return u.href;
    } catch {
      return String(href);
    }
  };
  const initialKey = trackKey(location.href);
  let suspended = false;
  let active = true;
  let observer = null;
  let guard = null;

  const adShowing = () => {
    try {
      return !!document.querySelector('.ad-showing');
    } catch {
      return false;
    }
  };
  const releaseOwnership = () => {
    try {
      delete el.__mcpLoopOwned;
    } catch {
      // wrapped/detached element
    }
    if (globalThis.__mcpLoopElement === el) globalThis.__mcpLoopElement = null;
  };
  const teardown = () => {
    if (!active) return;
    active = false;
    try {
      observer?.disconnect();
    } catch {
      // already disconnected
    }
    observer = null;
    for (const [target, type, fn] of listeners) {
      try {
        target.removeEventListener(type, fn);
      } catch {
        // target went away
      }
    }
    try {
      chrome.runtime.onMessage.removeListener(onMessage);
    } catch {
      // extension context gone / non-extension test page
    }
    if (window.__mcpLoopGuard === guard) {
      try {
        delete window.__mcpLoopGuard;
      } catch {
        window.__mcpLoopGuard = null;
      }
    }
  };
  const check = () => {
    if (!active) return;
    try {
      if (trackKey(location.href) !== initialKey) {
        try {
          if (el.__mcpLoopOwned === true) el.loop = false;
        } catch {
          // element already gone
        }
        releaseOwnership();
        teardown();
        return;
      }
      if (el.isConnected === false || el.__mcpLoopOwned !== true) {
        teardown();
        return;
      }
      if (adShowing()) {
        if (!suspended) {
          suspended = true;
          try {
            if (el.loop) el.loop = false;
          } catch {
            // element already gone
          }
        }
        return;
      }
      if (suspended) {
        suspended = false;
        try {
          if (!el.loop) el.loop = true;
        } catch {
          // element already gone
        }
        return;
      }
      if (!el.loop) {
        // the page itself turned the loop off: stop tracking, never re-set it
        releaseOwnership();
        teardown();
      }
    } catch {
      teardown();
    }
  };
  const onChange = () => check();
  const listeners = [
    [window, 'popstate', onChange],
    [window, 'hashchange', onChange],
    [window, 'yt-navigate-finish', onChange],
    [document, 'yt-navigate-finish', onChange],
    [window, 'yt-page-data-updated', onChange],
    [document, 'yt-page-data-updated', onChange],
  ];
  for (const [target, type, fn] of listeners) target.addEventListener(type, fn);
  try {
    if (window.navigation && typeof window.navigation.addEventListener === 'function') {
      window.navigation.addEventListener('navigate', onChange);
      listeners.push([window.navigation, 'navigate', onChange]);
    }
  } catch {
    // Navigation API unavailable: webNavigation-driven checks still arrive
  }
  const onMessage = (msg) => {
    if (msg && msg.type === 'mcp-loop-check') check();
  };
  try {
    chrome.runtime.onMessage.addListener(onMessage);
  } catch {
    // plain test page without chrome.runtime
  }
  try {
    if (typeof MutationObserver === 'function' && document.documentElement) {
      observer = new MutationObserver(onChange);
      // ad marker class toggles on the player; loop changes reflect the
      // page taking the loop back (we ignore our own suspend/restore writes
      // via the suspended flag in check)
      observer.observe(document.documentElement, {
        attributes: true,
        attributeFilter: ['class', 'loop'],
        subtree: true,
      });
    }
  } catch {
    // no DOM to observe (test stand-in)
  }
  guard = { element: el, check, teardown };
  window.__mcpLoopGuard = guard;
  check();
  return { guarded: active };
}
