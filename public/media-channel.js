/**
 * Media channel transport contract, shared by the media extension, OGraf and any other renderer.
 *
 * A media channel is an instance (`channel/media/<channel>`) whose transport is state: clients write
 * its parameters (`media.<channel>.file|paused|blank|position|loop|stream|volume|speed|in|out|duration`) and
 * the media backend derives the read-only live record `media.<channel>.live` (MEDIA_DEFAULTS is its
 * shape, plus the derived `visible`); OGraf source links decide which fields take those values. Nothing
 * here touches the bus, the DOM or the filesystem, so both browser panels and Node backends import the
 * same rules, and a live record with the same shape from any extension is a timed transport.
 *
 * A source field link is the string `media.<channel>.live#file` (or `#loop`, `#volume`, …): OGraf watches
 * the channel's live record and applies the values; a `#file` link also follows the channel's visibility
 * and pause.
 * `mediaElapsed`/`mediaEnded` derive the playhead from the shared clock and `mediaSync` is the
 * per-animation-frame rule every renderer page follows them by.
 */

import { clamp, pathOf } from './util.js';

export const MEDIA_CHANNEL_KINDS = ['any', 'image', 'video', 'audio'];

/** What a channel plays of a file with a picture and a sound. A file with only one of them plays as it is. */
export const MEDIA_STREAMS = ['audio_video', 'video', 'audio'];

export const MEDIA_DEFAULTS = Object.freeze({
  file: null,
  title: '',
  itemKind: null,
  blank: false,
  paused: false,
  position: 0,
  startedAt: 0,
  start: 0,
  end: 0,
  loop: false,
  stream: 'audio_video', // MEDIA_STREAMS
  volume: 100,
  speed: 1,
  duration: 0,
  transition: null, // the way into the file: { style, duration } (rundown-format.js TRANSITIONS, seconds), null for a cut
});

/** The folder of the media store that recordings go to, each in a folder of its own. */
export const RECORDINGS = 'recordings';

const IMAGE_EXT = new Set(['jpg', 'jpeg', 'png', 'gif', 'webp', 'avif', 'jxl', 'svg', 'bmp']);
const VIDEO_EXT = new Set(['mp4', 'm4v', 'webm', 'ogv', 'mov', 'mkv']);
const AUDIO_EXT = new Set(['mp3', 'wav', 'ogg', 'm4a', 'aac', 'flac', 'opus']);

const extensionOf = (name) => {
  const clean = pathOf(name);
  const m = /\.([a-z0-9]+)$/i.exec(clean);
  return m ? m[1].toLowerCase() : '';
};

/** 'image' | 'video' | 'audio' | null from a file name, URL or path. */
export function mediaKindOfFile(name) {
  const ext = extensionOf(name);
  if (IMAGE_EXT.has(ext)) return 'image';
  if (VIDEO_EXT.has(ext)) return 'video';
  if (AUDIO_EXT.has(ext)) return 'audio';
  return null;
}

export const isMediaFile = (name) => mediaKindOfFile(name) !== null;

/** True when a channel of `kind` accepts an item of `itemKind`. */
export const channelAccepts = (kind, itemKind) => !kind || kind === 'any' || !itemKind || kind === itemKind;

/** Whether a channel shows something: an item that is not blanked (derived into the live record as `visible`). */
export const mediaVisible = (live) => !!live && live.blank !== true && !!live.file;

/**
 * Whether a live record is a timed media transport: it carries the played file and the playback
 * origin or transport flags. The owning extension's id does not matter; OGraf treats any record of
 * this shape like a media channel.
 */
export const isMediaTransport = (live) =>
  !!live && typeof live === 'object' && !Array.isArray(live) && 'file' in live && ('startedAt' in live || 'itemKind' in live || 'paused' in live);

/** The item kind of a live record, falling back to the file extension. */
export const mediaItemKind = (live) => live?.itemKind ?? mediaKindOfFile(live?.file);

/** Whether what a live record plays has a picture and whether it may have a sound: `{ video, audio }`. */
export function mediaCarries(live) {
  const kind = mediaItemKind(live);
  if (kind === 'image') return { video: true, audio: false };
  if (kind === 'audio') return { video: false, audio: true };
  return { video: live?.stream !== 'audio', audio: live?.stream !== 'video' };
}

/**
 * The file's playable window: trim in, and the out point (the trim end when set, else the file
 * duration). `fallbackDuration` is the loaded element's duration, which is authoritative when the
 * live record was never told one. `limit` is 0 when neither is known.
 */
function mediaWindow(l, fallbackDuration) {
  const start = Math.max(0, Number(l.start) || 0);
  const end = Math.max(0, Number(l.end) || 0);
  const fallback = Number(fallbackDuration);
  const duration = fallback > 0 ? fallback : Math.max(0, Number(l.duration) || 0);
  let limit = end > start ? end : duration;
  if (duration > 0 && limit > duration) limit = duration;
  return { start, limit: limit > start ? limit : 0 };
}

