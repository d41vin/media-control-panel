// Offscreen audio document for tab volume boost and song identification.
// Created on demand by the background worker; lives only while a boost or an
// identification is active.
//
// Boost: one AudioContext, one chain per boosted tab:
//
//   tabCapture MediaStream -> MediaStreamAudioSourceNode -> GainNode (1.0–6.0)
//     -> DynamicsCompressorNode (soft limiter) -> AudioContext.destination
//
// Capture redirects the tab's audio into this graph — the tab itself goes
// quiet and its sound reaches the speakers only through the gain chain, at
// unity when boost is 100 % (which is why no pipeline is ever created at
// 100 %) and amplified above that. Boost processing stays on-device: nothing
// is recorded or sent anywhere.
//
// Identification (see the tap section at the bottom): a short PCM buffer is
// held in memory only, and just the Shazam fingerprint derived from it is
// sent to the identification service the user asked for.
//
// Gain changes adjust the existing GainNode (setTargetAtTime for a smooth,
// click-free ramp) and never restart the capture. Resetting to 100 % stops
// the stream's tracks and disconnects the chain; when the last boost goes,
// the AudioContext is closed and the document reports idle so the background
// can tear the document down.
//
// Cancellation: every start carries the worker's request id. A stop for a
// tab whose getUserMedia() is still in flight marks that request cancelled,
// so when the stream eventually resolves its tracks are stopped immediately
// and no graph is built — no orphaned capture, no leaked audio, no lingering
// recording indicator, no result that could resurrect a stopped boost.

const chains = new Map(); // tabId -> { reqId, stream, source, gain, limiter, onEnded }
const starting = new Map(); // tabId -> { reqId, cancelled } — startup reservation
let ctx = null;
// Detach a closing context immediately, but make the next acquisition wait for
// its close. A new reservation can therefore never acquire a dying context.
let ctxClose = Promise.resolve();

async function getCtx() {
  await ctxClose;
  if (!ctx) ctx = new AudioContext();
  if (ctx.state === 'suspended') await ctx.resume().catch(() => {});
  return ctx;
}

function send(msg) {
  try {
    const p = chrome.runtime.sendMessage(msg);
    if (p && typeof p.catch === 'function') p.catch(() => {});
  } catch {
    // extension context going away; nothing to report to
  }
}

// The 100-600 % range (a 1-6 multiplier) is owned by lib/speed.js
// (BOOST_MIN/BOOST_MAX) — this plain script cannot import it; keep in sync.
function gainMultiplier(pct) {
  const n = Number(pct);
  if (!Number.isFinite(n)) return 1;
  return Math.min(6, Math.max(1, n / 100));
}

function stopTracks(stream) {
  for (const track of stream.getTracks()) track.stop();
}

