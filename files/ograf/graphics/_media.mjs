// ===============================================================
// _media.mjs — shared engine for the still / video / audio cues
//
// One implementation of the operator media family: IMAGE, MEDIA IMAGE,
// VIDEO, MEDIA VIDEO, AUDIO, MEDIA AUDIO, MEDIA LOWER CLIP and MEDIA FROM
// URL are thin subclasses that only pick kind, box and fit. The engine owns:
//   - source resolution  (`file`, then `url`; data before the item)
//   - the picture surface (themed inline card or a full-frame box)
//   - the media element (makeMedia, loop, volume; audio plays in a hidden <video>)
//   - transport          (GO plays, PAUSE holds on air, STOP hides, currentTime seeks)
//   - the lower-band geometry (width/height, theme border/rounding)
//   - the auto type of the URL cue (extension → image / video / audio)
//   - the way from one file to the next: `fileTransition` { style, duration },
//     which a media channel's link brings along with the file. The new file is
//     loaded unseen, then the two change places (_transition.mjs); without it
//     the file is replaced in the element that is there.
//
// Everything theme-, transition- and dispose-related stays in
// BaseGraphic (_runtime.mjs); this file adds no module-level state.
// ===============================================================
import BaseGraphic, { truthy } from './_runtime.mjs';
import { isTransition, runTransition } from './_transition.mjs';
import { mediaKindOfFile } from '@studio/media-channel';
import { playMedia } from '@studio/media-play';

// `fit` vocabulary shared by the image and video surfaces.
const FITS = ['contain', 'cover', 'fill'];
const KINDS = ['image', 'video', 'audio'];
/** How long a transition waits for the next file before it goes on without it (ms). */
const LOAD_MS = 3000;

// The root element class per graphic id. Kept stable so the modules
// remain inspectable/testable by their long-standing class names.
const ROOTS = {
  image: 'ograf-MI',
  'media-image': 'ograf-MI',
  video: 'ograf-V',
  'media-video': 'ograf-MV',
  audio: 'ograf-MA',
  'media-audio': 'ograf-MA',
  'media-lower-clip': 'ograf-ML',
  'media-url': 'ograf-MU',
};

const HINTS = {
  video: 'MEDIA VIDEO — pick a file',
  'media-video': 'MEDIA VIDEO — pick a file',
  'media-lower-clip': 'MEDIA LOWER — pick a file',
  'media-url': 'MEDIA FROM URL — paste an image, video or audio address',
};

const HINT_CSS = `.ograf-media-hint { color: rgba(255,255,255,.5);
  font: 1.2vw Arial, sans-serif; text-align: center; }`;

const clamp = (v, min, max) => Math.min(max, Math.max(min, v));

export default class MediaGraphic extends BaseGraphic {
  // type   — the OGraf type id (also the theme-override key)
  // opts   — { kind: 'image'|'video'|'audio'|'auto', box: 'frame'|'lower'|'inline', fit }
  constructor(type, opts = {}) {
    super();
    const o = opts || {};
    this.type = String(type || 'media');
    this.__kindOpt = o.kind === 'auto' || KINDS.includes(o.kind) ? o.kind : 'video';
    this.__kind = this.__kindOpt === 'auto' ? 'video' : this.__kindOpt;
    this.__box = o.box === 'inline' || o.box === 'lower' ? o.box : 'frame';
    this.__fit = FITS.includes(o.fit) ? o.fit : 'contain';
    this.__paused = false;
    this.__appliedCurrentTime = undefined; // last currentTime target actually applied
    this.__change = null; // a transition: { old, next, end, begun }, `old` null when it comes in over nothing
    this.__loaded = false; // the first file of a page is shown at once: it was on air before the page was
    this.__rootSel = '.' + (ROOTS[this.type] || 'ograf-media');
    this.stage.innerHTML = this.__chrome();
  }

  // ================================================================
  // Protected helpers
  // ================================================================

