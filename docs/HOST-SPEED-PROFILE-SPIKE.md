# Design spike — explicit opt-in host speed profiles

**Status:** proposal only; not approved or implemented. Written against `c58042b`,
including the plan 025 navigation, installation, revision, and persistence
semantics. A future implementation needs its own reviewed plan. This note does
not add a storage key, collect hosts, change the UI, or change runtime behavior.

## Decision summary

Recommend a narrow, per-exact-hostname feature with three independent layers:

1. a **current-document override** (the existing `speedOverrides` entry, set
   either by an explicit popup command or temporarily adopted from a native
   player), with an explicit user choice always occupying this top slot,
2. an **explicitly saved host profile**, then
3. the existing **global speed**.

A host profile is created only by a confirmation that names both the rate and
the canonical host. Stepping a page/global speed, adopting a native rate,
opening the popup, navigating, and restarting never create or update a profile.
`Forget`, `Clear saved site speeds`, and document reset are separate operations;
none silently performs another.

The no-profile path is a compatibility requirement, not a migration goal: with
no saved valid profiles, policy resolution, native adoption, reset-to-global,
navigation invalidation, fan-out, and stored bytes remain the current behavior.
In particular, startup must not materialize an empty profile store, and the
existence of the settings/enrollment UI must not itself create policy state.

### Current contracts this proposal must preserve

- Global speed is `storage.local` key `speed`. Document overrides are
  `storage.session` key `speedOverrides`, keyed by tab and scoped to the
  committed top-level `documentId`; URL comparison is only the fallback.
- A hard navigation/reload clears the document override. SPA history and hash
  changes retain it. A native report accepted under R5 can create/update/clear
  that override but is never a durable host preference.
- Explicit extension adjustments preserve the current clamp/step behavior;
  native and other off-grid rates are not snapped.
- Reports must match the tab's current revision and reporting frame's committed
  document. Managers reject older installations/applies. The mutation queue
  includes memory mutation plus immutable snapshot persistence; syncs re-read
  live state at execution time.
- Plan 025's per-tab exception remains: global changes do **not** bump `rev`.
  Every replacement top-level document bumps exactly once, even without an
  override; clearing that document's override does not add a second bump.
- Global non-default speed retains the existing all-open-injectable-tab fan-out.
  In the current no-host-profile model, global 1.00× with no overrides means no
  injection or polling. Host profiles must not turn their mere existence into
  all-tab enforcement.

## 1. Enrollment, explicitness, and provenance

### Recommended enrollment transaction

Use a two-step action in the viewed card's existing overflow/popover surface:

1. Choose **Site speed…**. Open an inline editor showing a draft rate and the
   exact canonical hostname. The initial draft may snapshot the currently
   displayed effective rate; it is only a draft, not saved state.
2. Choose **Save 1.50× for example.com** (with the actual draft values). Only
   this confirmation writes the host profile. Cancel, Escape, popup close,
   another ratechange, or navigation before confirmation writes nothing.

Changing the draft does not change the document override. On save, the profile
is a new **explicit profile choice**, regardless of whether the draft happened
to start at a global, commanded, observed, or adopted rate. This is deliberate
user confirmation, not automatic persistence. The save handler must accept only
a finite rate in the supported 0.25×–16.00× range; it must not infer a rate later
from a mutable override or native report.

If a document override exists, saving the profile leaves it in place and the
confirmation says, for example, **Saved for example.com; this page's override
still applies**. Otherwise the newly saved profile becomes the inherited rate
for matching current documents. Saving is idempotent when host and rate are
unchanged; it still may show confirmation but causes no policy rewrite.

### Provenance boundary

| Value | How it can be created | Where it lives | May it create/update a host profile? |
|---|---|---|---|
| Global rate | Existing global speed control | `storage.local.speed` | No |
| Explicit document rate | Existing `mcp-speed-page` command | Existing session override | Only through a separate Save confirmation |
| Adopted document rate | Valid R5 native/page report | Existing session override | Only through a separate Save confirmation; never by the report handler |
| Host profile rate | Confirmed **Site speed…** editor | Proposed local profile store | Yes, exclusively |

Do not persist the `speedOverrides` map under another key and do not copy its
`url`, `documentId`, `at`, tab ID, or frame ID into a profile. The current
override storage shape can remain unchanged: its command/report call sites
provide provenance, while a host record's existence in the dedicated store
proves explicit enrollment. No additional persistent provenance field is needed.

**Alternatives rejected:**