export function mediaLimit(live, fallbackDuration = 0) {
  return mediaWindow(live || {}, fallbackDuration).limit;
}

/**
 * Where a channel is now, derived from its origin instead of feedback reports. `position` is the
 * committed media second at `startedAt`; while playing, hub time advances it at `speed`. Paused or
 * blank records stay at their committed position. Every renderer and the progress bar call this
 * with the same hub-synced clock, so they converge without a feedback stream.
 *
 * The playhead also respects the item's end: a looped item wraps at the out point and a finished
 * one holds there, exactly like the media element. Without this the derived playhead ran past a
 * looping or finished file while the player had already stopped or wrapped.
 */
function elapsedIn(l, now, fallbackDuration, window = null) {
  const { start, limit } = window ?? mediaWindow(l, fallbackDuration);
  const position = Number(l.position);
  const base = Number.isFinite(position) ? position : 0;
  if (l.blank || l.paused) return Math.max(0, base);
  const origin = Number(l.startedAt);
  if (!Number.isFinite(origin) || origin <= 0) return Math.max(0, base);
  const speed = Number(l.speed);
  const rate = Number.isFinite(speed) ? Math.min(4, Math.max(0.25, speed)) : 1;
  let elapsed = base + (Math.max(0, Number(now) - origin) / 1000) * rate;
  if (start > 0 && elapsed < start) elapsed = start;
  if (limit > start && elapsed >= limit) elapsed = l.loop ? start + ((elapsed - start) % (limit - start)) : limit;
  return Math.max(0, elapsed);
}

export function mediaElapsed(live, now = Date.now(), fallbackDuration = 0) {
  return elapsedIn(live || {}, now, fallbackDuration);
}

/**
 * True when a non-looping item has reached its out point (trim end or file duration). A paused
 * item still counts when it stopped exactly at the end, so Play can restart it from Start.
 */
export function mediaEnded(live, now = Date.now(), fallbackDuration = 0) {
  const l = live || {};
  if (!l.file || l.loop) return false;
  const { limit } = mediaWindow(l, fallbackDuration);
  if (!(limit > 0)) return false;
  const at = l.paused ? Math.max(0, Number(l.position) || 0) : mediaElapsed(l, now);
  return at >= limit - 1e-3;
}

/** Drift beyond this (seconds) while a clip plays is a last-resort seek: the player stalled for that long. */
export const MEDIA_SEEK_DRIFT = 5;

/**
 * Where a media element should be, once per animation frame: the target every window derives from the shared clock,
 * and how far the element is from it. A clip that plays is left alone: it runs at an even speed by itself, late only by
 * the moment it took to start, and closing that gap with playbackRate costs more than it gives (in Safari each change
 * of the rate can throw the clip back by a second, and the sound drops out). A held item (paused/blank) is aligned to
 * its frozen frame. The renderer also seeks when the target itself jumps, a command (media-follower.js).
 *
 * `frameRate` is the renderer's declared frame rate (60 by default), `duration` the loaded
 * element's duration when known.
 */
export function mediaSync(live, now, currentTime, frameRate = 60, duration = 0) {
  const l = live || {};
  const declaredFps = Number(frameRate);
  const frame = 1 / (declaredFps > 0 ? declaredFps : 60);
  const rate = clamp(Number(l.speed) || 1, 0.25, 4);
  const window = mediaWindow(l, duration);
  const { start, limit } = window;
  const target = elapsedIn(l, now, duration, window);
  const held = l.blank === true || l.paused === true;
  let drift = target - Math.max(0, Number(currentTime) || 0);
  // Across a loop boundary the raw difference is a whole cycle; compare the phase instead so a
  // window that has just wrapped is not treated as a full clip behind. A held item has no wrap:
  // it must show the exact committed frame, including on the other side of the loop point.
  if (!held && l.loop === true && limit > start) {
    const span = limit - start;
    drift = ((drift % span) + span) % span;
    if (drift > span / 2) drift -= span;
  }
  const ended = mediaEnded(l, now, duration);
  const playing = !!l.file && !held && !ended;
  let seek = false;
  if (held) {
    // A pause or stop command arrives a few milliseconds after the committed instant; move the
    // frozen picture back to that exact frame so every window holds the same one.
    seek = Math.abs(drift) > frame / 2;
  } else if (playing) {
    seek = Math.abs(drift) > MEDIA_SEEK_DRIFT;
  }
  return { target, drift, held, ended, playing, seek, rate };
}

/** The file name a media item is shown by: extension included, the way the library lists its files. */
export const mediaTitle = (name) => String(name ?? '').split('/').pop();