  // The source field of the whole family: `file` (media cues) first,
  // then `url` (the URL-based cues), data before the captured item.
  // Empty values fall through, so a URL can stand in when no file is set.
  // Normalised through the runtime's asset-path rules.
  srcOf(data) {
    const d = data || {};
    const raw = [d.file, d.url, this.get('file'), this.get('url')].find((v) => v !== undefined && v !== null && String(v).trim() !== '') ?? '';
    return this.url(raw);
  }

  // The kind of an auto-type URL cue: the explicit Type field wins, else the
  // address's extension (`mediaKindOfFile` also ignores query strings and
  // fragments), and an unknown address is treated as video. The Type field is
  // there for extensionless image/audio URLs.
  kindOf(data) {
    if (this.__kindOpt !== 'auto') return this.__kindOpt;
    const d = data || {};
    const want = String(d.type !== undefined ? d.type : this.get('type', 'auto')).trim().toLowerCase();
    if (KINDS.includes(want)) return want;
    return mediaKindOfFile(this.srcOf(d)) || 'video';
  }

  // Transport fields shared by the media cues. `start`/`end` are trim points in seconds (end 0 =
  // the file's end), `speed` is playbackRate, `currentTime` seeks.
  trimOf(data) {
    const d = data || {};
    const rawStart = d.start !== undefined ? d.start : this.get('start', 0);
    const rawEnd = d.end !== undefined ? d.end : this.get('end', 0);
    const start = Math.max(0, parseFloat(rawStart) || 0);
    const end = Math.max(0, parseFloat(rawEnd) || 0);
    return end > 0 && end < start ? { start: end, end: start } : { start, end };
  }

  speedOf(data) {
    const d = data || {};
    const raw = d.speed !== undefined ? d.speed : this.get('speed', 1);
    const n = parseFloat(raw);
    return isNaN(n) ? 1 : Math.min(4, Math.max(0.25, n));
  }

  // Apply loop/volume/speed/trim to the current media element.
  applyVolumeLoop(data) {
    const el = this.mediaEl();
    if (!el) return;
    const d = data || {};
    const { start, end } = this.trimOf(d);
    const looping = truthy(d.loop !== undefined ? d.loop : this.get('loop'));
    el.loop = looping && !start && !end;
    el.playbackRate = this.speedOf(d);
    this.setMediaVolume(d.volume !== undefined ? d.volume : this.get('volume', 100));
    this.applyTrim(el, d);
  }

  applyTrim(el, data) {
    const { start, end } = this.trimOf(data);
    const looping = truthy(data?.loop !== undefined ? data.loop : this.get('loop'));
    el.__ografStart = start;
    el.__ografEnd = end;
    el.__ografLoop = looping;
    this.wirePendingSeek(el);
    try {
      if (el.readyState >= 1) {
        if (start > 0 && el.currentTime < start) this.seek(start, data);
        if (end > 0 && el.currentTime >= end) this.seek(looping ? start : Math.max(start, end - 0.05), data);
      }
    } catch (e) {
      /* not seekable yet */
    }
    if (el.__ografTrimWired) return;
    el.__ografTrimWired = true;
    this.on(el, 'timeupdate', () => {
      const stop = Number(el.__ografEnd) || 0;
      if (stop <= 0 || el.currentTime < stop - 0.02) return;
      if (el.__ografLoop) {
        try { el.currentTime = Number(el.__ografStart) || 0; } catch (e) { /* ignore */ }
        if (this.__playing && el.paused) playMedia(el);
      } else {
        try { el.pause(); } catch (e) { /* ignore */ }
      }
    });
  }

  // The current media element, a <video> for audio too (null before the first source).
  mediaEl() { return this.__mediaEl || null; }

