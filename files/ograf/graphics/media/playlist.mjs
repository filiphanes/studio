// ===============================================================
// playlist.mjs — images and videos from a rundown file or an M3U playlist
//
// The file (`.rundown.json` or `.m3u`, see public/sequence.js) names the
// items and their lengths; this graphic shows them one after another with
// the transition, wraps when Loop is on and holds the last item when it is
// off. A rundown plays the cues that show an image or video file: each
// with its own transition (else the rundown's, else this graphic's), its
// length (`continue: end`; `follow` its wait; a cue that waits for GO holds
// until the next step) and the rundown's Loop. Next/previous are OGraf steps (playAction delta, and the
// prev/next custom actions with `v_step`), so the server keeps the step.
//
// Nothing here counts on its own: every step arrives with its origin on
// the hub clock (`v_timing.atEpoch`, and the renderer gives the graphic
// the hub clock), and the position is computed from that origin and the
// item lengths (positionAt). Two output windows, or a window that opens
// half way through, show the same item at the same point. A video on
// screen follows that timeline like a media channel does on a renderer
// page (MediaFollower): one seek when it is off by a jump, then small
// playbackRate nudges, so the decoder is never restarted to chase drift.
// ===============================================================
import BaseGraphic from '../_runtime.mjs';
import { DEFAULT_IMAGE_SECONDS, DEFAULT_TRANSITION_MS, itemDurations, kindOfItem, loadSequence, positionAt } from '@studio/sequence';
import { MediaFollower } from '@studio/media-follower';
import { playMedia, probeDuration } from '@studio/media-play';

const CSS = `
  .pl { position: absolute; inset: 0; overflow: hidden; background: #000; }
  .pl-frame { position: absolute; inset: 0; display: flex; align-items: center; justify-content: center; }
  .pl-frame img, .pl-frame video { width: 100%; height: 100%; display: block; object-fit: var(--pl-fit, contain); }
  .pl-frame.pl-pending { visibility: hidden; }
  .pl-hint { position: absolute; inset: 0; display: grid; place-items: center;
    color: rgba(255,255,255,.5); font: 1.2vw Arial, sans-serif; text-align: center; }
`;
const FITS = ['contain', 'cover', 'fill'];
const PRELOAD_MS = 2500; // the next item is decoded this long before its turn

// Keyframes per transition: [incoming, outgoing]; dip runs the two halves one after the other.
const MOTIONS = {
  fade: [[{ opacity: 0 }, { opacity: 1 }], null],
  dip: [[{ opacity: 0 }, { opacity: 1 }], [{ opacity: 1 }, { opacity: 0 }]],
  slide: [[{ transform: 'translateX(100%)' }, { transform: 'none' }], [{ transform: 'none' }, { transform: 'translateX(-100%)' }]],
  zoom: [[{ opacity: 0, transform: 'scale(1.08)' }, { opacity: 1, transform: 'none' }], null],
};

class Graphic extends BaseGraphic {
  constructor() {
    super();
    this.type = 'playlist';
    this.items = [];
    this.durations = [];
    this.seq = null; // the file's own settings: { loop, transition, transitionDuration } (null for an M3U)
    this.src = null; // the loaded playlist URL and image length, as one key
    this.anchor = null; // { index, at }: the step and its origin (hub ms)
    this.shown = null; // { index, start, frame }
    this.pending = null; // the preloaded next item { index, start, frame }
    this.tick = 0;
    this.raf = 0; // the shown video's follow loop
    this.follower = null;
    this.ready = Promise.resolve();
    this.stage.innerHTML = `<style>${CSS}</style><div class="pl"></div>`;
    this.box = this.q('.pl');
  }

  // ---- data ------------------------------------------------------------
  render() {
    const fit = this.get('fit', 'contain');
    this.box.style.setProperty('--pl-fit', FITS.includes(fit) ? fit : 'contain');
    const v = this.volume();
    for (const el of this.box.querySelectorAll('video')) el.volume = v;
    const key = `${String(this.get('playlist', '')).trim()}|${this.imageSeconds()}`;
    if (key !== this.src) this.reload();
  }