- A global “remember site speeds” switch still causes passive browsing-derived
  retention and makes native site settings indistinguishable from user intent.
- “Save this page override” as a one-click shortcut is too easy to trigger
  without noticing that an adopted/native rate is being retained. The named
  rate + host confirmation makes the privacy and policy transition explicit.
- Automatically saving the last explicit popup command on navigation would
  violate current reload semantics and persist choices the user did not enroll.

## 2. State, precedence, native adoption, reset, and forget

### State definitions

Let `G` be the validated global rate, `H` the valid saved profile for the
committed top-level document's canonical host (absence is different from a
saved 1.00×), and `D` the existing document override. `D` can be **explicit** or
**adopted**, but both kinds occupy the same precedence slot and remain
session/document-scoped.

```text
B = H if a valid profile exists for the committed top-level host, otherwise G
E = D if a document override exists, otherwise B
```

`B` is the inherited baseline and `E` is the effective policy. Presence, not
numeric difference, determines the layer. Thus an explicit `D` equal to today's
`H` or `G` still pins the document against later profile/global changes until
reset, native adoption clears it, navigation clears it, or the tab closes.

### Precedence truth table

| Case | Document override `D` | Saved matching `H` | Global `G` | Baseline `B` | Effective `E` | Display meaning |
|---|---|---|---|---|---|---|
| P0 | absent | absent | 1.25 | 1.25 | 1.25 | Global/inheriting |
| P1 | absent | 1.75 | 1.25 | 1.75 | 1.75 | Saved site speed |
| P2 | explicit 2.00 | absent | 1.25 | 1.25 | 2.00 | Page override; survives global changes for this document |
| P3 | explicit 2.00 | 1.75 | 1.25 | 1.75 | 2.00 | Page override outranks both inherited layers |
| P4 | adopted 1.10 | absent | 1.25 | 1.25 | 1.10 | Page override adopted for this document only |
| P5 | adopted 1.10 | 1.75 | 1.25 | 1.75 | 1.10 | Native/page choice respected; saved profile unchanged |
| P6 | explicit 1.75 | 1.75 | 1.25 | 1.75 | 1.75 | Override still exists and pins future `H`/`G` changes |
| P7 | absent | 1.00 | 2.00 | 1.00 | 1.00 | Saved 1.00× is a real profile and outranks global |
| P8 | absent | absent | 1.00 | 1.00 | observed element rate when no manager/policy exists | Current website-set display remains truthful |

P8 does not invent an override merely to explain a website-set rate. It is the
current no-policy display rule, not a fourth persistent precedence layer.

### Valid native report transitions

These transitions apply only after current revision and frame-document
validation. Player-settling writes, own echoes, detached elements, stale
reports, and older applies follow the existing manager rules and cause none of
these transitions.

| Starting state | Accepted native rate `N` | Mutation | Result | Host/global writes | Revision |
|---|---|---|---|---|---|
| Any `D` or no `D` | `N` differs from current `B` | Create/replace `D` as adopted rate `N` | `E=N`; it outranks `H` and `G` for this document | None | Bump once when `D` is set/replaced, as today |
| Explicit/adopted `D` exists | `N` equals current `B` | Remove `D` | Resume `H` if present, else `G` | None | Bump once for the clear |
| No `D`; page already matches `B` | `N=B` | None; manager already treats it as expected | Continue inheriting | None | None |
| No policy manager is installed | Any website-set `N` | None | Existing observed-rate display only | None | None |

“Equals” uses the current speed-policy `near` comparison, not a new tolerance.
When `H` exists, `B=H`: a native change to the global rate but away from `H`
creates an adopted override at `G`; it must **not** delete the host profile or
resume global inheritance. Without `H`, this table reduces exactly to current
R5 behavior at `G`.

### Independent commands and reset semantics

| Action | Document override | Saved host profile | Global | Effective result on this document | Revision/fan-out |
|---|---|---|---|---|---|
| Existing page reset, no `H` | Remove `D` if present | None | Unchanged | `G`, including paused media; current “Reset to global” behavior | Current override-clear bump and disconnect/apply rules |
| Existing page reset with `H` | Remove `D` if present | **Keep** | Unchanged | `H`, including paused media | Same override-clear bump; label must say “Use saved site speed” rather than claiming global |
| Save/update `H` | Keep `D` | Explicitly upsert confirmed rate | Unchanged | `D` if present; otherwise new `H` | No `rev` bump; resolve matching tabs through ordered sync |
| Forget `H` | Keep `D` | Delete only this host | Unchanged | `D` if present; otherwise `G` | No `rev` bump; resolve affected/managed tabs |
| Clear saved site speeds | Keep every `D` | Delete every profile and remove the profile key | Unchanged | Per tab, `D` if present; otherwise `G` | No `rev` bumps; resolve previously matching/managed tabs |
| Change/reset global | Keep every `D` | Keep every `H` | Set new `G` (reset means 1.00×) | `D`, else `H`, else new `G` | No `rev` bump; current ordered global fan-out |

