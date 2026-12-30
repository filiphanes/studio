/**
 * MediaFollower — the per-element transport state for a renderer page.
 *
 * A media channel is one shared clock: every page derives the same target from
 * `media.<channel>.live` and the hub clock. This class owns everything that is specific to one
 * <video>/<audio> element: the last command, a start that is being prepared and the last held/paused state.
 *
 * It is DOM-free on purpose. The renderer passes a snapshot of the element and applies the returned
 * actions, so the difficult part (seek vs. leave the decoder alone) has one implementation
 * and can be tested with a fake element in Node:
 *
 *   const follower = new MediaFollower();
 *   const actions = follower.step({
 *     live, now, at, frameRate, latency,
 *     media: { src, currentTime, duration, paused, ended, seeking, readyState, playbackRate },
 *   });
 *   // actions: { seek, rate, pause, play, playIn, active, retry, learned }
 *
 * `now` is the hub clock (ms), `at` is `performance.now()`, `latency` how long this browser takes from play() to moving
 * (ms). Actions:
 *   seek    seconds to assign to currentTime, or null
 *   rate    playbackRate to assign, or null
 *   pause   pause the element (the channel is paused/blank or at its out point, or the clip is being cued)
 *   play    start it once, `playIn` ms from now
 *   active  keep the animation-frame loop running
 *   retry   a held seek could not be issued yet (seeking/buffering); call step again shortly
 *   learned the latency this start showed (ms), or null: one sample, and single ones are far off
 *
 * **A start is cued.** The element waits, paused, on the frame it starts with, and play() comes `latency` ahead of the
 * moment the clock is there. A clip that starts now does so at `startedAt`, which the media backend sets a moment ahead
 * (its `startDelayMs`); one that has been running (a page that joins) is cued AHEAD of the clock and starts when that
 * catches up. An element that is not ready in time starts late. Once a clip plays it is left alone.
 *
 * The class never calls play() per frame: a clip the graphic paused itself (its trim or end) stays paused.
 */
import { MEDIA_SEEK_DRIFT, mediaElapsed, mediaLimit, mediaSync } from './media-channel.js';

const SEEK_COOLDOWN = 1200; // ms; never align a held frame back to back
const RESYNC_COOLDOWN = 10_000; // ms between two last-resort resyncs of a player that stalls
const START_LATE = 1; // s a clip may start behind the clock (it was loading) without losing its beginning
const AHEAD = 600; // ms ahead of the clock that a running clip is cued: time for the seek
const SOON = 20; // ms before play(): the rest is a timer's, more exact than a frame
const LEARN_AFTER = 700; // ms a start settles before it is measured
const LEARN_SAMPLES = 15;
const LEARN_MAX = 300; // ms; more is a stall

export class MediaFollower {
  constructor() {
    this.reset();
  }

  /** Forget the current element/command state (a new source, or a source shown again). */
  reset() {
    this.src = undefined;
    this.live = null; // the fields of the last record that place the clip
    this.held = false;
    this.seekAt = -Infinity;
    this.resyncAt = -Infinity;
    this.cue = null; // { pos, due, sought, tries }: a start being prepared
    this.started = null; // { at, latency, late: [] }: a start being measured, played `latency` ms ahead
  }

