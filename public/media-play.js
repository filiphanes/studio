/**
 * Start a media element, including after a renderer refresh with no user gesture.
 *
 * A freshly loaded page has no user activation, so Chrome/Safari may reject an unmuted `play()` with
 * `NotAllowedError` even though the channel is playing. A muted `<video>` is always allowed to start (a muted
 * `<audio>` is not: play sound through a `<video>` element on pages that start without a gesture);
 * restoring the previous muted state afterwards makes the output audible again. This is what lets an
 * on-air video continue on a refreshed renderer page instead of holding a frozen frame.
 *
 * The previous mute state is preserved: a muted element (the Preview panel's `?mute=1`, or a caller
 * that muted it) stays muted.
 *
 * Chromium logs an "Unmuting failed and the element was paused instead" warning for the no-activation
 * unmute; the element keeps playing, so the warning is expected and not a failed start. Safari does pause it: it then
 * plays on muted, in step with its channel, and has its sound with the next click or key in the page or in the one around it.
 *
 * Returns whether playback was started. Callers may ignore the promise; a rejected play never throws.
 */
export async function playMedia(el) {
  if (!el || typeof el.play !== 'function') return false;
  try {
    await el.play();
    silent.delete(el);
    return true;
  } catch (err) {
    if (err?.name !== 'NotAllowedError') return false;
    const muted = el.muted;
    try {
      el.muted = true;
      await el.play();
      if (!muted) await unmute(el);
      return true;
    } catch {
      el.muted = muted;
      return false;
    }
  }
}

const silent = new Set(); // elements that play muted until the browser allows their sound
const GESTURES = ['pointerdown', 'pointerup', 'keydown'];
let listening = false;

/** Give a playing element its sound; where the browser pauses it for that, it plays on muted until a gesture. */
async function unmute(el) {
  el.muted = false;
  await new Promise((resolve) => setTimeout(resolve)); // the pause may come a task later
  if (!el.paused) return void silent.delete(el);
  el.muted = true;
  silent.add(el);
  listen();
  await el.play();
}

/** The next gesture, here or in a page of ours around this one (the Preview panel), brings the sound. */
function listen() {
  if (listening || typeof window === 'undefined') return;
  listening = true;
  const onGesture = () => {
    for (const el of silent) {
      // Gone, given its sound by somebody else, or paused by now: its next start asks again.
      if (!el.isConnected || !el.muted || el.paused) silent.delete(el);
      else unmute(el).catch(() => {});
    }
  };
  for (let w = window; ; w = w.parent) {
    try {
      for (const type of GESTURES) w.addEventListener(type, onGesture, { capture: true, passive: true });
    } catch {
      break; // a page of another origin
    }
    if (w === w.parent) break;
  }
}

/**
 * A media file's length in seconds, read from its metadata by a hidden `<video>` (no frame decode, so a
 * cross-origin URL works too). One probe per URL for the page's lifetime, at most two at a time; 0 when the
 * length cannot be read (not media, unreachable, a live stream).
 */
const durations = new Map(); // url → Promise<number>
const waiting = [];
// URLs whose probe failed because the file is not there (a same-origin 404/410): a rundown flags the cue.
const missing = new Set();
/** Whether the last probe of a URL found no file there (only known after probeDuration settled). */
export const mediaMissing = (url) => missing.has(String(url ?? '').trim());
/** After a failed probe: ask the hub whether the file exists (same origin only: no CORS for a HEAD elsewhere). */
function checkMissing(url) {
  let same = false;
  try {
    same = typeof location !== 'undefined' && new URL(url, location.href).origin === location.origin;
  } catch {
    /* not a URL */
  }
  if (!same) return Promise.resolve();
  return fetch(url, { method: 'HEAD', cache: 'no-store' }).then(
    (res) => (res.status === 404 || res.status === 410 ? missing.add(url) : missing.delete(url)),
    () => {},
  );
}
let probing = 0;
export function probeDuration(url) {
  const key = String(url ?? '').trim();
  if (!key) return Promise.resolve(0);
  if (!durations.has(key)) durations.set(key, new Promise((resolve) => waiting.push({ url: key, resolve })).finally(nextProbe));
  nextProbe();
  return durations.get(key);
}
/** The length already known for a URL (seconds), else undefined: lets a renderer draw without waiting. */
export const knownDuration = (url) => settled.get(String(url ?? '').trim());
const settled = new Map();

