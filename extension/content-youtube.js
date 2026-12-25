// YouTube cleanup content script (www.youtube.com only, document_start).
// Reads the four cleanup switches from storage.local settings, mirrors them as
// attributes on <html> for the static youtube-cleanup.css, and turns /shorts/ID
// links into /watch?v=ID without adding a history entry. Also reacts to
// storage.onChanged so toggling a switch applies without a reload.
//
// Selectors in the stylesheet are based on levelsio/superlevels unhook.js
// (MIT), verified and extended against live YouTube; see README credits.

(() => {
  const ATTRS = [
    ['youtubeHideShorts', 'data-mcp-hide-shorts'],
    ['youtubeHideHome', 'data-mcp-hide-home'],
    ['youtubeHideRelated', 'data-mcp-hide-related'],
    ['youtubeHideEndScreens', 'data-mcp-hide-end-screens'],
  ];

  let hideShorts = false;

  function redirectShorts() {
    if (!hideShorts) return;
    let url;
    try {
      url = new URL(location.href);
    } catch {
      return;
    }
    const match = url.pathname.match(/^\/shorts\/([^/?#]+)\/?$/);
    if (!match) return;
    const target = new URL('/watch', url.origin);
    for (const [key, value] of url.searchParams) target.searchParams.set(key, value);
    target.searchParams.set('v', match[1]);
    const next = target.pathname + target.search + target.hash;
    if (next !== url.pathname + url.search + url.hash) location.replace(next);
  }

  function apply(settings) {
    const src = settings && typeof settings === 'object' ? settings : {};
    hideShorts = src.youtubeHideShorts === true;
    const root = document.documentElement;
    if (root) {
      for (const [key, attr] of ATTRS) root.toggleAttribute(attr, src[key] === true);
    }
    redirectShorts();
  }

  try {
    chrome.storage.local
      .get('settings')
      .then(({ settings }) => apply(settings))
      .catch(() => {});
    chrome.storage.onChanged.addListener((changes, area) => {
      if (area === 'local' && changes.settings) apply(changes.settings.newValue);
    });
  } catch {
    // storage unavailable: all cleanup stays off (the defaults)
  }

  for (const target of [document, window]) {
    target.addEventListener('yt-navigate-start', redirectShorts);
    target.addEventListener('yt-navigate-finish', redirectShorts);
  }
  window.addEventListener('popstate', redirectShorts);
})();