No reset cascades downward or upward. In particular, Forget does not manufacture
a document override to hold the old rate, page reset does not forget a host, and
Clear saved site speeds is not a global or page reset. If no `D` exists, page
reset remains the current no-op except for any existing command/apply behavior;
it must not delete `H`.

For explicit fresh page commands and reset, preserve `adoptForeign:false` so the
command reaches paused media and stale foreign rates cannot revive. Initial or
subsequent application of an inherited host profile is a plain sync with
`adoptForeign:true`: a settled native choice may become `D` and outrank that
profile, exactly as R5 requires.

## 3. Lifetime: navigation, tabs, restarts, redirects, and deletion

| Event | Current-document `D` | Saved profile `H` | Matching/effective behavior |
|---|---|---|---|
| Popup close/reopen | Kept in session, as today | Kept | Re-read committed document identity and stores; no enrollment from opening |
| Full committed navigation, same host | Cleared | Kept | New document uses its matching `H`, else `G`; one navigation `rev` bump |
| Hard reload, same URL/host | Cleared because `documentId` changes | Kept | Same as full navigation; an old explicit or adopted rate never becomes a profile |
| Committed cross-host navigation | Cleared | Old and new host records both kept, independently | New committed host determines `B`; old host is not consulted |
| SPA `pushState`/`replaceState` | Kept | Kept | Same document keeps `D`; same host necessarily supplies the same `H`; re-sync as R3 |
| Hash/reference-fragment change | Kept | Kept | No override clear, no profile lookup escalation, no new save |
| Media source swap in same document | Kept | Kept | Existing default-rate stamping and settling rules retain policy |
| HTTP redirect chain | Old document override cleared on replacement commit | Only previously saved records remain | Only a committed top-level URL can match; intermediate redirect hosts are neither saved nor applied |
| Same tab reused for another site | Cleared on commit | Kept | Tab ID is irrelevant to profiles; resolve the new host |
| Tab close | Removed with current tab session state | Kept | Closing a tab is not Forget |
| Service-worker restart | Restored from session if its document remains current | Reloaded from local storage | `ensureSpeedState` must load all policy before any decision; preserve revisions and re-sync idempotently |
| Browser/profile restart | Gone with `storage.session` | Restored from `storage.local` for that browser profile | Restored/open documents use `H`, else `G`; no old `D` is resurrected |
| Forget/Clear all | Unchanged | Deleted as requested | Re-resolve immediately; deletion does not wait for navigation/restart |
| Extension storage failure on load | Current global/override behavior remains | Fail closed: apply no unavailable profiles | Do not write defaults over unreadable data; retry on a later worker start |

Profiles belong to the extension installation in the current browser profile,
not to a tab, session, Chrome account, or device-wide store. They survive worker
and browser restarts until explicit deletion or browser/extension data removal.
There is no cross-browser-profile or cross-device propagation.

A profile may be saved only against the current committed top-level document,
not a pending `tabs.onUpdated` URL. A slow Save confirmation carries the original
`tabId`, `documentId`, canonical host, and draft rate; at execution time the
worker revalidates that document identity. If it changed, reject the save with
“Page changed; reopen Site speed” rather than attaching the old choice to a new
document. The already-confirmed Forget/Clear-all operations, by contrast, act on
stored host keys and do not require the original tab to remain open.

## 4. Host matching and exclusions

### Recommended canonicalization

For both enrollment and lookup:

1. Parse the committed top-level URL with the platform WHATWG `URL` parser.
2. Accept only `http:` and `https:`.
3. Take `URL.hostname`, which supplies lowercasing, IDNA/ASCII canonicalization,
   and IP parsing; never split the URL manually.
4. For a non-IP DNS name, remove one terminal root dot if the parser left it, so
   `example.com.` and `example.com` have the same DNS identity. Keep the parser's
   canonical IP form unchanged.
5. Use that one ASCII hostname string as both key and exact comparison. Reject an
   empty or non-canonical result rather than guessing.

