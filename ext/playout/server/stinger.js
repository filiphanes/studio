/**
 * Stinger playback (STROM.md ST09, PLAYOUT.md T50): the record, its validation and the take plan. Pure: no bus,
 * no KV, no filesystem and no clock, so the timing logic is unit-testable without a hub.
 *
 * A stinger is a **compound take**, not a transition style. The record is a preset:
 *
 *   playout.<c>.stinger = { file, layout: auto|classic|matte, cutPoint?, mix?, layer?, beneath? }
 *
 * - `file` is a path under `STUDIO_FILES_DIR` (a `/files/…` hub URL is accepted and normalized). It is required.
 * - `layout` is `auto` by default. `auto` reads the analysis: a single picture is `classic`, a track-matte clip
 *   (`side_by_side`, `stacked`) is `matte`. `classic` and `matte` are explicit overrides. A mask-only clip has no
 *   graphic and needs the T34 matte compositor: it is refused here.
 * - `cutPoint` is an integer of ms into the clip. Without it, a classic clip cuts where its graphic covers the
 *   most (`coverPeakMs`, when the cover peak is at least half the frame), a matte clip where its matte crosses
 *   half way (`matteMidpointMs`). The middle of the clip is the last fallback.
 * - `mix` is the length of the take beneath the clip in ms; 0 (the default) is a cut. It is clamped so the mix
 *   ends with the clip.
 * - `layer` is the program layer the take beneath happens on; the bus layer 10 by default, never the reserved
 *   stinger layer.
 * - `beneath` is the Producer the program cuts to, or null: null takes the target layer's `next` with its
 *   `play` at the cut point (the `next` the layer holds then). A named producer is staged as the target's `next`
 *   while the clip plays.
 *
 * **Playback shape.** The clip plays on the reserved top layer `STINGER_LAYER` (2000, above every operator layer)
 * as a `media` producer with a cut. The program take beneath is scheduled at `clip.startedAt + cutPointMs` and
 * the stinger layer is cleared at `clip.startedAt + durationMs`. The layer machine (layer.js) does the actual
 * take: this module only resolves the plan. The backend owns the timers (hub clock) and the events.
 *
 * **Matte today.** The mixer has no per-pixel matte pass until T34 (`transition-style: sting`). A track-matte
 * clip is therefore played as the classic take it downgrades to in the engine's own plan: the graphic half
 * (left of a side-by-side clip, above a stacked one) is cropped out and scaled to the frame, and the program
 * changes at the matte midpoint. The matte half is not composited; that is T34's `sting` transition, not this
 * module's. A mask-only clip is refused rather than shown as a grey frame.
 */
import { producerProblem } from './interface.js';

/** The reserved top layer a stinger clip plays on. Clients cannot take it; `command.playout.stinger` does. */
export const STINGER_LAYER = 2000;

/** The program (bus) layer a stinger takes beneath when the record names none (§2.6). */
export const STINGER_BUS_LAYER = 10;

/** The record's layout values. `auto` resolves from the clip's analysis. */
export const STINGER_LAYOUTS = Object.freeze(['auto', 'classic', 'matte']);

/** The media producer's own take: the clip appears on its first frame; the program change is the beneath take. */
export const STINGER_TRANSITION = Object.freeze({ style: 'cut', duration: 0, easing: 'linear' });