async function start(msg) {
  // boost wins: a surviving identification tap for this tab releases first
  if (taps.has(msg.tabId) || tapStarting.has(msg.tabId)) await stopIdentify(msg.tabId);
  const existing = chains.get(msg.tabId);
  if (existing) {
    // one pipeline per tab: reuse atomically transfers ownership BEFORE the
    // worker can send the new request's reset. The stream/graph stay put.
    existing.reqId = msg.reqId;
    if (typeof msg.muted === 'boolean') existing.tabMuted = msg.muted;
    setGain(existing, msg.gain);
    send({ type: 'mcp-boost-result', tabId: msg.tabId, ok: true, gain: msg.gain, reqId: msg.reqId });
    return;
  }
  if (starting.has(msg.tabId)) {
    // supersede the older attempt: its stream, if it ever resolves, is
    // dropped on the cancellation check below
    starting.get(msg.tabId).cancelled = true;
  }
  const req = { reqId: msg.reqId, cancelled: false };
  starting.set(msg.tabId, req);
  // true when this request is no longer the tab's live attempt
  const stale = () => req.cancelled || starting.get(msg.tabId) !== req;

  // consume the worker's one-time streamId — the documented flow for turning
  // tabCapture.getMediaStreamId output into a real MediaStream
  let stream;
  try {
    stream = await navigator.mediaDevices.getUserMedia({
      audio: { mandatory: { chromeMediaSource: 'tab', chromeMediaSourceId: msg.streamId } },
    });
  } catch (e) {
    if (starting.get(msg.tabId) === req) starting.delete(msg.tabId);
    void maybeCloseCtx();
    if (!req.cancelled) {
      send({
        type: 'mcp-boost-result',
        tabId: msg.tabId,
        ok: false,
        error: String(e?.message ?? e),
        reqId: msg.reqId,
      });
    }
    return;
  }

  if (stale()) {
    // cancelled while getUserMedia() was in flight: release the capture
    // immediately and establish nothing
    stopTracks(stream);
    if (starting.get(msg.tabId) === req) starting.delete(msg.tabId);
    void maybeCloseCtx();
    return;
  }

  const nodes = []; // every node built for this attempt, for failure cleanup
  try {
    const context = await getCtx();
    // ownership after AudioContext initialization: a stop that arrived while
    // the context was starting must win
    if (stale()) {
      stopTracks(stream);
      if (starting.get(msg.tabId) === req) starting.delete(msg.tabId);
      void maybeCloseCtx();
      return;
    }
    const source = context.createMediaStreamSource(stream);
    nodes.push(source);
    const gain = context.createGain();
    nodes.push(gain);
    // chain.tabMuted mirrors the browser tab mute (the captured stream does
    // not reliably carry it), so a muted tab starts silent
    const chain = {
      reqId: msg.reqId,
      stream,
      source,
      gain,
      limiter: null,
      onEnded: null,
      gainPct: gainMultiplier(msg.gain),
      tabMuted: msg.muted === true,
    };
    gain.gain.value = chain.tabMuted ? 0 : chain.gainPct;
    // soft limiter after the gain: tames the worst peaks at high boost —
    // this reduces, never eliminates, distortion at 400 %+ (documented)
    const limiter = context.createDynamicsCompressor();
    nodes.push(limiter);
    chain.limiter = limiter;
    limiter.threshold.value = -6;
    limiter.knee.value = 2;
    limiter.ratio.value = 12;
    limiter.attack.value = 0.002;
    limiter.release.value = 0.15;
    source.connect(gain).connect(limiter).connect(context.destination);

    // last ownership check before the chain becomes visible: a stop that
    // arrived during graph construction wins
    if (stale()) {
      stopTracks(stream);
      disposeNodes(nodes);
      if (starting.get(msg.tabId) === req) starting.delete(msg.tabId);
      void maybeCloseCtx();
      return;
    }

    chain.onEnded = () => {
      // A callback already queued when this chain was stopped can run after a
      // replacement is installed. It owns only its own chain, never the map's
      // current occupant. Reuse updates chain.reqId, so a genuine end names
      // the live request while an old in-flight notification remains stale.
      if (chains.get(msg.tabId) !== chain) return;
      chains.delete(msg.tabId);
      disposeChain(chain, false);
      send({ type: 'mcp-boost-ended', tabId: msg.tabId, reqId: chain.reqId });
      void maybeCloseCtx();
    };
    for (const track of stream.getTracks()) track.addEventListener('ended', chain.onEnded);

    // the chain remembers its request id: a delayed stop from an older
    // request can never tear down this pipeline
    chains.set(msg.tabId, chain);
    if (starting.get(msg.tabId) === req) starting.delete(msg.tabId);
    send({ type: 'mcp-boost-result', tabId: msg.tabId, ok: true, gain: msg.gain, reqId: msg.reqId });
  } catch (e) {
    // a half-built graph is never left behind: tracks stopped, every node
    // created so far disconnected, an unused context closed
    stopTracks(stream);
    disposeNodes(nodes);
    if (starting.get(msg.tabId) === req) starting.delete(msg.tabId);
    void maybeCloseCtx();
    if (!req.cancelled) {
      send({
        type: 'mcp-boost-result',
        tabId: msg.tabId,
        ok: false,
        error: String(e?.message ?? e),
        reqId: msg.reqId,
      });
    }
  }
}

