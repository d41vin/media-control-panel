# Frame-origin adapter spike (plan 033)

Base: `c58042b`, including plans 022/023/025. Investigated 2026-11-23.

## Outcome: PENDING operator live acceptance

**Runtime remains unchanged.** Trusted frame identity is available from existing
Chrome APIs, so gate 2 is source-feasible. The real embedded-YouTube observation
required by gate 3 was **not executed** under this static-only assignment. This
is not a negative feasibility result: the presence or absence of the current
embedded build's transport controls and private player methods remains unknown.
Selector strings, local stand-ins, top-level YouTube checks, and the official
IFrame Player API documentation do not prove those internals exist in an embed.

No production adapter path is approved until that observation exists. No new
routine test was added that would pretend local DOM fixtures prove live support.

## Source evidence: trusted metadata

| Interface | Browser-supplied fields relevant here | Consequence |
| --- | --- | --- |
| `scripting.executeScript` result (`InjectionResult`) | `frameId`, `documentId`, and injected `result`; no frame URL/origin | Preserve the envelope identity. A URL added to `pageProbe`'s result would be page-derived input, not authority for privileged adapter selection. |
| `webNavigation.getFrame({tabId, frameId, documentId})` | Validates supplied IDs against the document; result includes `url`, `documentId`, lifecycle/frame type, and parent identity | The narrow popup option: join each injection envelope to its document-bound browser URL. Missing/mismatched identity means no subframe adapter, not a top-level-URL fallback. The result has no `origin` field. |
| `webNavigation.onCommitted` details | `tabId`, `frameId`, `documentId`, `url` | The worker already saves subframe `{url, documentId}` records in `frameDocs`. A later implementation can reuse this trusted cache only with current-document validation. |
| `runtime.MessageSender` | `tab`, `frameId`, `documentId`, frame `url`, and `origin` | Trusted sender metadata exists on worker messages. It does not annotate `executeScript` results or reach the popup probe automatically. The current speed-report path validates frame/document identity but deliberately stores the override against the top-level document. |

`frameId` alone survives navigation, so it is insufficient ownership. Do not
trust `location.href`, `document.URL`, iframe `src`, or any other injected result
for this decision. Do not infer origins for `about:`, `blob:`, opaque/sandboxed,
lookalike-host, or otherwise ambiguous documents.

Sources (API shape inspected from the Chrome references and public API type
declarations): [webNavigation](https://developer.chrome.com/docs/extensions/reference/api/webNavigation#method-getFrame),
[scripting InjectionResult/target](https://developer.chrome.com/docs/extensions/reference/api/scripting#type-InjectionResult),
[runtime MessageSender](https://developer.chrome.com/docs/extensions/reference/api/runtime#type-MessageSender),
and [`@types/chrome`](https://github.com/DefinitelyTyped/DefinitelyTyped/blob/master/types/chrome/index.d.ts).
The manifest's minimum Chrome 116 covers the documented Chrome 106 document-ID
interfaces, and `webNavigation` is already declared.

## Current targeting at the base commit

- `popup.js` chooses `adapterFor(tab.url)`. `probeTab` then supplies that one
  adapter's selectors to every media-bearing frame and can retain a capability
  in a non-primary frame. Plan 022's `runAdapter` correctly clicks only its
  recorded capability frame, but the adapter itself is still top-level-selected.
- `execMain`, `readState`, `setMuted`, and `syncSitePlayer` target the primary
  media frame. Top-level adapter selection does not establish that this frame's
  origin is YouTube.
- `background.js` also chooses `adapterFor(topLevelUrl)` and runs its MAIN-world
  player sync with `allFrames:true`. A future frame-origin design must not carry
  this leakage forward.
- Generic media control is already primary-frame-bound, and generic speed
  managers are installed per frame. Speed overrides remain keyed to the tab's
  committed **top-level** document; neither behavior needs a per-frame override
  store.

## Required ownership if the live gate passes

1. Carry `frameId + documentId` separately from media state, resolve the browser
   URL for that exact document, and use the existing exact-host `adapterFor`
   only on that trusted URL. Keep a per-frame adapter association; never inherit
   the top-level adapter into an unrelated frame.
2. Probe only that frame's adapter selectors, retain independently owned
   next/previous capabilities, and execute exactly once in the capability
   frame. Reuse the current popup generation/action guards and revalidate the
   document around navigation/async boundaries. A stale or unresolved document
   disables the action; it is not a license to guess or retry elsewhere.
3. Keep transport capability and primary-media ownership separate. A capability
   outside the primary frame must not authorize a MAIN-world read/write in a
   different primary frame. Private-player operations require the target frame's
   own adapter and feature-detected surface.
4. Leave speed policy top-level-document-scoped. Background player
   synchronization must target only currently matching, eligible YouTube
   documents, never every frame merely because the top URL is YouTube. Generic
   element enforcement and override adoption stay unchanged.
5. Missing controls remain disabled. Missing private methods retain the honest
   element fallback; selectors alone never establish speed/volume/mute sync.

Deterministic offline cases for a resumed implementation: non-YouTube top frame
with a YouTube media frame; top-level YouTube with an unrelated embed;
page-supplied hostile URL; same-frame navigation/document mismatch; capability
outside primary media; multiple YouTube frames without duplicate clicks/sync;
and absent private methods with top-level speed-override ownership unchanged.
These mocks must not make third-party media a routine test dependency.

## Smallest missing observation

When network and consent permit, an operator should open the existing manual
`test/media-page.html` cross-origin YouTube embed in the real unpacked
extension workflow (not add it to offline E2E), then record for **one actual
embedded document**:

1. its injection `frameId + documentId` and the matching `getFrame` result URL;
2. actual eligible/hidden/disabled states of `.ytp-next-button` and
   `.ytp-prev-button` in that same frame; and
3. actual `#movie_player` feature detection for
   `get/setPlaybackRate`, `get/setVolume`, `isMuted`, `mute`, and `unMute`,
   together with the existing adapter read/sync outcomes if present.

That one document-bound observation decides feasibility. If controls or private
APIs are absent/blocked, record the observed negative and preserve disabled or
element-only behavior. If present, implementation still needs the deterministic
ownership/race cases above and separate operator acceptance for real action and
post-action reconciliation. No browser, E2E, harness, live-site, or server suite
was launched for this spike.
