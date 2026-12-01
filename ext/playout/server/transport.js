/**
 * A layer's clip transport → the engine's Transport record (GSTREAMER.md §2.3 Transport, §2.5 layer keys, T22).
 * Pure: it returns the record, or the `{ key, value }` list for `gst.producer.<ly=<c>=<n>=<side>>.transport`
 * (a whole key, not a prop group), and does no I/O.
 *
 * The record uses the field names of `public/media-channel.js` (`file`, `paused`, `position`, `startedAt`,
 * `speed`, `loop`, `start`, `end`, `duration`), which `ext/gst/engine/src/transport.rs` reads as written. Where
 * each field comes from:
 *
 * - **`media` producer:** `file` is the producer's `file`; `paused`, `position`, `loop` and `speed` are the layer
 *   keys of the same names; `start` is the layer's `in` and `end` its `out` (0 = no trim end: the clip plays to
 *   its duration, as in `mediaLimit`); `startedAt` is the hub ms of the write that set the position or the play
 *   state, passed in by the caller (0 when it is unknown: the playhead then stays at `position`, as
 *   `mediaElapsed` treats a record without an origin); `duration` is the media's, when the caller knows it.
 *   Missing keys are the `MEDIA_DEFAULTS` values: playing, at 0, no loop, speed 1, no trim.
 * - **`transport` producer:** the record of its `live` key (passed in by the caller) supplies `file` and the whole
 *   transport, origin included: it is already a media-channel record on the hub clock, and the layer's own
 *   transport keys do not apply. Its `blank` is folded into `paused` (`mediaElapsed` holds a blank record at its
 *   position exactly like a paused one), so the engine's playhead stays on the source channel's. Without a record
 *   there is no transport.
 * - **`media` input:** a `playout.input.<i>` of kind `media` follows its media channel's `live` record exactly as
 *   the `transport` producer does (`inputTransport`), on the input graph's own key. The engine's EOS rule then
 *   applies to the input: loop while the channel loops, otherwise hold the last frame. A still image has no
 *   transport at all: its graph is an `imagefreeze` stream, so a viewer that connects after the decode still sees it.
 * - **any other producer** (or none) has no transport.
 */
import { MEDIA_DEFAULTS, mediaEnded, mediaKindOfFile, mediaLimit } from '../../../public/media-channel.js';
import { inputProducerId, layerProducerId } from './names.js';

const isObj = (v) => v != null && typeof v === 'object' && !Array.isArray(v);
const num = (v, fallback) => (typeof v === 'number' && Number.isFinite(v) ? v : fallback);
const bool = (v, fallback) => (typeof v === 'boolean' ? v : fallback);

/** The transport key of a layer side's producer graph. */
export const transportKey = (channel, layer, side) => `gst.producer.${layerProducerId(channel, layer, side)}.transport`;
/** The transport key of an input graph (a media input follows its media channel's live record). */
export const inputTransportKey = (input) => `gst.producer.${inputProducerId(input)}.transport`;
/** The media input's own audio fader (the graph's `avol` element), used to mute a held last frame. */
export const inputVolumeKey = (input) => `gst.producer.${inputProducerId(input)}.prop.fader.audio`;
/** How much of the tail a held video loops (s): about two frames at 50 fps. */
export const INPUT_HOLD_SECONDS = 0.04;

/**
 * Whether a media input has reached the end of a non-looping video: its last frame must be held for every viewer
 * (a paused graph keeps the frame only for consumers already attached, so a new Multiview cell or a channel
 * rebuild would see black). Stills are excluded (imagefreeze) and audio files end normally.
 */
export function inputHold(input, live, now = Date.now()) {
  if (!isObj(input) || input.kind !== 'media' || !isObj(live)) return false;
  if (live.itemKind === 'image' || mediaKindOfFile(live.file) === 'image') return false;
  if (live.itemKind === 'audio' || mediaKindOfFile(live.file) === 'audio') return false;
  if (live.loop === true || live.paused === true || live.blank === true) return false;
  return mediaEnded(live, now);
}

