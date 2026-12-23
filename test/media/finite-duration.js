// Blob-backed WebM can report duration Infinity in some Chrome builds until a
// far seek forces the demuxer to compute the real duration. Resolves once the
// element has a finite duration (rewound to 0); stays pending if it never does,
// so callers keep their own timeout.

export function finiteDuration(el) {
  if (Number.isFinite(el.duration)) return Promise.resolve();
  return new Promise((resolve) => {
    const settled = () => {
      if (!Number.isFinite(el.duration)) return;
      el.removeEventListener('durationchange', settled);
      el.currentTime = 0;
      resolve();
    };
    el.addEventListener('durationchange', settled);
    let tries = 0;
    const force = () => {
      if (Number.isFinite(el.duration) || tries++ > 40) return;
      if (el.readyState >= 4) {
        el.currentTime = 1e101;
        return;
      }
      setTimeout(force, 250);
    };
    force();
  });
}