const isObj = (v) => v != null && typeof v === 'object' && !Array.isArray(v);
const finite = (v) => (Number.isFinite(v) ? v : undefined);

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
 * rule `templates.js`'s `fileUri` applies; the analysis service repeats it against the real folder.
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
  if (record.layout !== undefined && !STINGER_LAYOUTS.includes(record.layout)) {
    return `"layout" must be one of ${STINGER_LAYOUTS.join(', ')}`;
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

/** The layout a record plays as: the explicit value, or the analysis (`auto`). */
export function resolveStingerLayout(layout, info) {
  if (layout === 'classic' || layout === 'matte') return layout;
  const detected = info?.detectedLayout;
  return detected === 'side_by_side' || detected === 'stacked' || detected === 'mask_only' ? 'matte' : 'classic';
}

/**
 * The cut point into the clip, in whole ms, clamped to the clip. `layout` is the resolved layout; `info` is the
 * `StingerClipInfo` from `gst.stinger.analyze`. An explicit `cutPoint` wins. Without one: a matte clip cuts at
 * the matte midpoint; a classic clip at the cover peak when the graphic covers at least half the frame; the
 * other signal, then the middle, are the fallbacks.
 */
export function resolveCutPoint(info, layout, cutPoint, durationMs = info?.durationMs) {
  const duration = Number.isFinite(durationMs) && durationMs > 0 ? durationMs : 0;
  const last = Math.max(0, Math.floor(duration) - 1);
  if (Number.isInteger(cutPoint) && cutPoint >= 0) return Math.min(cutPoint, last);
  const cover = finite(info?.coverPeakMs);
  const matte = finite(info?.matteMidpointMs);
  const peak = Number.isFinite(info?.coverPeak) ? info.coverPeak : 1;
  const chosen =
    layout === 'matte'
      ? (matte ?? (peak >= 0.5 ? cover : undefined))
      : (peak >= 0.5 ? cover : undefined) ?? matte;
  const value = chosen ?? Math.floor(duration / 2);
  return Math.min(Math.max(0, Math.floor(value)), last);
}

/** The layer transform a clip plays with: the graphic half of a track-matte clip, or the full frame. */
export function stingerTransform(info) {
  const detected = info?.detectedLayout;
  // A side-by-side clip is graphic left, matte right; a stacked clip is graphic top, matte bottom.
  const crop =
    detected === 'side_by_side'
      ? { left: 0, top: 0, right: 0.5, bottom: 0 }
      : detected === 'stacked'
        ? { left: 0, top: 0, right: 0, bottom: 0.5 }
        : { left: 0, top: 0, right: 0, bottom: 0 };
  return { x: 0, y: 0, width: 1, height: 1, anchorX: 0, anchorY: 0, rotation: 0, crop, opacity: 1 };
}

/** The media producer a stinger layer plays: the clip, cut in on its first frame. */
export function stingerProducer(file, transition = STINGER_TRANSITION) {
  return { type: 'media', file, transition: { ...transition } };
}

/**
 * The take plan of a record and its analysis. Throws a `StingerError` (422) for a clip no stinger can use.
 * Returns:
 *   { file, layout, detectedLayout, durationMs, cutPoint, mix, transition, layer, beneath, producer, transform }
 * `transition` is the take beneath the clip (`cut` or `mix` at `mix` ms); `producer` is the clip on the stinger
 * layer; `transform` is the layer transform that crops a track-matte clip.
 */
export function planStinger(record, info) {
  const bad = stingerRecordProblem(record);
  if (bad) throw new StingerError(400, bad);
  if (!isObj(info)) throw new StingerError(422, 'the stinger clip has no analysis');
  if (!Number.isFinite(info.durationMs) || info.durationMs <= 0) {
    throw new StingerError(422, 'the stinger clip has no readable length');
  }
  const detectedLayout = typeof info.detectedLayout === 'string' ? info.detectedLayout : 'classic';
  if (detectedLayout === 'mask_only') {
    throw new StingerError(422, 'a mask-only stinger has no graphic; it needs the matte compositor (T34)');
  }
  const layout = resolveStingerLayout(record.layout ?? 'auto', info);
  const durationMs = Math.floor(info.durationMs);
  const cutPoint = resolveCutPoint(info, layout, record.cutPoint, durationMs);
  const mix = Math.min(
    Math.max(0, Number.isFinite(record.mix) ? Math.floor(record.mix) : 0),
    Math.max(0, durationMs - cutPoint),
  );
  return {
    file: record.file,
    layout,
    detectedLayout,
    durationMs,
    cutPoint,
    mix,
    transition:
      mix > 0 ? { style: 'mix', duration: mix, easing: 'linear' } : { style: 'cut', duration: 0, easing: 'linear' },
    layer: Number.isInteger(record.layer) ? record.layer : STINGER_BUS_LAYER,
    beneath: record.beneath ?? null,
    producer: stingerProducer(record.file),
    transform: stingerTransform(info),
  };
}