The same helper must validate loaded keys. Do not use registrable-domain/public
suffix logic, suffix matching, `.origin`, `.host`, URL strings, path prefixes, or
manually written Unicode/Punycode conversion. Display the same canonical ASCII
key in the confirmation and management UI; this avoids showing a Unicode name
that differs from the stored identity.

### Matching matrix

| URL/context | Result |
|---|---|
| `https://Example.COM/path?q=1#v` | Key `example.com`; path, credentials, query, and fragment are not retained |
| `https://example.com` vs `http://example.com` | Same profile; scheme is not part of a host key |
| `https://example.com:443` vs `https://example.com:8443` | Same profile; port is not retained |
| `https://example.com` vs `https://www.example.com` | Different profiles; no parent/subdomain inheritance |
| `https://a.example.com` vs `https://b.example.com` | Different profiles |
| `https://example.com.` | Canonical DNS key `example.com` |
| `https://bücher.example` | Store the `URL.hostname` ASCII/Punycode form; display that exact form |
| `http://localhost:3000`, `http://127.0.0.1:8080`, `http://[::1]:8080` | Eligible exact host keys `localhost`, canonical IPv4, and canonical bracketed IPv6 respectively; ports are shared |
| Media in `https://iframe.example` embedded by `https://top.example` | Only `top.example` can match; iframe host is never enrolled or independently persisted |
| `file:`, `ftp:`, `chrome:`, `chrome-extension:`, `data:`, `blob:`, `about:`, and other non-HTTP(S) URLs | Ineligible; no profile key, Save action, or fallback to an embedded/origin-like string |
| Uninjectable HTTP(S) document | A saved profile may remain stored, but no false “applied” state; normal scripting restrictions still govern enforcement |

**Tradeoff:** sharing a profile across HTTP/HTTPS and ports is understandable and
minimizes retained identity data, but distinct apps on one host/port can share a
choice unexpectedly. Scheme+port keys would isolate those apps at the cost of
more variants, more UI explanation, and more stored browsing detail. Exact host
is the recommended narrow rule. Registrable-domain matching is rejected because
`example.com` would unexpectedly control unrelated subdomains and public-suffix
edge cases; per-frame persistence is rejected because embeds would leak third
party browsing relationships and conflict with the top-level override owner.

## 5. Privacy, storage shape, retention, and malformed data

### Proposed future local-only representation

This is a schema proposal, **not a key added by this spike**:

```text
storage.local.speedHostProfiles = {
  version: 1,
  profiles: {
    "example.com": 1.5,
    "xn--bcher-kva.example": 1.1
  }
}
```

The map values are rates only. A valid rate is a JavaScript number, finite and
within 0.25–16.00 inclusive; off-grid values are allowed. Do not store host
titles, full URLs, schemes, ports, timestamps, visit counts, last-used data,
provenance labels, tab/document/frame IDs, or settings derived from native
reports. Do not mirror the key into `storage.sync`, settings, session storage,
logs, telemetry, favicon requests, or any network request. Hashing is not a
useful alternative: lookup would still be deterministic and small host lists are
readily enumerable, while plaintext makes user inspection and deletion honest.

If no valid profiles remain, remove `speedHostProfiles` rather than retaining
`{version:1, profiles:{}}`. Profile writes use detached snapshots and the same
mutation serialization as other speed policy writes. A failed Save/Forget/Clear
write must leave the prior cache/state in force and show an error; never show
“Saved” or “Forgotten” merely because an in-memory mutation occurred.

### Retention and disclosure

Retention is indefinite but explicit: until Forget, Clear saved site speeds,
extension-data removal, or uninstall handling by the browser. There is no
last-used sweeper because it would add visit metadata and unexpected deletion.
The settings/storage disclosure must say:

> Saved site speeds store each exact hostname and chosen rate on this device
> until you forget them or clear all. They are not synced or sent anywhere.

The existing “Settings are stored on this device only” footer remains true but
is not sufficient by itself to disclose browsing-derived hostname retention.
The management surface lists exactly the saved canonical hosts and rates, each
with Forget, plus one Clear saved site speeds action with confirmation. It does
not list recently visited hosts or offer enrollment from browsing history.

The threat tradeoff is real: plaintext profiles can reveal sensitive interests
to someone with local extension-storage/profile access or someone viewing the
management UI. Exact-host enrollment minimizes breadth but does not make the
data anonymous. Incognito/browser-profile handling must follow Chrome's actual
extension storage isolation; no implementation should promise deletion by
ordinary history/cache clearing unless a real browser test establishes it.