function disposeNodes(nodes) {
  for (const n of nodes) {
    try {
      n.disconnect();
    } catch {
      // already disconnected
    }
  }
}

function disposeChain(chain, stopStream) {
  for (const track of chain.stream.getTracks()) {
    track.removeEventListener('ended', chain.onEnded);
    if (stopStream) track.stop();
  }
  disposeNodes([chain.source, chain.gain, chain.limiter]);
}

/** Close only when neither an installed chain nor a start reserves it. */
async function maybeCloseCtx() {
  if (chains.size || starting.size) return;
  const closing = ctx;
  if (!closing) {
    await ctxClose;
    return;
  }
  // Remove the context from acquisition immediately. The close itself is
  // serialized with getCtx(), so a start arriving now waits and then creates
  // a fresh context instead of resuming one whose close is already pending.
  ctx = null;
  const previousClose = ctxClose;
  ctxClose = previousClose.then(() => closing.close()).catch(() => {});
  await ctxClose;
}

/** Effective gain: the user's boost, silenced while the browser tab is muted. */
function applyGain(chain) {
  if (!ctx) return;
  const target = chain.tabMuted ? 0 : chain.gainPct;
  chain.gain.gain.setTargetAtTime(target, ctx.currentTime, 0.05);
}

function setGain(chain, pct) {
  chain.gainPct = gainMultiplier(pct);
  applyGain(chain);
}

async function stop(tabId, reqId) {
  // cancel a pending getUserMedia for THIS request only: a delayed stop that
  // belongs to an older request must not touch a newer, restarted attempt
  const pendingReq = starting.get(tabId);
  if (pendingReq && (reqId === undefined || pendingReq.reqId === reqId)) {
    pendingReq.cancelled = true;
    // The browser operation itself cannot be aborted, but its reservation can:
    // late settlement sees req.cancelled and drops any acquired stream. Do not
    // let a hung getUserMedia/resume keep the shared context alive forever.
    if (starting.get(tabId) === pendingReq) starting.delete(tabId);
  }
  const chain = chains.get(tabId);
  if (!chain) {
    await maybeCloseCtx();
    return;
  }
  if (reqId !== undefined && chain.reqId !== reqId) {
    return; // a newer pipeline owns this tab
  }
  chains.delete(tabId);
  disposeChain(chain, true);
  await maybeCloseCtx();
}

// --- song identification tap ---------------------------------------------------
//
// The worker coordinates; this document captures. For a tab that is not
// boosted it consumes the worker's one-time stream id, connects the stream to
// AudioContext.destination (the user keeps hearing the tab) and taps it into a
// separate 16 kHz AudioContext whose AudioWorklet forwards PCM to the worker.
// For a boosted tab it reads the existing boost chain's stream instead: no
// second capture is requested and the boost graph is left untouched.
// Every start carries the worker's request id; a stop cancels only the
// matching tap, and a superseded start releases whatever stream it acquired.

const taps = new Map(); // tabId -> { reqId, stream, ownsStream, pcmCtx, worklet, ... }
const tapStarting = new Map(); // tabId -> { reqId, cancelled } — startup reservation

function toInt16(block) {
  const out = new Int16Array(block.length);
  for (let i = 0; i < block.length; i++) {
    const v = Math.max(-1, Math.min(1, block[i]));
    out[i] = v < 0 ? v * 0x8000 : v * 0x7fff;
  }
  return out;
}

