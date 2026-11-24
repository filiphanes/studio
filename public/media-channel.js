/**
 * Media channel contract, shared by the media extension and OGraf.
 *
 * A media channel is a presenter-like live record: it owns the selected file and transport
 * values; OGraf source links decide which fields take those values. Nothing here touches the bus,
 * the DOM or the filesystem, so both browser panels and Node backends import the same rules.
 *
 * A source field link stores `{ presenter: 'media.<channel>', value: 'file' | 'loop' | … }`.
 * The OGraf linker reads the channel's `media.<channel>.live` record and applies the values.
 * `mediaElapsed`/`mediaEnded` derive the playhead from the shared clock and `mediaSync` is the
 * per-animation-frame rule every renderer page uses to stay inside one frame of the others.
 */

// Values the Inspector offers for a source field. `paused` is not one of them: the channel applies
// it to sources linked to its file automatically (the transport is the channel's, not a field).
export const MEDIA_VALUES = ['file', 'loop', 'volume', 'speed', 'start', 'end', 'position'];

export const MEDIA_CHANNEL_KINDS = ['any', 'image', 'video', 'audio'];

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
  volume: 100,
  speed: 1,
  duration: 0,
});

const IMAGE_EXT = new Set(['jpg', 'jpeg', 'png', 'gif', 'webp', 'avif', 'svg', 'bmp']);
const VIDEO_EXT = new Set(['mp4', 'm4v', 'webm', 'ogv', 'mov', 'mkv']);
const AUDIO_EXT = new Set(['mp3', 'wav', 'ogg', 'm4a', 'aac', 'flac', 'opus']);

