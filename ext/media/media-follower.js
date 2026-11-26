/**
 * MediaFollower — the per-element transport state for a renderer page.
 *
 * A media channel is one shared clock: every page derives the same target from
 * `media.<channel>.live` and the hub clock. This class owns everything that is specific to one
 * <video>/<audio> element: the last target and when it was sampled, a pending seek after a target
 * jump, the seek cooldown, the playbackRate nudge throttle and the last held/paused state.
 *
 * It is DOM-free on purpose. The renderer passes a snapshot of the element and applies the returned
 * actions, so the difficult part (seek vs. nudge vs. leave the decoder alone) has one implementation
 * and can be tested with a fake element in Node:
 *
 *   const follower = new MediaFollower();
 *   const actions = follower.step({
 *     live, now, at, frameRate,
 *     media: { src, currentTime, duration, paused, ended, seeking, readyState, playbackRate },
 *   });
 *   // actions: { seek, rate, pause, play, active, retry }
 *
 * `now` is the hub clock (ms), `at` is `performance.now()`. Actions:
 *   seek    seconds to assign to currentTime, or null
 *   rate    playbackRate to assign, or null
 *   pause   pause the element (the channel is paused/blank or at its out point)
 *   play    start it once (a command moved the target while the graphic left it paused)
 *   active  keep the animation-frame loop running
 *   retry   a held seek could not be issued yet (seeking/buffering); call step again shortly
 *
 * The class never calls play() per frame: the graphic owns normal play/stop, and a per-frame retry
 * is what makes a video fight its own trim/end pause and stutter. It only resumes for a target jump.
 */
import { mediaLimit, mediaSync } from './media-channel.js';

const SEEK_COOLDOWN = 1200; // ms; never issue corrective seeks back to back
const RATE_INTERVAL = 1000; // ms between playbackRate nudges; frequent rate changes glitch audio
const JUMP_DRIFT = 0.25; // s of target movement that is not just the clock advancing

const clampSpeed = (value) => Math.max(0.25, Math.min(4, Number(value) || 1));

export class MediaFollower {
  constructor() {
    this.reset();
  }

  /** Forget the current element/command state (a new source, or a source shown again). */
  reset() {
    this.src = undefined;
    this.target = undefined;
    this.targetAt = 0;
    this.held = false;
    this.speed = undefined;
    this.rateAt = 0;
    this.seekAt = 0;
    this.seekWanted = false;
    this.rateForce = true;
  }