function disposeTap(tap) {
  for (const track of tap.stream?.getTracks() ?? []) {
    if (tap.onEnded) track.removeEventListener('ended', tap.onEnded);
  }
  if (tap.worklet) tap.worklet.port.onmessage = null;
  for (const node of [tap.worklet, tap.workletSilence, tap.pcmSource, tap.passSource, tap.passGain]) {
    try {
      node?.disconnect();
    } catch {
      // already disconnected
    }
  }
  // the boost pipeline owns its stream; a capture this tap created is released
  if (tap.ownsStream && tap.stream) stopTracks(tap.stream);
  void tap.pcmCtx?.close().catch(() => {});
  void tap.passCtx?.close().catch(() => {});
}

async function startIdentify(msg) {
  const tabId = msg.tabId;
  if (typeof tabId !== 'number') return;
  if (taps.has(tabId)) await stopIdentify(tabId);
  if (tapStarting.has(tabId)) tapStarting.get(tabId).cancelled = true;
  const req = { reqId: msg.reqId, cancelled: false };
  tapStarting.set(tabId, req);
  const stale = () => req.cancelled || tapStarting.get(tabId) !== req;
  const fail = (error) => {
    if (tapStarting.get(tabId) === req) tapStarting.delete(tabId);
    if (!req.cancelled) {
      send({ type: 'mcp-identify-result', tabId, ok: false, error: String(error), reqId: msg.reqId });
    }
  };

  let stream;
  let ownsStream = false;
  if (msg.boosted) {
    const chain = chains.get(tabId);
    if (!chain) return fail('No boost pipeline to listen to');
    stream = chain.stream;
  } else {
    try {
      stream = await navigator.mediaDevices.getUserMedia({
        audio: { mandatory: { chromeMediaSource: 'tab', chromeMediaSourceId: msg.streamId } },
      });
      ownsStream = true;
    } catch (e) {
      return fail(e?.message ?? e);
    }
  }
  if (stale()) {
    if (ownsStream) stopTracks(stream);
    if (tapStarting.get(tabId) === req) tapStarting.delete(tabId);
    return;
  }

  // always keep the stream reference (the ended listener is attached to its
  // tracks); ownsStream alone decides whether disposal stops those tracks
  const partial = { stream, ownsStream, onEnded: null };
  try {
    partial.pcmCtx = new AudioContext({ sampleRate: 16000 });
    await partial.pcmCtx.audioWorklet.addModule('lib/pcm-worklet.js');
    if (stale()) throw new Error('cancelled');
    partial.pcmSource = partial.pcmCtx.createMediaStreamSource(stream);
    // One output through a zero gain instead of a zero-output sink: Chrome
    // does not continuously render a numberOfOutputs: 0 worklet (verified in
    // a real browser: one block then silence), while the zero-gain path keeps
    // it pulled and adds no audio.
    partial.worklet = new AudioWorkletNode(partial.pcmCtx, 'pcm-tap', { numberOfOutputs: 1 });
    partial.workletSilence = partial.pcmCtx.createGain();
    partial.workletSilence.gain.value = 0;
    partial.worklet.port.onmessage = (event) => {
      if (taps.get(tabId)?.reqId !== msg.reqId) return;
      // a plain array, not the Int16Array: extension messaging JSON-serializes
      // the payload, and a typed array would arrive as a keyed object
      send({ type: 'mcp-identify-pcm', tabId, reqId: msg.reqId, samples: Array.from(toInt16(event.data)) });
    };
    partial.pcmSource.connect(partial.worklet);
    partial.worklet.connect(partial.workletSilence).connect(partial.pcmCtx.destination);
    if (partial.pcmCtx.state === 'suspended') await partial.pcmCtx.resume().catch(() => {});

    if (!msg.boosted) {
      // keep the tab audible while it is captured; a muted tab stays silent
      partial.passCtx = new AudioContext();
      partial.passSource = partial.passCtx.createMediaStreamSource(stream);
      partial.passGain = partial.passCtx.createGain();
      partial.passGain.gain.value = msg.muted ? 0 : 1;
      partial.passSource.connect(partial.passGain).connect(partial.passCtx.destination);
      if (partial.passCtx.state === 'suspended') await partial.passCtx.resume().catch(() => {});
    }
    if (stale()) throw new Error('cancelled');
  } catch (e) {
    disposeTap(partial);
    if (tapStarting.get(tabId) === req) tapStarting.delete(tabId);
    if (!req.cancelled) {
      send({ type: 'mcp-identify-result', tabId, ok: false, error: String(e?.message ?? e), reqId: msg.reqId });
    }
    return;
  }

  const tap = { ...partial, reqId: msg.reqId };
  tap.onEnded = () => {
    if (taps.get(tabId) !== tap) return;
    taps.delete(tabId);
    disposeTap(tap);
    send({ type: 'mcp-identify-ended', tabId, reqId: tap.reqId });
  };
  for (const track of stream.getTracks()) track.addEventListener('ended', tap.onEnded);
  taps.set(tabId, tap);
  if (tapStarting.get(tabId) === req) tapStarting.delete(tabId);
  send({ type: 'mcp-identify-result', tabId, ok: true, reqId: msg.reqId });
}