const extensionOf = (name) => {
  const clean = String(name ?? '').split(/[?#]/)[0];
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

/**
 * The graphic family the existing media graphics belong to. Unknown graphics are `any`: a source
 * whose kind we cannot name is shown for every item rather than silently hidden.
 */
const GRAPHIC_KINDS = {
  image: 'image',
  'image-url': 'image',
  'image-sequence': 'image',
  slideshow: 'image',
  video: 'video',
  'video-url': 'video',
  'lower-clip': 'video',
  audio: 'audio',
  'audio-url': 'audio',
  'media-url': 'any',
  youtube: 'external',
  'image-with-message': 'image',
  'title-card': 'image',
  'quote-card': 'image',
  'logo-bug': 'image',
};

export const mediaKindOfGraphic = (graphicId) => GRAPHIC_KINDS[String(graphicId ?? '')] ?? 'any';

/** Values the OGraf linker publishes from a media channel's live record. */
export function mediaFields(live) {
  const l = live || {};
  return {
    file: l.file ?? '',
    loop: !!l.loop,
    volume: Number.isFinite(Number(l.volume)) ? Number(l.volume) : 100,
    speed: Number.isFinite(Number(l.speed)) ? Number(l.speed) : 1,
    start: Number.isFinite(Number(l.start)) ? Number(l.start) : 0,
    end: Number.isFinite(Number(l.end)) ? Number(l.end) : 0,
    position: Number.isFinite(Number(l.position)) ? Number(l.position) : 0,
  };
}

export const mediaVisible = (live) => !!live && live.blank !== true && !!live.file;

/** The item kind of a live record, falling back to the file extension. */
export const mediaItemKind = (live) => live?.itemKind ?? mediaKindOfFile(live?.file);

/**
 * The file's playable window: trim in, and the out point (the trim end when set, else the file
 * duration). `fallbackDuration` is the loaded element's duration, which is authoritative when the
 * live record was never told one. `limit` is 0 when neither is known.
 */
export function mediaLimit(live, fallbackDuration = 0) {
  const l = live || {};
  const start = Math.max(0, Number(l.start) || 0);
  const end = Math.max(0, Number(l.end) || 0);
  const duration = Number(fallbackDuration) > 0 ? Number(fallbackDuration) : Math.max(0, Number(l.duration) || 0);
  let limit = end > start ? end : duration;
  if (duration > 0 && limit > duration) limit = duration;
  return limit > start ? limit : 0;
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
export function mediaElapsed(live, now = Date.now(), fallbackDuration = 0) {
  const l = live || {};
  const base = Number.isFinite(Number(l.position)) ? Number(l.position) : 0;
  if (l.blank || l.paused) return Math.max(0, base);
  const origin = Number(l.startedAt);
  if (!Number.isFinite(origin) || origin <= 0) return Math.max(0, base);
  const speed = Number(l.speed);
  const rate = Number.isFinite(speed) ? Math.min(4, Math.max(0.25, speed)) : 1;
  let elapsed = base + (Math.max(0, Number(now) - origin) / 1000) * rate;
  const start = Math.max(0, Number(l.start) || 0);
  const limit = mediaLimit(l, fallbackDuration);
  if (start > 0 && elapsed < start) elapsed = start;
  if (limit > start && elapsed >= limit) elapsed = l.loop ? start + ((elapsed - start) % (limit - start)) : limit;
  return Math.max(0, elapsed);
}

/**
 * True when a non-looping item has reached its out point (trim end or file duration). A paused
 * item still counts when it stopped exactly at the end, so Play can restart it from Start.
 */
export function mediaEnded(live, now = Date.now(), fallbackDuration = 0) {
  const l = live || {};
  if (!l.file || l.loop) return false;
  const limit = mediaLimit(l, fallbackDuration);
  if (!(limit > 0)) return false;
  const at = l.paused ? Math.max(0, Number(l.position) || 0) : mediaElapsed(l, now);
  return at >= limit - 1e-3;
}

const clamp = (v, lo, hi) => Math.min(hi, Math.max(lo, v));

/** Drift beyond this (seconds) is a last-resort seek. Smaller drift — including the residue after
 *  a slow seek — is smoothed with playbackRate so the decoder is never restarted every frame. The
 *  renderer also seeks once when the target itself jumps (a command), which is the common case. */
const MEDIA_SEEK_DRIFT = 5;

/**
 * One frame-sync decision for a media element following a channel. Renderer pages run this every
 * animation frame, so every window derives the same target from the shared clock. Large drift asks
 * for a one-shot seek; smaller drift is corrected with a small playbackRate nudge; a held item
 * (paused/blank) is paused and aligned to its frozen frame. The renderer additionally seeks when
 * the target itself jumps (a command), which is the common case.
 *
 * `frameRate` is the renderer's declared frame rate (50 by default), `duration` the loaded
 * element's duration when known.
 */
export function mediaSync(live, now, currentTime, frameRate = 50, duration = 0) {
  const l = live || {};
  const fps = Number(frameRate) > 0 ? Number(frameRate) : 50;
  const frame = 1 / fps;
  const rate = clamp(Number(l.speed) || 1, 0.25, 4);
  const target = mediaElapsed(l, now, duration);
  const start = Math.max(0, Number(l.start) || 0);
  const limit = mediaLimit(l, duration);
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
  let nudge = 0;
  if (held) {
    // A pause or stop command arrives a few milliseconds after the committed instant; move the
    // frozen picture back to that exact frame so every window holds the same one.
    seek = Math.abs(drift) > frame / 2;
  } else if (playing) {
    if (Math.abs(drift) > MEDIA_SEEK_DRIFT) seek = true;
    if (Math.abs(drift) > frame / 2) nudge = clamp(drift, -0.08, 0.08);
  }
  return { target, drift, held, ended, playing, seek, rate: rate * (1 + nudge) };
}

/** The presenter descriptor the Inspector uses to list a media channel among its link values. */
export function mediaPresenterSource(channel) {
  const id = `media.${channel.id}`;
  return {
    id,
    name: channel.name ?? channel.id,
    channelId: channel.id,
    channelKind: channel.kind ?? 'any',
    media: true,
    values: MEDIA_VALUES,
    liveKey: `media.${channel.id}.live`,
    fields: mediaFields,
    visible: mediaVisible,
    itemKind: mediaItemKind,
    keepValuesWhenHidden: true,
    autoVisibility: true,
  };
}

/** "0:07" / "1:02:03" — the panel's time labels. */
export function formatMediaTime(seconds) {
  const s = Math.max(0, Math.floor(Number(seconds) || 0));
  const h = Math.floor(s / 3600);
  const m = Math.floor((s % 3600) / 60);
  const r = s % 60;
  return h ? `${h}:${String(m).padStart(2, '0')}:${String(r).padStart(2, '0')}` : `${m}:${String(r).padStart(2, '0')}`;
}

/** Strip a file extension for a cleaner card title. */
export const mediaTitle = (name) => String(name ?? '').split('/').pop().replace(/\.[^.]+$/, '');
