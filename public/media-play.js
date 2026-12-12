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
 * unmute; the element keeps playing, so the warning is expected and not a failed start.
 *
 * Returns whether playback was started. Callers may ignore the promise; a rejected play never throws.
 */
import { isPlaylistFile, loadPlaylist, playlistSeconds } from './sequence.js';

export async function playMedia(el) {
  if (!el || typeof el.play !== 'function') return false;
  try {
    await el.play();
    return true;
  } catch (err) {
    if (err?.name !== 'NotAllowedError') return false;
    const muted = el.muted;
    try {
      el.muted = true;
      await el.play();
      el.muted = muted;
      return true;
    } catch {
      el.muted = muted;
      return false;
    }
  }
}

/**
 * A media file's length in seconds, read from its metadata by a hidden `<video>` (no frame decode, so a
 * cross-origin URL works too). One probe per URL for the page's lifetime, at most two at a time; 0 when the
 * length cannot be read (not media, unreachable, a live stream). A playlist (`.m3u`) is the sum of its items.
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
  if (!durations.has(key) && isPlaylistFile(key)) {
    const total = loadPlaylist(key)
      .then((items) => (missing.delete(key), playlistSeconds(items, { probe: probeDuration })))
      .catch(() => checkMissing(key).then(() => 0))
      .then((seconds) => (settled.set(key, seconds), seconds));
    durations.set(key, total);
    // A playlist file is edited in place: its sum is read again on the next ask after a few seconds.
    total.finally(() => setTimeout(() => durations.get(key) === total && durations.delete(key), 5000));
  }
  if (!durations.has(key)) durations.set(key, new Promise((resolve) => waiting.push({ url: key, resolve })).finally(nextProbe));
  nextProbe();
  return durations.get(key);
}
/** The length already known for a URL (seconds), else undefined: lets a renderer draw without waiting. */
export const knownDuration = (url) => settled.get(String(url ?? '').trim());
const settled = new Map();
function nextProbe() {
  while (probing < 2 && waiting.length) {
    const { url, resolve } = waiting.shift();
    probing++;
    const el = document.createElement('video');
    el.muted = true;
    el.preload = 'metadata';
    el.style.cssText = 'position:fixed;left:-10000px;top:0;width:1px;height:1px;opacity:0;pointer-events:none';
    let done = false;
    const finish = (seconds) => {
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
      settled.set(url, seconds);
      resolve(seconds);
    };
    const timer = setTimeout(() => finish(0), 10_000);
    el.onloadedmetadata = () => (missing.delete(url), finish(Number.isFinite(el.duration) && el.duration > 0 ? el.duration : 0));
    el.onerror = () => checkMissing(url).finally(() => finish(0));
    document.body.append(el); // a detached element may never fetch in Chromium
    el.src = url;
  }
}

export default playMedia;
