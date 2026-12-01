/**
 * Stinger playback (STROM.md ST09, PLAYOUT.md T50): the record, its validation and the take plan. Pure: no bus,
 * no KV, no filesystem and no clock, so the timing logic is unit-testable without a hub.
 *
 * A stinger is a **compound take**, not a transition style. The record is a preset:
 *
 *   playout.<c>.stinger = { file, cutPoint?, mix?, layer?, beneath? }
 *
 * - `file` is a path under `STUDIO_FILES_DIR` (a `/files/…` hub URL is accepted and normalized). It is required.
 * - `cutPoint` is an integer of ms into the clip. Without it the program changes at the middle of the clip.
 * - `mix` is the length of the take beneath the clip in ms; 0 (the default) is a cut. It is clamped so the mix
 *   ends with the clip.
 * - `layer` is the program layer the take beneath happens on; the bus layer 10 by default, never the reserved
 *   stinger layer.
 * - `beneath` is the Producer the program cuts to, or null: null takes the target layer's `next` with its
 *   `play` at the cut point (the `next` the layer holds then). A named producer is staged as the target's `next`
 *   while the clip plays.
 *
 * **Playback shape.** The clip plays on the reserved top layer `STINGER_LAYER` (2000, above every operator layer)
 * as a `media` producer with a cut. Its length comes from the engine's media producer status (the layer's
 * LayerLive `duration`), so the backend starts the clip first and plans the cut at `clip.startedAt + cutPointMs`
 * and the clear at `clip.startedAt + durationMs` once the live record carries both. The layer machine (layer.js)
 * does the actual take: this module only resolves the plan. The backend owns the timers (hub clock) and the events.
 */
import { producerProblem } from './interface.js';

/** The reserved top layer a stinger clip plays on. Clients cannot take it; `command.playout.stinger` does. */
export const STINGER_LAYER = 2000;

/** The program (bus) layer a stinger takes beneath when the record names none (§2.6). */
export const STINGER_BUS_LAYER = 10;

/** The media producer's own take: the clip appears on its first frame; the program change is the beneath take. */
export const STINGER_TRANSITION = Object.freeze({ style: 'cut', duration: 0, easing: 'linear' });

const isObj = (v) => v != null && typeof v === 'object' && !Array.isArray(v);

/** A stinger failure with the HTTP-like code a command or a client write reports. */
export class StingerError extends Error {
  constructor(code, message) {
    super(message);
    this.name = 'StingerError';
    this.code = code;
  }
}

/**
 * A file as a path relative to the files root: `ograf/media/clip.mov` or `/files/ograf/media/clip%20a.mov`.
 * A `..`, an absolute path outside `/files/`, an empty segment or a Windows drive is refused. This is the same
 * rule `templates.js`'s `fileUri` applies; the backend repeats it against the real folder.
 */
export function stingerRelative(file) {
  let rel = typeof file === 'string' ? file.trim() : '';
  if (rel.startsWith('/files/')) {
    try {
      rel = decodeURIComponent(rel.slice('/files/'.length).split(/[?#]/)[0]);
    } catch {
      throw new StingerError(400, `file ${JSON.stringify(file)} is not a valid /files/ URL`);
    }
  }
  const parts = rel.split(/[\\/]/);
  if (!rel || rel.startsWith('/') || /^[a-z]:/i.test(rel) || parts.some((p) => p === '' || p === '.' || p === '..')) {
    throw new StingerError(400, `file ${JSON.stringify(file)} is not a path under the files folder`);
  }
  return rel;
}

/**
 * Why a stinger record cannot be used (a message), or null. Checks what the manifest's schema cannot: the file
 * path, the target layer (not the reserved stinger layer) and the fields of the `beneath` producer type.
 * `undefined` is a missing record; a caller that distinguishes "no preset" reads that first.
 */
export function stingerRecordProblem(record) {
  if (!isObj(record)) return 'a stinger is an object with a "file"';
  if (typeof record.file !== 'string' || !record.file.trim()) return 'a stinger needs "file"';
  try {
    stingerRelative(record.file);
  } catch (err) {
    return err.message;
  }
  if (record.cutPoint !== undefined && (!Number.isInteger(record.cutPoint) || record.cutPoint < 0)) {
    return '"cutPoint" must be a whole number of milliseconds, 0 or more';
  }
  if (record.mix !== undefined && (!Number.isFinite(record.mix) || record.mix < 0)) {
    return '"mix" must be a number of milliseconds, 0 or more';
  }
  if (record.layer !== undefined) {
    if (!Number.isInteger(record.layer) || record.layer < 1) return '"layer" must be an integer, 1 or more';
    if (record.layer >= STINGER_LAYER) {
      return `"layer" must be below ${STINGER_LAYER}, which is reserved for the stinger clip`;
    }
  }
  if (record.beneath !== undefined && record.beneath !== null) {
    const why = producerProblem(record.beneath);
    if (why) return `"beneath": ${why}`;
  }
  return null;
}

/** The media producer a stinger layer plays: the clip, cut in on its first frame. */
export function stingerProducer(file, transition = STINGER_TRANSITION) {
  return { type: 'media', file, transition: { ...transition } };
}

/**
 * The take plan of a record and the clip's live length. `startedAt` is the clip's hub-clock first frame and
 * `durationMs` its length, both from the layer's LayerLive record (the engine reports the media duration).
 * Throws a `StingerError` (422) for a clip whose length is not known. Returns:
 *   { file, durationMs, cutPoint, mix, transition, layer, beneath, producer, startedAt, cutAt, endAt }
 * `transition` is the take beneath the clip (`cut` or `mix` at `mix` ms); `producer` is the clip on the stinger
 * layer.
 */
export function planStinger(record, { durationMs, startedAt } = {}) {
  const bad = stingerRecordProblem(record);
  if (bad) throw new StingerError(400, bad);
  const duration = Number.isFinite(durationMs) ? Math.floor(durationMs) : 0;
  if (duration <= 0) throw new StingerError(422, 'the stinger clip has no readable length');
  if (!Number.isFinite(startedAt)) throw new StingerError(422, 'the stinger clip has no start time');
  const last = Math.max(0, duration - 1);
  const cutPoint = Number.isInteger(record.cutPoint) ? Math.min(record.cutPoint, last) : Math.floor(duration / 2);
  const mix = Math.min(
    Math.max(0, Number.isFinite(record.mix) ? Math.floor(record.mix) : 0),
    Math.max(0, duration - cutPoint),
  );
  return {
    file: record.file,
    durationMs: duration,
    cutPoint,
    mix,
    transition:
      mix > 0 ? { style: 'mix', duration: mix, easing: 'linear' } : { ...STINGER_TRANSITION },
    layer: Number.isInteger(record.layer) ? record.layer : STINGER_BUS_LAYER,
    beneath: record.beneath ?? null,
    producer: stingerProducer(record.file),
    startedAt,
    cutAt: startedAt + cutPoint,
    endAt: startedAt + duration,
  };
}