  // `fit` field: contain | cover | fill; the lower band always covers.
  fitOf(data) {
    if (this.__box === 'lower') return 'cover';
    const d = data || {};
    const want = String(d.fit !== undefined ? d.fit : this.get('fit', this.__fit));
    return FITS.includes(want) ? want : this.__fit;
  }

  // A seek requested before the media metadata arrives waits for loadedmetadata instead of being
  // silently lost (the link's Position value can arrive with the source's initial load).
  wirePendingSeek(el) {
    if (el.__ografSeekWired) return;
    el.__ografSeekWired = true;
    this.on(el, 'loadedmetadata', () => {
      const pending = el.__ografPendingSeek;
      if (pending == null) return;
      el.__ografPendingSeek = null;
      try { el.currentTime = pending; } catch (e) { /* ignore */ }
    });
  }

  // Seek the media element to `sec`; ignored until the element exists. Clamped to the trim range.
  seek(sec, data) {
    const el = this.mediaEl();
    const s = parseFloat(sec);
    if (!el || isNaN(s)) return;
    const { start, end } = this.trimOf(data || {});
    const limit = Number(el.duration) > 0 ? Number(el.duration) : Infinity;
    const max = end > 0 ? end : limit;
    const target = Math.min(max, Math.max(start, s));
    this.wirePendingSeek(el);
    if (el.readyState < 1) {
      el.__ografPendingSeek = target;
      return;
    }
    try { el.currentTime = target; } catch (e) {
      el.__ografPendingSeek = target;
    }
  }

  // The currentTime field is a seek target, and the backend sends the whole source record on every
  // updateAction (a volume, loop or speed change included). Seeking to an unchanged target would
  // jump the picture back and fight the renderer's own transport sync, so apply it only on change.
  seekCurrentTime(data) {
    if (data?.currentTime === undefined || data.currentTime === null) return;
    if (this.__appliedCurrentTime === data.currentTime) return;
    this.__appliedCurrentTime = data.currentTime;
    this.seek(data.currentTime, data);
  }

  // ================================================================
  // Render
  // ================================================================

  render(data) {
    const d = data || {};
    const src = this.srcOf(d);
    const from = this.__shown();
    const way = this.get('fileTransition');
    const changes = this.__loaded && !!src && src !== (from?.getAttribute('src') ?? '');
    const goes = changes && this.__box !== 'inline' && isTransition(way);
    if (goes) this.__leave(from);
    else if (changes || !src) this.__endChange();
    if (this.__kindOpt === 'auto') this.__setKind(this.kindOf(d));
    if (this.__box === 'lower') this.__applyBand(d);
    if (this.__kind === 'image') this.__paintImage(d);
    else this.__syncMedia(d);
    if (goes) this.__enter(way);
  }

  // An auto-type cue changes kind (a URL edit can turn a video into an image): what showed the
  // old one goes, so a paused old source never keeps playing behind the new picture.
  __setKind(kind) {
    if (kind === this.__kind) return;
    this.clearMedia();
    this.q('.ograf-img')?.remove();
    this.__kind = kind;
    this.__showHint(true);
  }

  // ---- from one file to the next ---------------------------------------

  /** The element that shows the file: the image, or the media element. */
  __shown() {
    return this.__kind === 'image' ? this.q('.ograf-img') : this.mediaEl();
  }

  /** The element on screen makes room: it stays, and the next file gets an element of its own. */
  __leave(el) {
    const change = this.__change;
    let old = el;
    if (change && !change.begun) {
      // The file before this one never came on: what was on screen before it still is.
      old = change.old;
      this.__change = null;
      this.__drop(el);
    } else this.__endChange();
    this.__mediaEl = null;
    old?.classList.remove('ograf-img');
    // Off air there is nothing to leave: the picture comes in by itself.
    if (old && (!this.__playing || !old.getAttribute('src'))) {
      this.__drop(old);
      old = null;
    }
    this.__change = { old, next: null, begun: false, end: null };
  }