  imageSeconds() {
    const s = Number(this.get('imageDuration', DEFAULT_IMAGE_SECONDS));
    return s > 0 ? s : DEFAULT_IMAGE_SECONDS;
  }
  volume() {
    const v = Number(this.get('volume', 100));
    return Number.isFinite(v) ? Math.min(1, Math.max(0, v / 100)) : 1;
  }
  loop() {
    if (this.seq?.loop != null) return this.seq.loop; // a rundown's own Loop
    const v = this.get('loop', true);
    return !(v === false || v === 'false' || v === 0);
  }
  // The way into an item: its own transition, else the file's default, else this graphic's fields.
  transitionOf(index) {
    const item = this.items[index];
    const type = item?.transition ?? this.seq?.transition ?? String(this.get('transition', 'fade'));
    const own = item?.transitionDuration ?? this.seq?.transitionDuration;
    const ms = own ?? Number(this.get('transitionDuration', DEFAULT_TRANSITION_MS));
    return { type, ms: Math.max(0, Number(ms) || 0) };
  }

  // Read the playlist and the length of every item (a take reads the file again: it may have been edited).
  reload() {
    const url = String(this.get('playlist', '')).trim();
    const imageSeconds = this.imageSeconds();
    this.src = `${url}|${imageSeconds}`;
    const key = this.src;
    this.ready = (async () => {
      let seq = null;
      let error = '';
      if (url) {
        try {
          seq = await loadSequence(this.url(url));
        } catch (e) {
          error = `PLAYLIST — ${url} could not be read`;
        }
      }
      const items = seq?.items ?? [];
      const durations = await itemDurations(items, { imageSeconds, probe: probeDuration });
      if (key !== this.src) return; // a newer playlist took over while this one loaded
      this.items = items;
      this.durations = durations;
      this.seq = seq;
      this.reset();
      if (!items.length) this.hint(error || (url ? 'PLAYLIST — nothing to show (no image or video items)' : 'PLAYLIST — pick a rundown or a .m3u file'));
      else this.hint('');
      if (this.__playing) this.sync(false);
    })();
    return this.ready;
  }

  // An item that does not load may have been renamed (a rename updates the rundown file's cues): read the file
  // again, at most every few seconds, and take the new addresses of the same items without moving the timeline.
  refetch() {
    const url = String(this.get('playlist', '')).trim();
    if (!url || this.refetching || Date.now() - (this.refetchedAt || 0) < 3000) return;
    const key = this.src;
    this.refetching = (async () => {
      try {
        const seq = await loadSequence(this.url(url));
        const fresh = seq?.items ?? [];
        if (key !== this.src || fresh.length !== this.items.length) return; // edited, not renamed: the next take reads it
        this.items = this.items.map((item, i) => (fresh[i]?.url && fresh[i].url !== item.url ? { ...item, url: fresh[i].url } : item));
        for (const at of [this.shown, this.pending]) {
          const el = at?.frame.querySelector('img, video');
          const next = this.items[at?.index]?.url;
          if (el && next && el.getAttribute('src') !== next) el.src = next;
        }
      } catch (e) {
        /* still unreadable: the next take reports it */
      } finally {
        this.refetchedAt = Date.now();
        this.refetching = null;
      }
    })();
  }

  hint(text) {
    let el = this.box.querySelector('.pl-hint');
    if (!text) return el?.remove();
    if (!el) el = this.box.appendChild(Object.assign(document.createElement('div'), { className: 'pl-hint' }));
    el.textContent = text;
  }

  // ---- position --------------------------------------------------------
  where(now = this.clock()) {
    return this.anchor ? positionAt(this.durations, this.anchor, now, { loop: this.loop() }) : null;
  }