### Validation, versioning, and cleanup

| Stored condition | Load/application behavior | Cleanup and permitted actions |
|---|---|---|
| Key absent | Empty profile set; exact legacy policy path | No write, migration marker, or empty-object creation |
| Valid v1 with valid entries | Apply only exact canonical host/rate entries | Preserve until explicit mutation; unknown extra fields are not used |
| Valid v1 container with some malformed entries | Ignore invalid entries, apply valid subset | In one serialized repair, drop non-canonical keys, invalid rate types/ranges, and unused fields; remove key if no valid entries remain |
| v1 with malformed top-level/container shape | Apply no profiles | Remove the corrupt v1 key once; preserve unrelated `speed` and settings |
| Numeric unknown future version | Fail closed; apply no profiles and do not reinterpret as v1 | Leave bytes untouched to avoid downgrade data loss; refuse Save/Update with a clear unsupported-version message. Clear all must still remove the whole key |
| Missing/non-numeric/invalid version | Treat as malformed, never as current | Remove the invalid key once; do not synthesize a profile |
| Storage read unavailable | Fail closed for profiles only | No destructive cleanup; retry later; current global/document behavior continues |

A non-canonical key is dropped rather than silently rewritten and merged with an
existing canonical key. Internal profile maps should use own-property access or
a null-prototype map so names such as `__proto__` cannot alter lookup behavior.
Future schema migrations must be separately reviewed, validate before replacing
the whole object, and may never manufacture profiles from `speed` or
`speedOverrides`. Clear all removes the key for valid, malformed, and unknown
version data alike.

## 6. Plan 025 revisions, queues, managed tabs, and global changes

### Mutation and invalidation ownership

| Event | Owner and persistence | Tab `rev` requirement |
|---|---|---|
| Explicit page command / accepted native adoption / reset | Existing speed mutation queue; update `speedOverrides` and `speedRevs` with immutable snapshots | Existing set/clear bump exactly once |
| Replacement top-level committed document | Existing navigation mutation, including committed/frame records and any override deletion | Exactly one document invalidation, with or without `D`; no extra profile lookup bump |
| Same-document history/hash | Existing re-sync; no override/profile mutation | None |
| Global speed change | Existing local write + ordered fan-out, re-read live state | **None**; preserve plan 025's deliberate exception |
| Save/update/Forget/Clear profile | Same mutation queue owns profile cache plus local snapshot; fan-out starts only after mutation persistence settles | **None** unless an independent document override operation also occurs; profile inheritance is analogous to global inheritance |
| Worker restart/startup reconciliation | Load global, overrides, profiles, revisions, documents, and managed set through `ensureSpeedState` | No artificial bump; continue monotonic recovery |

Profile commands and native reports therefore form one ordered mutation history.
A current native report serialized after a profile change may create an adopted
`D` and outrank the new profile; a stale pre-navigation report still fails both
revision and frame-document checks. Profile syncs and global syncs re-read
`D`/`H`/`G` at execution time, and every manager installation/apply carries the
then-current tab `rev`. A profile-only change must never be “fixed” with a new
global or per-tab revision scheme.

### Fan-out and manager lifetime

Use two scopes rather than broadening the existing global fan-out:

- **Global scope:** when `G≠1.00×`, retain the current coverage of every open,
  injectable tab plus managed tabs. `D` and `H` still win during resolution;
  global changes update only pages that actually inherit `G`.
- **Local scope:** at `G=1.00×`, a tab needs host/profile evaluation when its
  committed top-level host has a profile, when it has `D`, or when it is already
  managed and may need teardown. Save/Forget targets current tabs matching the
  changed key plus managed tabs. Clear all targets tabs matching the old key set
  plus managed tabs. Startup/navigation evaluates current committed URLs, not a
  persisted history.

A profile at 1.00× while global is also 1.00× needs no manager merely to hold a
number. A document override continues to require enforcement even when its
numeric rate is 1.00×, as today. A saved 1.00× profile with global 2.00× does
require enforcement because it pins the effective inherited rate to 1.00×.
The presence of unrelated profiles must never inject managers into nonmatching
hosts, wake polling, or make factory-default nonmatching tabs part of a fan-out.