  /** The next file's element is there: once it can be drawn, the two change places. */
  __enter(way) {
    const change = this.__change;
    const next = (change.next = this.__shown());
    if (!next) return this.__endChange();
    next.style.visibility = 'hidden';
    const image = next.tagName === 'IMG';
    const drawn = image
      ? next.decode().catch(() => {})
      : new Promise((resolve) => {
          if (next.readyState >= 2) return resolve();
          for (const type of ['loadeddata', 'error']) next.addEventListener(type, resolve, { once: true });
        });
    if (!image) next.volume = 0;
    const late = new Promise((resolve) => (change.timer = setTimeout(resolve, LOAD_MS)));
    Promise.race([drawn, late]).then(() => {
      clearTimeout(change.timer);
      if (this.__change !== change) return; // another file, or off air, meanwhile
      change.begun = true;
      next.style.visibility = '';
      const { old } = change;
      // The sound goes over with the picture.
      const since = performance.now();
      const from = old?.volume ?? 0;
      const fade = setInterval(() => {
        const p = Math.min(1, (performance.now() - since) / way.duration);
        if (!image) next.volume = this.__level() * p;
        if (old && 'volume' in old) old.volume = from * (1 - p);
      }, 30);
      change.end = runTransition(next, old, way, {
        onEnd: () => {
          clearInterval(fade);
          if (this.__change === change) this.__change = null;
          if (!image) next.volume = this.__level();
          this.__drop(old);
        },
      });
    });
  }

  /** The volume field as an element takes it (0…1). */
  __level() {
    return clamp(Number(this.get('volume', 100)) / 100 || 0, 0, 1);
  }

  // While a file comes in, its volume is the transition's.
  setMediaVolume(v) {
    if (!this.__change?.next || this.__change.next !== this.mediaEl()) super.setMediaVolume(v);
  }

  /** A transition is over now: the new file stands alone. */
  __endChange() {
    const change = this.__change;
    if (!change) return;
    this.__change = null;
    clearTimeout(change.timer);
    if (change.end) return change.end();
    if (change.next) {
      change.next.style.visibility = '';
      if ('volume' in change.next) change.next.volume = this.__level();
    }
    this.__drop(change.old);
  }

  /** An element that has left the screen: out of the page, its decoder and its listeners let go. */
  __drop(el) {
    if (!el) return;
    this.__listeners = this.__listeners.filter((l) => {
      if (l.target !== el) return true;
      el.removeEventListener(l.type, l.fn, l.opts);
      return false;
    });
    if (typeof el.pause === 'function') {
      try {
        el.pause();
        el.removeAttribute('src');
        el.load();
      } catch (e) { /* ignore */ }
    }
    el.remove();
  }

  async load(params) {
    const r = await super.load(params);
    this.__loaded = true;
    return r;
  }

  __paintImage(d) {
    let img = this.q('.ograf-img');
    if (!img) {
      const root = this.q(this.__rootSel);
      if (!root) return;
      img = root.appendChild(Object.assign(document.createElement('img'), { className: 'ograf-img', alt: '' }));
    }
    const src = this.srcOf(d);
    if (src) {
      if (img.getAttribute('src') !== src) img.src = src;
    } else {
      img.removeAttribute('src');
    }
    img.style.display = src ? 'block' : 'none';
    this.__showHint(!src);
    // The frame's image takes the whole surface and `fit` scales the picture in it, a small one up too, like a video.
    // An inline card is as large as its picture while the whole picture is shown.
    const fit = this.fitOf(d);
    const fill = this.__box !== 'inline' || fit !== 'contain';
    img.style.objectFit = fit;
    img.style.width = fill ? '100%' : '';
    img.style.height = fill ? '100%' : '';
  }