  // ---- OGraf actions ---------------------------------------------------
  async playAction(params) {
    const p = params || {};
    const at = this.momentOf(p);
    // A take (goto) reads the file again: it may have been edited since. A step keeps the loaded list.
    if ((p.goto != null || !this.__playing) && String(this.get('playlist', '')).trim()) this.reload();
    await this.ready;
    const n = this.items.length;
    const current = this.__playing ? (this.where(at)?.index ?? -1) : -1;
    let target = p.goto != null && p.goto !== '' ? parseInt(p.goto, 10) : current + (p.delta == null ? 1 : parseInt(p.delta, 10) || 0);
    if (!Number.isFinite(target)) target = 0;
    if (n) target = this.loop() ? ((target % n) + n) % n : Math.min(n - 1, Math.max(0, target));
    else target = 0;
    this.anchor = { index: target, at };
    const { goto, delta, ...rest } = p; // the base class must not step a deck of its own
    await super.playAction(rest);
    this.sync(!p.skipAnimation);
    return { statusCode: 200, currentStep: target };
  }

  async stopAction(params) {
    const res = await super.stopAction(params);
    clearTimeout(this.tick);
    this.tick = 0;
    this.unfollow();
    this.anchor = null;
    // The stage fades out first; then the pictures go and the sound stops.
    const out = this.__setOut = setTimeout(() => this.__setOut === out && !this.__playing && this.reset(), 1200);
    return res;
  }

  async dispose() {
    clearTimeout(this.tick);
    this.reset();
    return super.dispose();
  }

  // ---- frames ----------------------------------------------------------
  reset() {
    clearTimeout(this.tick);
    this.tick = 0;
    this.unfollow();
    for (const f of this.box.querySelectorAll('.pl-frame')) this.drop(f);
    this.shown = null;
    this.pending = null;
  }

  drop(frame) {
    const v = frame?.querySelector('video');
    if (v) {
      try {
        v.pause();
        v.removeAttribute('src');
        v.load();
      } catch (e) { /* ignore */ }
    }
    frame?.remove();
  }

  // A frame for an item: an image, or a video that seeks to the computed point once it can.
  frame(index, start, { hidden = false } = {}) {
    const item = this.items[index];
    const frame = document.createElement('div');
    frame.className = 'pl-frame' + (hidden ? ' pl-pending' : '');
    if (kindOfItem(item) === 'image') {
      const img = document.createElement('img');
      img.src = item.url;
      img.decoding = 'async';
      img.addEventListener('error', () => this.refetch(), { once: true });
      frame.appendChild(img);
    } else {
      const v = document.createElement('video');
      v.playsInline = true;
      v.preload = 'auto';
      v.volume = this.volume();
      v.src = item.url;
      v.addEventListener('error', () => this.refetch(), { once: true });
      // Preloaded: wait on the first frame; its turn starts it (follow).
      v.addEventListener('loadedmetadata', () => hidden && v.currentTime !== 0 && (v.currentTime = 0), { once: true });
      frame.appendChild(v);
    }
    this.box.appendChild(frame);
    return frame;
  }

  // The shown video follows the timeline every frame: the item is a media channel record that started at its
  // origin (hub ms), trimmed to its playlist length; MediaFollower decides seek, rate nudge, play or hold.
  follow() {
    this.unfollow();
    const shown = this.shown;
    const v = shown?.frame.querySelector('video');
    if (!v) return;
    this.follower = new MediaFollower();
    const length = Number.isFinite(this.durations[shown.index]) ? Number(this.durations[shown.index]) : 0; // 0: the file's own end
    const live = { file: this.items[shown.index]?.url, position: 0, startedAt: shown.start, speed: 1, loop: false, start: 0, end: length };
    const step = () => {
      this.raf = 0;
      if (!this.__playing || this.shown !== shown || !v.isConnected) return;
      if (v.readyState >= 1) {
        const a = this.follower.step({
          live,
          now: this.clock(),
          at: performance.now(),
          media: {
            src: v.getAttribute('src') || '',
            currentTime: v.currentTime,
            duration: Number.isFinite(v.duration) && v.duration > 0 ? v.duration : 0,
            paused: v.paused,
            seeking: v.seeking,
            readyState: v.readyState,
            playbackRate: v.playbackRate,
          },
        });
        if (a.pause && !v.paused) v.pause();
        if (a.seek != null && Math.abs(v.currentTime - a.seek) >= 0.001) {
          try {
            v.currentTime = a.seek;
          } catch (e) { /* not seekable yet */ }
        }
        if (a.rate != null && Math.abs(v.playbackRate - a.rate) >= 0.0005) v.playbackRate = a.rate;
        if (a.play) playMedia(v);
      }
      this.raf = requestAnimationFrame(step);
    };
    step();
  }