`speedManaged` remains session/tab bookkeeping, not profile membership. When no
policy remains for a previously managed tab, send disconnect and restore the
site defaults under current teardown rules. When reset reveals `H`, keep/reapply
the manager at `H` instead of disconnecting prematurely. For an inherited host
profile, use the existing plain/adopt-foreign sync path; for explicit page
commands/reset retain `adoptForeign:false`.

## 7. UI model and honest state labels

Recommended minimal additions if a separate implementation is approved:

- Add **Site speed…** to the card overflow menu only for an eligible committed
  HTTP(S) top-level document. It opens the inline editor described in group 1;
  use text, the existing 8 px grid, one popover at a time, native focus/Escape
  behavior, and no new icon vocabulary.
- With no `D`, show inherited `H` as **Site speed 1.75×** and a tooltip such as
  **Saved for example.com — global is 1.25×**. Do not use the page-override
  accent/dotted underline for inheritance. With `D`, retain **Page override**
  presentation and expose both the baseline and global in its tooltip.
- When `D` and `H` both exist, the reset button says **Use saved site speed**;
  without `H`, it remains **Reset to global**. Forget is in the Site speed
  editor, not overloaded onto reset.
- The editor always shows Save/Update and, when a profile exists, Forget. Save
  and Forget confirmations use an accessible status/live region and tell the
  truth about a still-active `D`. Unsupported hosts disable/hide enrollment with
  an explanation rather than a lying button.
- Add one settings row **Saved site speeds** with a count and Manage action.
  Manage lists canonical host + rate + Forget, provides Clear saved site speeds,
  and includes the retention/no-sync disclosure. Zero profiles shows zero and no
  host placeholders. No always-on enrollment toggle is needed.
- A storage failure or navigation-stale confirmation gets visible error text;
  closing the popup never optimistically leaves a saved badge behind.

Alternatives such as a new per-card save icon, an automatic “remember” checkbox,
or a settings-only host/rate table are rejected: the first adds unexplained icon
meaning, the second creates passive persistence, and the third encourages
hand-typed host history without a clear document/enrollment relationship.

## 8. Rollout compatibility and explicit non-goals

A future first rollout must have a legacy fast path when no valid profiles are
loaded. In that state:

- `effectiveRate` remains `D ? D.rate : G`; `B=G` for native adoption;
- reset remains reset-to-global; override equality and persistence bytes remain
  unchanged;
- `enforcementNeeded`, target selection, manager installation, navigation revs,
  and disconnect behavior remain current;
- no cleanup write occurs for an absent key, no hosts are enumerated for an
  enrollment suggestion, and no profile is inferred from existing settings;
- upgrading, downgrading, opening the popup, changing global/page rates, native
  adoption, reload, and browser restart produce no host records by themselves.

Visual enrollment/manage controls are the only intentional UI additions in a
future feature build; “unchanged” here means policy effects and persistent/user
data, not a claim that an implemented enrollment button is invisible.

This proposal excludes automatic adoption, registrable-domain and wildcard
profiles, per-port/scheme variants, subframe/origin persistence, per-path rules,
URL synchronization, cloud sync/export, host recommendations, import from
history, profile expiry, hidden feature flags, and migration of current document
overrides. It does not broaden host permissions or add a content script.

## 9. Implementation-ready verification matrix

These are acceptance requirements for a future implementation, not claims that
browser/server suites ran for this documentation spike. **Unit** means pure
canonicalization/validation/resolution tests; **Mock** means the deterministic
background/storage/manager harness; **Browser** means the existing real speed
suite extended only under a later approved plan; **Manual** means real popup and
storage inspection. Every case starts by asserting global, override, revision,
and managed-tab fixtures explicitly rather than relying on test order.

### Policy, provenance, commands, and races