  __syncMedia(d) {
    const root = this.q(this.__rootSel);
    if (!root) return;
    const src = this.srcOf(d);
    if (!src) {
      this.clearMedia();
      this.__paused = false;
      this.__showHint(true);
      return;
    }
    this.__showHint(false);
    const paused = truthy(d.paused !== undefined ? d.paused : this.get('paused'));
    let el = this.mediaEl();
    const previousSrc = el?.getAttribute('src') ?? '';
    if (!el) {
      el = this.makeMedia(this.__kind, src, false);
      root.appendChild(el);
      this.__appliedCurrentTime = undefined;
      if (d.currentTime !== undefined) this.seekCurrentTime(d);
      else {
        const { start } = this.trimOf(d);
        if (start > 0) this.seek(start, d);
      }
    } else if (el.getAttribute('src') !== src) {
      el.src = src;
      this.wirePendingSeek(el);
      el.__ografPendingSeek = null;
      this.__appliedCurrentTime = undefined;
      const { start } = this.trimOf(d);
      if (d.currentTime !== undefined) this.seekCurrentTime(d);
      else if (start > 0) this.seek(start, d);
    } else if (d.currentTime !== undefined) {
      this.seekCurrentTime(d);
    }
    if (this.__kind === 'video') el.style.objectFit = this.fitOf(d);
    this.applyVolumeLoop(d);
    // `paused` is the channel's hold control: freeze the item while it stays on air. A new source,
    // or a resume after the hold, plays only while the graphic itself is on air. This is what makes
    // switching media and pause/resume on a live link work.
    if (paused) {
      if (!el.paused) { try { el.pause(); } catch (e) { /* ignore */ } }
    } else if ((!previousSrc || previousSrc !== src || this.__paused) && this.__playing && el.paused) {
      // A source change or a resume after the channel's hold: restart from the trim-in point when
      // the item had reached its end, then play.
      const { start, end } = this.trimOf(d);
      const duration = Number.isFinite(el.duration) && el.duration > 0 ? el.duration : 0;
      const atEnd = (end > 0 && el.currentTime >= end - 0.02) || (duration && el.currentTime >= duration - 0.02);
      if (atEnd || el.ended) { try { el.currentTime = start; } catch (e) { /* not seekable yet */ } }
      playMedia(el);
    }
    this.__paused = paused;

  }

  __showHint(show) {
    const hint = this.q('.ograf-media-hint');
    if (hint) hint.style.display = show ? '' : 'none';
  }

  // Lower band: width (20-92vw of the 4vw-inset area) and height (vh).
  __applyBand(d) {
    const w = parseFloat(d.width !== undefined ? d.width : this.get('width', 70));
    const h = parseFloat(d.height !== undefined ? d.height : this.get('height', 26));
    this.style.setProperty('--ograf-ML-w', clamp(isNaN(w) ? 70 : w, 20, 92) + 'vw');
    this.style.setProperty('--ograf-ML-h', clamp(isNaN(h) ? 26 : h, 5, 90) + 'vh');
  }

  // ================================================================
  // Position — frame and lower boxes fill the stage; only the inline
  // card uses the theme's position/margin overlay.
  // ================================================================

  applyPosition() {
    if (this.__box === 'inline') { super.applyPosition(); return; }
    if (!this.stage) return;
    const st = this.stage.style;
    st.margin = '0';
    st.padding = '0';
    st.alignItems = 'stretch';
    st.justifyContent = 'stretch';
    st.width = '100%';
    st.height = '100%';
    st.textAlign = '';
  }

  // ================================================================
  // Transport
  // ================================================================

  async playAction(params) {
    const r = await super.playAction(params);
    const el = this.mediaEl();
    if (el) {
      if (truthy(this.get('paused'))) {
        // The channel holds this item on air: show the held frame, do not resume playback.
        try { el.pause(); } catch (e) { /* ignore */ }
        return r;
      }
      const { start, end } = this.trimOf(this.__data);
      const duration = Number.isFinite(el.duration) && el.duration > 0 ? el.duration : 0;
      const atEnd = (end > 0 && el.currentTime >= end - 0.02) || (duration && el.currentTime >= duration - 0.02);
      if (atEnd || el.ended) {
        try { el.currentTime = start; } catch (e) { /* not seekable yet */ }
      }
      this.applyVolumeLoop(this.__data);
      await playMedia(el);
    }
    return r;
  }