async function stopIdentify(tabId, reqId) {
  // cancel a pending capture for THIS request only: a delayed stop belonging
  // to an older request must not touch a newer attempt
  const pendingReq = tapStarting.get(tabId);
  if (pendingReq && (reqId === undefined || pendingReq.reqId === reqId)) {
    pendingReq.cancelled = true;
    tapStarting.delete(tabId);
  }
  const tap = taps.get(tabId);
  if (!tap) return;
  if (reqId !== undefined && tap.reqId !== reqId) return; // a newer tap owns the tab
  taps.delete(tabId);
  disposeTap(tap);
}

/** A fresh worker has no identification runs: every surviving tap is an orphan. */
function stopAllIdentify() {
  for (const tabId of [...tapStarting.keys()]) {
    tapStarting.get(tabId).cancelled = true;
    tapStarting.delete(tabId);
  }
  for (const tabId of [...taps.keys()]) {
    const tap = taps.get(tabId);
    taps.delete(tabId);
    disposeTap(tap);
  }
}

/**
 * One-way: a browser mute silences the identify passthrough. Chrome may revert
 * the tab mute while captured, and that revert must never un-silence it.
 */
function silenceIdentify(tabId) {
  const tap = taps.get(tabId);
  if (!tap?.passGain || !tap.passCtx) return;
  tap.passGain.gain.setTargetAtTime(0, tap.passCtx.currentTime, 0.05);
}

chrome.runtime.onMessage.addListener((msg) => {
  if (!msg || typeof msg.type !== 'string') return;
  // ONLY offscreen-facing types are handled here. The popup's original
  // 'mcp-boost-*' broadcasts also reach this document; ignoring them is what
  // guarantees one capture attempt per stream id (the worker forwards
  // exactly one offscreen-start per tab).
  if (msg.type === 'mcp-boost-offscreen-start') void start(msg);
  else if (msg.type === 'mcp-boost-offscreen-gain') {
    const chain = chains.get(msg.tabId);
    if (chain) setGain(chain, msg.gain);
  } else if (msg.type === 'mcp-boost-offscreen-muted') {
    // the browser tab mute is mirrored into the chain so boosted audio is
    // silent while the tab is muted (see background.js syncBoostMute)
    const chain = chains.get(msg.tabId);
    if (chain) {
      chain.tabMuted = msg.muted === true;
      applyGain(chain);
    }
  } else if (msg.type === 'mcp-boost-offscreen-stop') void stop(msg.tabId, msg.reqId);
  else if (msg.type === 'mcp-identify-offscreen-start') void startIdentify(msg);
  else if (msg.type === 'mcp-identify-offscreen-stop') void stopIdentify(msg.tabId, msg.reqId);
  else if (msg.type === 'mcp-identify-offscreen-stop-all') stopAllIdentify();
  else if (msg.type === 'mcp-identify-offscreen-muted' && msg.muted === true) silenceIdentify(msg.tabId);
});