| ID | Level | Setup and action | Required observable result |
|---|---|---|---|
| V01 | Unit/Mock | No profile key; `D` absent/present; exercise global/native/reset/navigation matrix | Byte-for-byte legacy policy decisions and override/global storage bytes; no host key/write; identical rev and fan-out transitions |
| V02 | Unit | `D` absent, `H=1.75`, `G=1.25` | `B=E=1.75`; saved 1.00× is likewise distinguished from absence |
| V03 | Unit | Explicit `D=2`, `H=1.75`, `G=1.25` | `E=2`; both global and profile changes leave `D` in force |
| V04 | Unit | Adopted `D=1.10`, `H=1.75`, `G=1.25` | `E=1.10`; `H` and `G` remain unchanged |
| V05 | Unit | `D=H` initially; then change `H` and `G` | Existing `D` remains pinned; layer presence is not inferred from numeric inequality |
| V06 | Mock | Valid current report at `N≠B`, with `H` present | Adopted session `D=N`; `H` unchanged; exactly one set/update rev; no local profile write |
| V07 | Mock | Existing explicit and adopted `D`; valid report at `N=B=H` | `D` removed once, result `H`, one clear rev; `H` unchanged |
| V08 | Mock | `H=1.75`, `G=1.25`; native report at 1.25 | Adopted `D=1.25`, not global inheritance; profile remains 1.75 |
| V09 | Mock/Browser | No `H`; native report at `G` | Current R5 resume-global behavior and revision semantics unchanged |
| V10 | Mock | Stale rev, replaced frame/document, settling write, own echo, detached-element write | No `D` mutation and, especially, no profile write; valid replacement-frame control still adopts |
| V11 | Unit/Manual | Open Site speed editor then Cancel/Escape/close/navigate without Save | No profile key/rate mutation and no policy fan-out |
| V12 | Mock/Manual | Confirm named host/rate Save | Exactly one validated explicit profile upsert; feedback names host/rate; no `D` or `G` write |
| V13 | Mock | Save while `D` exists | `H` saved but `E=D`; no implicit reset; confirmation discloses active override |
| V14 | Mock | Save profile with no `D`, including a draft derived from an observed/native rate | Only confirmation writes `H`; report/stepper handlers alone never do |
| V15 | Mock/Browser | Reset `D` with no `H`, on playing and paused media | Current reset-to-global and `adoptForeign:false` behavior; no host deletion |
| V16 | Mock/Browser | Reset `D` with `H` | Result `H`, paused media reached, profile retained, exactly one override-clear rev |
| V17 | Mock | Forget with `D`; Forget without `D` | First retains `E=D`; second resolves to `G`; neither writes `D`/`G` nor bumps rev |
| V18 | Mock | Clear all with multiple tabs, some with `D` | Profile key removed; all `D` and `G` retained; non-overridden matching tabs resolve to `G` |
| V19 | Mock/Browser | Change/reset global under all four `D`/`H` presence combinations | `D` wins, then unchanged `H`, then new `G`; no tab rev bump |
| V20 | Mock | Hold an older profile/global/override storage write and complete a newer one first | Newest immutable snapshot wins in memory and storage after restart; no stale resurrection |
| V21 | Mock | Queue native report, Save/Forget, reset, and global change in different deterministic orders | Results follow serialized mutation order; sync reads live `D/H/G`; no deadlock between mutation and sync queues |
| V22 | Mock | Delay older manager installation/apply across profile Save/Forget | Older rev rejected; same-rev profile applies cannot land out of order because live-state sync queue serializes them |
| V23 | Mock | Save/Forget with local storage set/remove failure | Prior profile state remains authoritative, no success toast, no partial rate application; retry uses valid current state |

### Lifecycle, host matching, and fan-out