  /** Where the clip starts and when (show ms). */
  #plan(live, now, duration, tries = 0) {
    const origin = Number(live.startedAt) || 0;
    const fresh = tries === 0 && now - origin < START_LATE * 1000;
    const due = fresh ? origin : now + AHEAD;
    return { pos: mediaElapsed(live, due, duration), due, sought: false, tries };
  }

  /**
   * One sync decision.
   * @param {{ live: object, media: object, now: number, at: number, frameRate?: number, latency?: number }} input
   */
  step({ live, media, now, at, frameRate = 60, latency = 0 }) {
    const fps = Number(frameRate);
    const frame = 1 / (fps > 0 ? fps : 60);
    if (this.src !== media.src) {
      this.reset();
      this.src = media.src;
    }
    const next = mediaSync(live, now, media.currentTime, frameRate, media.duration);
    const speed = next.rate;
    const prev = this.live;
    const wasHeld = this.held;
    // A new origin or position is a command (a take again, a seek, play). A change of speed moves the origin too, but
    // not the clip.
    const moved = !!prev && (prev.startedAt !== live.startedAt || prev.position !== live.position) && (prev.speed === speed || prev.position !== live.position);
    this.live = { startedAt: live.startedAt, position: live.position, speed };
    this.held = next.held;

    const actions = { seek: null, rate: null, pause: false, play: false, playIn: 0, active: true, retry: false, learned: null };
    // The channel's own speed and nothing else, and only when it changes: a change of rate can be heard.
    if (media.playbackRate === undefined || Math.abs(media.playbackRate - speed) >= 0.0005) actions.rate = speed;
    const limit = mediaLimit(live, media.duration);
    const inside = (to) => Math.max(0, limit > 0 ? Math.min(to, limit - 0.02) : to);

    if (next.held) {
      this.cue = this.started = null;
      actions.pause = true;
      actions.active = false;
      if (next.seek) {
        if (!media.seeking && media.readyState >= 1 && (at - this.seekAt >= SEEK_COOLDOWN || Math.abs(next.drift) >= 2)) {
          this.seekAt = at;
          actions.seek = inside(next.target);
        } else actions.retry = true; // the renderer calls step again shortly
      }
      return actions;
    }

    if (next.ended) {
      const left = limit - media.currentTime;
      // A clip that started late plays its last moment too, instead of losing it.
      if (prev && !moved && !this.cue && !media.paused && left > 0.02 && left <= MEDIA_SEEK_DRIFT) return actions;
      this.cue = this.started = null;
      actions.pause = true;
      actions.active = false;
      if (limit > 0 && !media.seeking && media.readyState >= 1 && Math.abs(media.currentTime - limit) > 0.05) actions.seek = inside(limit);
      return actions;
    }

    const stalled = !this.cue && next.seek && !media.paused && !media.seeking && media.readyState >= 2 && at - this.resyncAt >= RESYNC_COOLDOWN;
    if (moved || wasHeld || stalled || (!prev && (media.paused || Math.abs(next.drift) >= START_LATE))) {
      if (stalled) this.resyncAt = at;
      this.started = null;
      this.cue = this.#plan(live, now, media.duration);
    }
    if (this.cue) return this.#prepare({ live, media, now, at, latency, frame, inside, actions });
    if (!media.paused && !media.seeking && media.readyState >= 2) actions.learned = this.#measure(next.drift / speed, at);
    return actions;
  }

  /** The start under way: to its frame, then play() at its moment. */
  #prepare({ live, media, now, at, latency, frame, inside, actions }) {
    let { cue } = this;
    if (!media.paused) actions.pause = true;
    if (media.readyState < 1) return actions;
    if (now - cue.due > START_LATE * 1000 && cue.tries < 2) cue = this.cue = this.#plan(live, now, media.duration, cue.tries + 1); // it took too long: aim again
    if (!cue.sought) {
      cue.sought = true;
      const to = inside(cue.pos);
      // A clip that has played seeks even to where it is: else what its sound still had buffered makes it start sooner.
      if (media.currentTime > 0 || to > frame / 2) {
        actions.seek = to;
        return actions;
      }
    }
    if (media.seeking || media.readyState < (now - cue.due > 3000 ? 2 : 3)) return actions;
    const wait = cue.due - now - latency;
    if (wait > SOON) return actions;
    actions.play = true;
    actions.playIn = Math.max(0, wait);
    this.cue = null;
    this.started = { at: at + actions.playIn, latency: cue.due - now - actions.playIn, late: [] };
    return actions;
  }

  /** The latency that a start showed, once it has settled; else null. */
  #measure(drift, at) {
    const { started } = this;
    if (!started || at - started.at < LEARN_AFTER) return null;
    started.late.push(drift * 1000);
    if (started.late.length < LEARN_SAMPLES) return null;
    this.started = null;
    const late = started.late.sort((a, b) => a - b)[LEARN_SAMPLES >> 1];
    const took = started.latency + late;
    return Math.abs(took) > LEARN_MAX ? null : Math.max(0, took);
  }
}

export default MediaFollower;