  /**
   * One sync decision.
   * @param {{ live: object, media: object, now: number, at: number, frameRate?: number }} input
   * @returns {{ seek: number|null, rate: number|null, pause: boolean, play: boolean, active: boolean, retry: boolean }}
   */
  step({ live, media, now, at, frameRate = 50 }) {
    const frame = 1 / (Number(frameRate) > 0 ? Number(frameRate) : 50);
    if (this.src !== media.src) {
      this.reset();
      this.src = media.src;
    }
    const next = mediaSync(live, now, media.currentTime, frameRate, media.duration);
    const start = Math.max(0, Number(live.start) || 0);
    const loopLimit = live.loop === true ? mediaLimit(live, media.duration) : 0;
    const loopSpan = loopLimit > start ? loopLimit - start : 0;

    // A one-frame target movement that is not simply the clock advancing is a command: a seek,
    // restart, a page that just joined, a source shown again. Track it once and queue one seek.
    const prevTarget = this.target;
    const dt = this.targetAt ? Math.max(0, at - this.targetAt) : 0;
    const speed = clampSpeed(live.speed);
    const speedChanged = this.speed !== speed;
    let jump = prevTarget === undefined;
    let resumeJump = false;
    if (!jump) {
      let delta = next.target - prevTarget;
      if (loopSpan > 0) {
        delta = ((delta % loopSpan) + loopSpan) % loopSpan;
        if (delta > loopSpan / 2) delta -= loopSpan;
      }
      const expected = (dt / 1000) * speed;
      jump = Math.abs(delta - expected) > JUMP_DRIFT;
      // A held target does not advance while the channel is paused, so a normal resume looks like
      // a jump when compared with the elapsed time. It is only a real command if the target itself
      // moved across the pause (a restart/seek at 0 instead of the held position).
      resumeJump = this.held && !next.held && Math.abs(delta) > JUMP_DRIFT;
    }
    const wasHeld = this.held;
    this.target = next.target;
    this.targetAt = at;
    this.held = next.held;
    this.speed = speed;
    if (speedChanged) this.rateForce = true;
    const resumed = wasHeld && !next.held;
    if (!next.held && ((jump && !wasHeld) || resumeJump)) this.seekWanted = true;
    if (resumed) {
      if (!resumeJump) this.seekWanted = false; // the held frame was already aligned
      this.rateForce = true;
    }

    const actions = { seek: null, rate: null, pause: false, play: false, active: true, retry: false };
    const seekable = !media.seeking && media.readyState >= 1;
    const canSeek = (drift) => seekable && (at - this.seekAt >= SEEK_COOLDOWN || Math.abs(drift) >= 2);
    const seekTo = (target) => {
      const limit = mediaLimit(live, media.duration);
      let to = Math.max(0, target);
      if (limit > 0) to = Math.min(to, Math.max(0, limit - 0.02));
      this.seekAt = at;
      this.rateAt = at;
      this.rateForce = false;
      return to;
    };
    const rateFor = (want, force) => {
      if (!force && at - this.rateAt < RATE_INTERVAL) return;
      this.rateAt = at;
      this.rateForce = false;
      if (media.playbackRate === undefined || Math.abs(media.playbackRate - want) >= 0.0005) actions.rate = want;
    };

    if (next.held) {
      actions.pause = true;
      actions.active = false;
      if (next.seek) {
        if (canSeek(next.drift)) actions.seek = seekTo(next.target);
        else actions.retry = true; // the renderer calls step again shortly
      }
      this.seekWanted = false;
      actions.rate = 1;
      return actions;
    }

    if (next.ended) {
      actions.pause = true;
      actions.active = false;
      const limit = mediaLimit(live, media.duration);
      if (limit > 0 && !media.seeking && media.readyState >= 1 && Math.abs(media.currentTime - limit) > 0.05) {
        this.seekAt = at;
        actions.seek = Math.max(0, limit - 0.02);
      }
      return actions;
    }

    if (media.seeking || media.readyState < 2) {
      // The decoder is seeking or has no current data. Play/stop is the graphic's, and a position
      // or rate correction here only restarts the seek / keeps a long clip buffering.
      return actions;
    }

    if (media.paused) {
      // The graphic may have paused deliberately (its own trim/end). Only a target command makes
      // us seek and start it again (restart after the end, a fresh page, a user seek).
      if (this.seekWanted) {
        if (Math.abs(next.drift) > frame / 2) {
          if (!canSeek(next.drift)) return actions; // keep it queued, retry next frame
          actions.seek = seekTo(next.target);
          actions.rate = speed;
        }
        this.seekWanted = false;
        actions.play = true;
        this.rateForce = true;
      }
      return actions;
    }

    let wanted = next.seek || this.seekWanted;
    if (wanted && Math.abs(next.drift) > frame / 2) {
      if (canSeek(next.drift)) {
        this.seekWanted = false;
        actions.seek = seekTo(next.target);
        actions.rate = speed; // start at the channel rate; the nudge follows
        return actions;
      }
      // A recent seek is still settling; keep the request and smooth the drift meanwhile.
    } else if (this.seekWanted || next.seek === false) {
      this.seekWanted = false;
    }
    rateFor(next.rate, speedChanged || resumed || this.rateForce);
    return actions;
  }
}

export default MediaFollower;