/**
 * A small picture of a clip (a data URL), drawn by the browser from one of its first frames; '' when it cannot be read.
 * The probes share the queue of the lengths, and a poster brings its clip's length along (knownDuration). `wanted()` is
 * asked when its turn comes: one nobody shows any more (another folder is open) is left out. The newest are kept.
 */
const posters = new Map(); // url → { promise, wanted: [fn], done }
const POSTERS_KEPT = 150;
export function probePoster(url, wanted = () => true) {
  const key = String(url ?? '').trim();
  const known = posters.get(key);
  if (known) {
    known.wanted.push(wanted);
    return known.promise;
  }
  const job = { wanted: [wanted], done: false };
  job.promise = new Promise((resolve) => waiting.push({ url: key, poster: job, resolve })).then((src) => {
    if (src === null) posters.delete(key); // left out: asked again, it is made
    job.done = true;
    job.wanted.length = 0;
    nextProbe();
    return src ?? '';
  });
  posters.set(key, job);
  for (const [old, { done }] of posters) {
    if (posters.size <= POSTERS_KEPT) break;
    if (done) posters.delete(old);
  }
  nextProbe();
  return job.promise;
}

const POSTER = { width: 320, height: 180 };
/** The frame a video shows now, filling a small picture. */
function drawPoster(video) {
  const { width, height } = POSTER;
  const canvas = Object.assign(document.createElement('canvas'), POSTER);
  const c = canvas.getContext('2d');
  const [w, h] = [video.videoWidth || width, video.videoHeight || height];
  const scale = Math.max(width / w, height / h);
  c.drawImage(video, (width - w * scale) / 2, (height - h * scale) / 2, w * scale, h * scale);
  return canvas.toDataURL('image/jpeg', 0.72);
}

function nextProbe() {
  while (probing < 2 && waiting.length) {
    const { url, poster, resolve } = waiting.shift();
    if (poster && !poster.wanted.some((fn) => fn())) {
      resolve(null);
      continue;
    }
    probing++;
    const el = document.createElement('video');
    el.muted = true;
    el.playsInline = true;
    el.preload = poster ? 'auto' : 'metadata';
    el.style.cssText = 'position:fixed;left:-10000px;top:0;width:1px;height:1px;opacity:0;pointer-events:none';
    let done = false;
    const finish = (result) => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      el.removeAttribute('src');
      try {
        el.load();
      } catch {
        /* ignore */
      }
      el.remove();
      probing--;
      if (!poster) settled.set(url, result);
      resolve(result);
    };
    const failed = poster ? '' : 0;
    const timer = setTimeout(() => finish(failed), 10_000);
    el.onloadedmetadata = () => {
      missing.delete(url);
      const seconds = Number.isFinite(el.duration) && el.duration > 0 ? el.duration : 0;
      if (!poster) return finish(seconds);
      if (!seconds) return;
      settled.set(url, seconds);
      if (!durations.has(url)) durations.set(url, Promise.resolve(seconds));
    };
    if (poster) {
      el.onloadeddata = () => {
        if (!el.videoWidth) return finish('');
        const draw = () => {
          try {
            finish(drawPoster(el));
          } catch {
            finish(''); // another origin's picture may not be read
          }
        };
        el.currentTime = Number.isFinite(el.duration) ? Math.min(0.5, el.duration * 0.05) : 0; // the very first frame is often black
        if (typeof el.requestVideoFrameCallback === 'function') el.requestVideoFrameCallback(draw);
        else el.onseeked = draw;
      };
    }
    el.onerror = () => checkMissing(url).finally(() => finish(failed));
    document.body.append(el); // a detached element may never fetch in Chromium
    el.src = url;
  }
}

export default playMedia;