  async stopAction(params) {
    this.__endChange();
    const el = this.mediaEl();
    if (el && typeof el.pause === 'function') {
      try { el.pause(); } catch (e) { /* ignore */ }
    }
    return super.stopAction(params);
  }

  async updateAction(params) {
    const r = await super.updateAction(params);
    const d = (params && params.data) || {};
    const el = this.mediaEl();
    if (el) {
      this.seekCurrentTime(d); // super.updateAction's render may have applied it already
      this.applyVolumeLoop(d);
    }
    return r;
  }

  // ================================================================
  // Chrome (built once per instance; source changes reuse it)
  // ================================================================

  __chrome() {
    const cls = this.__rootSel.slice(1);
    const hint = HINTS[this.type] || 'NO MEDIA';

    if (this.__box === 'inline' && this.__kind === 'image') {
      return `
        <style>
          .ograf-img { display: block; max-width: 100%; max-height: 100%;
                       object-fit: contain; margin: auto; }
        </style>
        <div class="ograf-card"><img class="ograf-img" alt=""></div>`;
    }

    if (this.__box === 'lower') {
      return `
        <style>
          .${cls} { position: absolute; left: 4vw; right: 4vw; bottom: 5vh;
                    width: var(--ograf-ML-w, 70vw); height: var(--ograf-ML-h, 26vh);
                    margin-inline: auto; display: flex; align-items: stretch;
                    justify-content: center; overflow: hidden; isolation: isolate;
                    background-color: var(--ograf-bg-color, #111);
                    border-radius: var(--ograf-rounding, 0);
                    border-style: solid; border-color: var(--ograf-border-color, #777);
                    border-width:
                      calc(var(--ograf-border-size, .5vw) * var(--ograf-border-top, 0))
                      calc(var(--ograf-border-size, .5vw) * var(--ograf-border-right, 0))
                      calc(var(--ograf-border-size, .5vw) * var(--ograf-border-bottom, 0))
                      calc(var(--ograf-border-size, .5vw) * var(--ograf-border-left, 0));
                    box-sizing: border-box; }
          .${cls} video { position: absolute; inset: 0; width: 100%; height: 100%; object-fit: cover; display: block; }
          ${HINT_CSS}
        </style>
        <div class="${cls}"><div class="ograf-media-hint">${hint}</div></div>`;
    }

    if (this.__kind === 'audio') {
      // Audio cues have no chrome: the element is parked in an inert box.
      return `
        <style>
          .${cls} { position: absolute; inset: 0; pointer-events: none; }
          .${cls} video { display: none; }
        </style>
        <div class="${cls}"></div>`;
    }

    // The frame holds one element, an image or a video, and two over each other while they change places.
    return `
      <style>
        .${cls} { position: absolute; inset: 0; display: flex; align-items: center;
                  justify-content: center; overflow: hidden; isolation: isolate; }
        .${cls} img, .${cls} video { position: absolute; inset: 0; width: 100%; height: 100%; object-fit: contain; display: block; }
        ${HINT_CSS}
      </style>
      <div class="${cls}">${this.__kindOpt === 'image' ? '' : `<div class="ograf-media-hint">${hint}</div>`}</div>`;
  }

  // ================================================================
  // Dispose — the base clears the media element; the band vars live on this instance.
  // ================================================================

  async dispose() {
    this.__endChange();
    this.clearMedia();
    try {
      this.style.removeProperty('--ograf-ML-w');
      this.style.removeProperty('--ograf-ML-h');
    } catch (e) { /* detached */ }
    return super.dispose();
  }
}