| ID | Level | Setup and action | Required observable result |
|---|---|---|---|
| V24 | Mock/Browser | `D` and `H` on same host; hard reload/same-URL committed navigation | `D` gone, `H` survives and applies, exactly one navigation rev; pre-navigation report rejected |
| V25 | Mock/Browser | Full navigation same host without `D`; then cross-host navigation | One rev per replacement document; correct new `H`/global each time; old override never follows |
| V26 | Mock/Browser | SPA history, replaceState, and hash changes with `D` and `H` | Same `D` retained, same `H` retained, no rev bump, R3 re-sync reaches new media |
| V27 | Browser | Source swap and player initialization under `H` | Existing stamping/settling behavior applies `H`; initialization does not create `D` or update `H` |
| V28 | Mock/Browser | Redirect through unsaved intermediate host to saved final host | Intermediate never gets a record/enforcement; final committed host matches and applies |
| V29 | Mock | Reuse tab across hosts, then close it | Override cleanup remains document/tab-scoped; profiles remain independent of tab ID and close |
| V30 | Mock/real worker | Worker dies/restarts with global, `D`, `H`, revisions, committed docs, managed tabs | Startup gate loads all before apply; session `D` survives only if current, `H` reloads, managers reconcile idempotently |
| V31 | Browser/Manual | Browser restart with saved `H` and previous explicit/adopted `D` | `H` and `G` survive; session `D` does not; no old override migrates into profile storage |
| V32 | Unit | Case, trailing root dot, path/query/fragment/credentials variants | One canonical `example.com` record; no extra URL components retained |
| V33 | Unit | Parent, `www`, sibling subdomains, unrelated suffix lookalikes | Exact-match only; no registrable-domain or suffix leakage |
| V34 | Unit/Manual | IDN input and malformed/noncanonical stored IDN keys | Parser-produced ASCII key round-trips; display matches stored key; malformed key dropped, never guessed/merged |
| V35 | Unit | HTTP vs HTTPS and default/nondefault ports | Same exact-host profile in each; stored key contains neither scheme nor port |
| V36 | Unit | `localhost`, IPv4 canonical equivalents, IPv6 canonical forms | Eligible exact keys with documented canonical IP handling; different IP/localhost keys do not collapse |
| V37 | Mock/Browser | Top host and iframe host have different saved profiles | Only top host determines policy; current reporting-frame provenance still validates; no iframe profile persistence |
| V38 | Unit/Manual | `file:`, `blob:`, `data:`, `chrome:`, extension, FTP, about URLs | No key/Save path or fallback host extraction; current non-host speed capabilities are otherwise unchanged |
| V39 | Mock/Browser | `G=1`, one saved non-default `H`, several open nonmatching tabs | Matching tab managed; unrelated tabs receive no injection/polling; managed stale tabs disconnect correctly |
| V40 | Mock/Browser | `H=1`, `G=1`; then global becomes 2 | Initially no manager solely for `H`; after global change matching tab enforces saved 1 while ordinary inheriting tabs use 2 |
| V41 | Mock | Forget/Clear/reset removes final applicable policy from a managed tab | Disconnect/restoration reaches all relevant managed tabs; no ghost manager/adoption remains |
| V42 | Mock | Save on old document, commit new document before confirmation executes | Stale confirmation rejected; neither old nor new host silently enrolled |

### Privacy, malformed storage, UI, and non-goals

| ID | Level | Setup and action | Required observable result |
|---|---|---|---|
| V43 | Unit/Mock | Absent key, valid v1, and empty v1 map startup | Absent key causes no write; valid entries load; empty map removes key without affecting `speed`/overrides |
| V44 | Unit/Mock | Mixed valid/invalid v1 keys, rate strings, NaN-like values, out-of-range rates, noncanonical keys, extra fields | Only valid exact entries apply; deterministic repair persists valid subset or removes key; no clamping of corrupt values into choices |
| V45 | Unit/Mock | Malformed v1 container; missing/string version | No profiles apply; invalid key removed once; unrelated local/session data untouched |
| V46 | Unit/Mock | Unknown future numeric version | Fail closed without rewrite; Save refuses honestly; Clear all still deletes data; later supported reader can recover untouched bytes |
| V47 | Mock | `__proto__`/special property names and duplicate canonical candidates | No prototype-driven match or silent merge; invalid entries dropped safely |
| V48 | Mock | Storage read failure during startup and cleanup | No destructive write or fabricated defaults; profiles fail closed while current global/override policy remains usable |
| V49 | Manual/storage inspection | Save several profiles, restart, Forget one, Clear all | Only exact host+rate exist locally; retention matches disclosure; final Clear removes key including malformed/unknown variants |
| V50 | Static/network inspection | Exercise every speed command, native report, navigation, Save, Forget, Clear | No `storage.sync`, telemetry, host-history import, remote endpoint, new favicon/image request, or additional permission |
| V51 | Manual/a11y | Traverse Site speed editor and Manage by keyboard/screen reader | Named host/rate, truthful inherited/override/reset labels, focus/Escape/inert behavior, confirmations/errors announced; no icon-only meaning |
| V52 | Manual/privacy | Inspect Manage with zero/sensitive/IDN hosts | Zero lists nothing; otherwise exact canonical saved entries only; disclosure visible; no visited-host suggestions or history |
| V53 | Unit/Mock | Repeated page/global steps, native adoption, reload, restart, popup open without Save | Zero host writes in every path; current overrides never persisted as profiles |
| V54 | Mock/Static | Review target/permission/schema diff for the future implementation | No all-tab host fan-out at global default, no subframe/domain/path/port persistence, no sync, no extra host permissions, no persistent content script |

## 10. Recommendation

Proceed only if the product accepts indefinite, user-visible plaintext hostname
retention in exchange for stable per-site habits. The exact-host, confirmed-save
model is the smallest version that preserves current defaults and native-choice
semantics. If that privacy tradeoff is not acceptable, retain the current
session-only design rather than weakening enrollment, broadening domain matches,
or silently persisting native/adopted/document choices.