  unfollow() {
    if (this.raf) cancelAnimationFrame(this.raf);
    this.raf = 0;
    this.follower = null;
  }

  // Show what the timeline says now; the next call is scheduled for the item's end (sooner for the next item's
  // preload). The shown video's own timing is its follow loop.
  sync(animate = true) {
    clearTimeout(this.tick);
    this.tick = 0;
    if (!this.__playing || !this.items.length) return;
    const now = this.clock();
    const pos = this.where(now);
    if (!pos) return;
    const same = this.shown && this.shown.index === pos.index && this.shown.start === pos.start;
    if (!same) {
      if (this.shown && this.shown.index === pos.index && this.items.length === 1) {
        // One item looping: start it again in place, no transition onto itself.
        this.shown.start = pos.start;
        this.follow();
      } else {
        this.show(pos, animate);
      }
    }
    if (!this.raf) this.follow(); // played again before a stop's fade cleared the frames
    if (pos.end == null) return; // holding: the last item of a list that does not loop, or a cue that waits for GO
    this.preload(pos, now);
    const left = pos.end - now;
    let wait = left; // the item's end
    if (!this.pending && left > PRELOAD_MS) wait = Math.min(wait, left - PRELOAD_MS); // the next item's preload
    this.tick = setTimeout(() => this.sync(true), Math.max(16, wait));
  }

  preload(pos, now) {
    if (pos.end - now > PRELOAD_MS) return;
    const next = positionAt(this.durations, { index: pos.index, at: pos.start }, pos.end, { loop: this.loop() });
    if (!next || next.ended || (next.index === pos.index && this.items.length === 1)) return;
    if (this.pending && this.pending.index === next.index && this.pending.start === next.start) return;
    if (this.pending) this.drop(this.pending.frame);
    this.pending = { index: next.index, start: next.start, frame: this.frame(next.index, next.start, { hidden: true }) };
  }

  show(pos, animate) {
    const old = this.shown;
    let frame;
    if (this.pending && this.pending.index === pos.index && this.pending.start === pos.start) {
      frame = this.pending.frame;
      frame.classList.remove('pl-pending');
      this.box.appendChild(frame); // on top
    } else {
      if (this.pending) this.drop(this.pending.frame);
      frame = this.frame(pos.index, pos.start);
    }
    this.pending = null;
    this.shown = { index: pos.index, start: pos.start, frame };
    this.follow();

    const { type, ms } = this.transitionOf(pos.index);
    const motion = MOTIONS[type];
    // Late (a window that opened mid-item, a step that arrived late): the transition is already part way through.
    const late = Math.max(0, this.clock() - pos.start);
    if (!old || !animate || !motion || !ms || late >= ms) {
      if (old) this.drop(old.frame);
      return;
    }
    const [inKeys, outKeys] = motion;
    const dip = type === 'dip';
    const half = dip ? ms / 2 : ms;
    const run = (el, keys, delay) => {
      const a = el.animate(keys, { duration: half, delay, easing: 'ease-in-out', fill: 'both' });
      a.currentTime = late;
      return a;
    };
    run(frame, inKeys, dip ? half : 0);
    if (outKeys) run(old.frame, outKeys, 0);
    setTimeout(() => this.drop(old.frame), Math.max(0, ms - late) + 50);
  }
}

export default Graphic;