/**
 * A media-channel live record as the engine's Transport record, or null when it plays no file. The record already
 * has the field names the engine reads; `blank` is folded into `paused`, as on a `transport` producer.
 */
function liveTransport(live) {
  if (!isObj(live) || typeof live.file !== 'string' || !live.file) return null;
  const rec = {
    file: live.file,
    paused: live.paused === true || live.blank === true,
    position: num(live.position, MEDIA_DEFAULTS.position),
    startedAt: num(live.startedAt, MEDIA_DEFAULTS.startedAt),
    speed: num(live.speed, MEDIA_DEFAULTS.speed),
    loop: live.loop === true,
    start: num(live.start, MEDIA_DEFAULTS.start),
    end: num(live.end, MEDIA_DEFAULTS.end),
  };
  if (num(live.duration, 0) > 0) rec.duration = live.duration;
  return rec;
}

/**
 * The transport of a media input (`playout.input.<i>` kind `media`), or null for any other input / no file.
 * A non-looping video at its out point holds its last frame by looping a short tail (the graph's audio is muted
 * by `inputVolumeKey` while it holds); the transport keeps the original `startedAt`, so the derived value is
 * stable until the Media channel changes.
 */
export function inputTransport(input, live, now = Date.now()) {
  if (!isObj(input) || input.kind !== 'media' || !isObj(live)) return null;
  // A still has no playhead: its graph is an `imagefreeze` stream (see `inputGraph`), and a transport would make
  // the engine seek a media that ends at 0 s. A blanked still is a black frame in that graph.
  if (live.itemKind === 'image' || mediaKindOfFile(live.file) === 'image') return null;
  const base = liveTransport(live);
  if (!base || !inputHold(input, live, now)) return base;
  const limit = mediaLimit(live);
  const start = Math.max(0, limit - INPUT_HOLD_SECONDS);
  return { ...base, paused: false, position: start, loop: true, start, end: limit };
}

/**
 * The Transport record of a layer side, or null when its producer has none.
 *
 * - `producer`: the producer the side plays (`media` or `transport`).
 * - `layer`: the layer's keys by prop: `paused`, `position`, `loop`, `speed`, `in`, `out` (used for `media` only).
 * - `startedAt`: the hub ms of the write that set the position or the play state (`media` only).
 * - `duration`: the media's duration in seconds, when known (a `transport` record's own `duration` wins).
 * - `live`: the value of a `transport` producer's `live` key.
 */
export function transportRecord(producer, layer = {}, { startedAt, duration, live } = {}) {
  if (!isObj(producer)) return null;
  const known = num(duration, 0) > 0 ? duration : undefined;
  if (producer.type === 'media') {
    const l = isObj(layer) ? layer : {};
    const rec = {
      file: typeof producer.file === 'string' ? producer.file : MEDIA_DEFAULTS.file,
      paused: bool(l.paused, MEDIA_DEFAULTS.paused),
      position: num(l.position, MEDIA_DEFAULTS.position),
      startedAt: num(startedAt, MEDIA_DEFAULTS.startedAt),
      speed: num(l.speed, MEDIA_DEFAULTS.speed),
      loop: bool(l.loop, MEDIA_DEFAULTS.loop),
      start: num(l.in, MEDIA_DEFAULTS.start),
      end: num(l.out, MEDIA_DEFAULTS.end),
    };
    if (known !== undefined) rec.duration = known;
    return rec;
  }
  if (producer.type === 'transport') {
    if (!isObj(live)) return null;
    const rec = liveTransport(live);
    if (!rec) return null;
    const own = num(live.duration, 0) > 0 ? live.duration : known;
    if (own !== undefined) rec.duration = own;
    return rec;
  }
  return null;
}

/** `[{ key: transportKey(c, n, side), value: Transport }]`, or `[]` when the side's producer has no transport. */
export function layerTransport(channel, layer, side, producer, keys = {}, opts = {}) {
  const value = transportRecord(producer, keys, opts);
  return value ? [{ key: transportKey(channel, layer, side), value }] : [];
}
