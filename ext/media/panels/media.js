/**
 * Media panel: control a media channel's file, transport and settings.
 *
 * The panel is deliberately independent of OGraf: it only owns `media/<channel>/live` and its
 * commands. The playhead is derived from the record's playback origin and the hub clock; whether
 * (and which) OGraf sources consume the channel is not its concern.
 */
export const icon = 'media'; // the panel menu reads this literal (core/src/manifest.rs discover_panels)
export const role = 'browse';
import { idFrom } from '@studio/keyexpr';
import { contributions, onExtensionsChange } from '@studio/extensions';
import { iconEl } from '@studio/ui-kit';
import {
  MEDIA_CHANNEL_KINDS,
  channelAccepts,
  formatMediaTime,
  isMediaFile,
  mediaElapsed,
  mediaEnded,
  mediaKindOfFile,
  mediaTitle,
} from '@studio/media-channel';
import { isM3uFile } from '@studio/m3u';
import { DEFAULT_IMAGE_SECONDS, loadPlaylist, loadSequence, playlistSeconds, playlistTitle } from '@studio/sequence';
import { probeDuration } from '@studio/media-play';
import { formatDuration } from '@studio/schema-form';
import { clamp } from '@studio/util';
import { MIN_TRIM, createTimeline, round1 } from '../timeline.js';

const CSS = `
.md-panel { outline:none; position:relative; }
.md-card { cursor:pointer; outline:none; user-select:none; -webkit-user-select:none; content-visibility:auto; contain-intrinsic-size:auto 116px; }
.md-card:hover { border-color:var(--border-strong); }
.md-card:focus-visible { outline:2px solid var(--accent); outline-offset:-2px; }
/* On air: one even 2px red frame on every side, drawn above the thumbnail (which is positioned and would cover
   an outline or inset shadow); it sits over the card's own 1px border. */
.md-card { position:relative; }
.md-card.live { border-color:var(--tally); background:color-mix(in srgb, var(--tally) 10%, var(--panel-2)); }
.md-card.live::after { content:''; position:absolute; inset:-1px; border:2px solid var(--tally); pointer-events:none; z-index:2; }
.md-card.loaded { border-color:color-mix(in srgb, var(--warn) 45%, var(--border)); }
/* The transparency checker (8px squares) is a conic pattern so it can take the theme's variables. */
.md-thumb { position:relative; aspect-ratio:16/9; overflow:hidden; background-color:var(--panel);
  background-image:conic-gradient(var(--panel-2) 25%, transparent 0 50%, var(--panel-2) 0 75%, transparent 0);
  background-size:16px 16px; }
.md-thumb img { position:absolute; inset:0; width:100%; height:100%; object-fit:contain; pointer-events:none; -webkit-user-drag:none; }
.md-thumb .md-icon { position:absolute; inset:0; display:grid; place-items:center; color:var(--text-faint); }
.md-badge { position:absolute; right:3px; bottom:3px; font:10px/1 var(--mono); padding:2px 4px; border-radius:0; background:rgba(0,0,0,.68); color:var(--text); }
.md-meta { min-width:0; }
.md-name { min-width:0; }
.md-sub { min-width:0; }
.md-folder { display:flex; align-items:center; gap:6px; }
.md-playlist.drop-target { border-color:var(--accent); }
.md-folder .md-icon { font-size:23px; }
.md-transport { flex:none; border-bottom:1px solid var(--border); background:var(--panel); padding:4px 6px 5px; display:flex; flex-direction:column; gap:4px; }
.md-trow { display:flex; align-items:center; flex-wrap:wrap; gap:1px; min-width:0; }
.md-title { flex:1; min-width:0; font-size:13px; font-weight:600; overflow:hidden; text-overflow:ellipsis; white-space:nowrap; }
.md-time { flex:none; font:11.5px var(--mono); color:var(--text-faint); font-variant-numeric:tabular-nums; }
.md-now { color:var(--text); font-weight:600; }
/* Full-width trim timeline: dimmed out-of-trim rail, accent in-range band, draggable in/out
   markers and a playhead. Every part is one rail, so the markers read as one control. */
.md-tl { position:relative; min-width:0; padding:0 1px; }
.md-tl-rail { position:relative; height:21px; border-radius:0; background:var(--bg-deep); border:1px solid var(--border); }
/* A separate seek slider over the rail keeps the ARIA sliders siblings (no focusable children), while
   the visual markers stay above it. */
.md-tl-seek { position:absolute; inset:0; z-index:1; border-radius:0; cursor:pointer; touch-action:none; outline:none; }
.md-tl-seek:focus-visible { outline:2px solid var(--accent); outline-offset:-2px; }
/* Opaque on purpose: the kept band must cover the trimmed-away parts. */
.md-tl-range { position:absolute; top:2px; bottom:2px; border-radius:0; pointer-events:none;
  background:color-mix(in srgb, var(--accent) 16%, var(--bg-deep));
  outline:1px solid color-mix(in srgb, var(--accent) 40%, transparent); outline-offset:-1px; }
.md-tl-fill { position:absolute; top:2px; bottom:2px; border-radius:0; pointer-events:none;
  background:color-mix(in srgb, var(--accent) 34%, var(--bg-deep)); }
.md-tl-head { position:absolute; top:0; bottom:0; width:2px; margin-left:-1px; pointer-events:none; background:var(--text); }
.md-tl-head::after { content:''; position:absolute; top:-1px; left:50%; width:7px; height:7px; border-radius:0;
  transform:translateX(-50%); background:var(--text); }
.md-tl-handle { position:absolute; z-index:2; top:1px; bottom:1px; width:12px; margin-left:-6px; box-sizing:border-box; border-radius:0;
  background:var(--accent); cursor:ew-resize; touch-action:none; outline:none; display:grid; place-items:center; }
.md-tl-handle:hover, .md-tl-handle:focus-visible, .md-tl-handle.dragging { background:color-mix(in srgb, var(--accent) 80%, var(--text)); outline:2px solid color-mix(in srgb, var(--accent) 50%, transparent); outline-offset:-2px; }
/* The visual grip stays narrow; the hit area is twice as wide so a marker is easy to catch. */
.md-tl-handle::before { content:''; position:absolute; inset:-3px -6px; }
.md-tl-grip { width:1px; height:9px; pointer-events:none; background:rgba(255,255,255,.85); }
.md-tl-tips { position:relative; height:12px; margin-top:1px; }
.md-tl-tip { position:absolute; top:0; transform:translateX(-50%); font:11px var(--mono); color:var(--text-dim);
  white-space:nowrap; pointer-events:none; font-variant-numeric:tabular-nums; }
.md-tl-tip.edge-l { transform:none; }
.md-tl-tip.edge-r { transform:translateX(-100%); }
.md-tl.empty .md-tl-range, .md-tl.empty .md-tl-fill, .md-tl.empty .md-tl-head,
.md-tl.empty .md-tl-handle, .md-tl.empty .md-tl-tip { display:none; }
.md-tl.empty .md-tl-rail, .md-tl.empty .md-tl-seek { cursor:default; }
.md-tl.dragging, .md-tl.dragging * { cursor:ew-resize !important; }
.md-vol-pop { position:fixed; inset:auto; margin:0; padding:8px 5px 5px; border:1px solid var(--border-strong); border-radius:0;
  background:var(--panel); color:var(--text); box-shadow:0 6px 18px rgba(0,0,0,.45); }
.md-vol-pop:popover-open { display:flex; flex-direction:column; align-items:center; gap:4px; }
.md-vol { display:block; width:18px; height:110px; margin:0; writing-mode:vertical-lr; direction:rtl; accent-color:var(--accent); }
.md-vol-val { font:10.5px/1 var(--mono); color:var(--text-dim); font-variant-numeric:tabular-nums; }
.md-drag { position:absolute; inset:6px; border:1px dashed var(--accent); border-radius:0; background:color-mix(in srgb, var(--accent) 10%, transparent); display:grid; place-items:center; font:600 13px var(--sans); color:var(--text); pointer-events:none; z-index:5; }
.md-drag[hidden] { display:none; }
`;

export function mount(el, ctx) {
  const { van, t } = ctx;
  const { div, span, input } = van.tags;
  const files = ctx.files.in('ograf'); // the shared media store (files/ograf/media/…); no OGraf runtime state
  ctx.ui.injectCss('media-panel', CSS);

  const channels = van.state([]);
  const live = van.state(null);
  const entries = van.state([]);
  const loading = van.state(false);
  let channelId = ctx.state.get().channel ?? null;
  let dir = ctx.state.get().dir ?? '';
  let query = '';
  let liveOff = null;
  let lastVolume = Math.max(0, Math.min(100, Number(ctx.state.get().volume) || 100));
  const posters = new Map(); // url → probe task { kind, run, listeners, src?, duration?, error? }
  const durations = new Map(); // url → seconds, from a metadata-only probe of the live file
  const posterQueue = [];
  const durationPending = new Set();
  let durationFor = null; // live file whose duration was already reported to the backend
  let posterActive = 0;
  const posterVideos = new Set();
  const audioProbes = new Set();
  let thumbObserver = null;
  let thumbStarts = new WeakMap(); // card element → the queueing step its observation runs
  let disposed = false;

  const channel = () => channels.val.find((c) => c.id === channelId) ?? null;
  const chId = () => `media/${channelId}`;
  const kindOf = (item) => mediaKindOfFile(item?.name ?? item?.url ?? '');
  const liveFile = () => live.val?.file ?? null;

  // ── file listings ───────────────────────────────────────────────────
  const currentPath = () => (dir ? `media/${dir}` : 'media');
  const folderName = (entry) => String(entry?.path ?? entry?.name ?? '').replace(/^media\/?/, '');
  const isDir = (entry) => entry?.type === 'dir';
  const fileEntries = () => entries.val.filter((x) => !isDir(x) && isMediaFile(x.name));
  const dirEntries = () => entries.val.filter(isDir);
  const visibleFiles = () => {
    const q = query.toLowerCase();
    const ch = channel();
    return fileEntries().filter((x) => (!ch || channelAccepts(ch.kind, kindOf(x))) && (!q || x.name.toLowerCase().includes(q)));
  };

  let dirLoads = 0; // only the newest listing may render; a stale one must not leave its probes behind
  async function loadDir() {
    const run = ++dirLoads;
    loading.val = true;
    resetThumbs();
    cancelQueuedThumbTasks();
    try {
      const list = await files.list(currentPath());
      if (run !== dirLoads) return;
      entries.val = (Array.isArray(list) ? list : []).sort((a, b) => Number(isDir(b)) - Number(isDir(a)) || a.name.localeCompare(b.name, undefined, { numeric: true }));
    } catch {
      if (run !== dirLoads) return;
      entries.val = [];
    } finally {
      if (run === dirLoads) {
        loading.val = false;
        renderGrid();
      }
    }
  }

  // ── poster / duration probes (lazy, no ffmpeg) ──────────────────────
  // One shared queue runs at most two probes at once; cards subscribe to a task and are called back when
  // it settles, so no card polls. Audio only needs the metadata probe; video also captures a frame.
  const POSTER_CACHE_MAX = 150;
  const PROBE_ACTIVE_MAX = 2;

  // Cap the data-URL cache; never evict a running probe or the file the playhead reads.
  function trimPosters() {
    if (posters.size <= POSTER_CACHE_MAX) return;
    for (const [url, task] of posters) {
      if (posters.size <= POSTER_CACHE_MAX) return;
      if (url === liveFile()) continue; // the playhead still reads this duration
      if (task.src || task.duration || task.error) posters.delete(url);
    }
  }

  function queueThumbTask(url, kind) {
    const cached = posters.get(url);
    if (cached) return cached;
    const task = {
      url,
      kind,
      run: kind === 'video' ? capturePoster : (u) => probeFileDuration(u, 'audio'),
      listeners: new Set(),
    };
    posters.set(url, task);
    trimPosters();
    posterQueue.push(task);
    pumpThumbTasks();
    return task;
  }

  function pumpThumbTasks() {
    while (!disposed && posterActive < PROBE_ACTIVE_MAX && posterQueue.length) {
      const task = posterQueue.shift();
      posterActive++;
      Promise.resolve()
        .then(() => task.run(task.url))
        .then(
          (result) => settleThumbTask(task, typeof result === 'number' ? { duration: result } : result),
          () => settleThumbTask(task, { error: true }),
        )
        .finally(() => {
          posterActive--;
          pumpThumbTasks();
        });
    }
  }

  function settleThumbTask(task, patch) {
    Object.assign(task, patch);
    if (!disposed) {
      for (const fn of task.listeners) {
        try {
          fn(task);
        } catch {
          /* a card listener must not stall the queue */
        }
      }
    }
    task.listeners.clear();
    trimPosters();
  }

  // Sync runs now when the task already settled, else on completion. An in-flight probe may still finish
  // into a card that a re-render detached; that result stays cached for the card that replaced it.
  function attachThumbTask(task, box, sync) {
    if (task.src || task.duration || task.error) {
      sync(task);
      return;
    }
    task.listeners.add((done) => {
      if (box.isConnected) sync(done);
    });
  }

  function observeThumb(target, start) {
    if (!start) return;
    if (!thumbObserver) {
      start(); // no IntersectionObserver: queue as soon as the card is built
      return;
    }
    thumbStarts.set(target, start);
    thumbObserver.observe(target);
  }

  // A folder change drops probes that have not started; in-flight probes finish without touching detached cards.
  function cancelQueuedThumbTasks() {
    for (const task of posterQueue) {
      task.listeners.clear();
      if (posters.get(task.url) === task) posters.delete(task.url);
    }
    posterQueue.length = 0;
    trimPosters();
  }

  // Metadata only: a live URL may be cross-origin, so no canvas and no frame decode. This is also
  // much cheaper than a poster when only the duration is missing.
  function probeFileDuration(url, kind) {
    return new Promise((resolve, reject) => {
      const el = document.createElement(kind === 'audio' ? 'audio' : 'video');
      (kind === 'audio' ? audioProbes : posterVideos).add(el);
      el.style.cssText = 'position:fixed;left:-10000px;top:0;width:1px;height:1px;opacity:0;pointer-events:none';
      document.body.append(el);
      let done = false;
      const finish = (fn, value) => {
        if (done) return;
        done = true;
        clearTimeout(timer);
        try {
          el.removeAttribute('src');
          el.load();
        } catch {
          /* ignore */
        }
        (kind === 'audio' ? audioProbes : posterVideos).delete(el);
        el.remove();
        fn(value);
      };
      const timer = setTimeout(() => finish(reject, new Error('metadata timeout')), 8000);
      el.preload = 'metadata';
      el.onloadedmetadata = () => {
        const duration = Number.isFinite(el.duration) && el.duration > 0 ? el.duration : 0;
        if (duration) finish(resolve, duration);
        else finish(reject, new Error('unknown duration'));
      };
      el.onerror = () => finish(reject, new Error('unsupported media'));
      el.src = url;
    });
  }

  function capturePoster(url) {
    return new Promise((resolve, reject) => {
      const video = document.createElement('video');
      posterVideos.add(video);
      // A detached <video> may never fetch in Chromium; keep it in the DOM but invisible while
      // decoding one frame.
      video.style.cssText = 'position:fixed;left:-10000px;top:0;width:1px;height:1px;opacity:0;pointer-events:none';
      document.body.append(video);
      let done = false;
      const finish = (fn, value) => {
        if (done) return;
        done = true;
        clearTimeout(timer);
        try {
          video.pause();
          video.removeAttribute('src');
          video.load();
        } catch {
          /* ignore */
        }
        posterVideos.delete(video);
        video.remove();
        fn(value);
      };
      const timer = setTimeout(() => finish(reject, new Error('metadata timeout')), 8000);
      video.preload = 'auto';
      video.muted = true;
      video.playsInline = true;
      video.src = url;
      let duration = 0;
      const draw = () => {
        try {
          const canvas = document.createElement('canvas');
          canvas.width = 320;
          canvas.height = 180;
          const c = canvas.getContext('2d');
          c.fillStyle = '#101114';
          c.fillRect(0, 0, 320, 180);
          const vw = video.videoWidth || 16;
          const vh = video.videoHeight || 9;
          const scale = Math.max(320 / vw, 180 / vh);
          c.drawImage(video, (320 - vw * scale) / 2, (180 - vh * scale) / 2, vw * scale, vh * scale);
          finish(resolve, { src: canvas.toDataURL('image/jpeg', 0.72), duration });
        } catch (err) {
          finish(reject, err);
        }
      };
      video.onerror = () => finish(reject, new Error('unsupported media'));
      video.onloadedmetadata = () => {
        duration = Number.isFinite(video.duration) && video.duration > 0 ? video.duration : 0;
      };
      video.onloadeddata = () => {
        if (video.videoWidth && video.videoHeight) {
          try {
            video.currentTime = duration ? Math.min(0.5, duration * 0.05) : 0;
          } catch {
            /* ignore */
          }
          /* draw on the next frame, when the seek has produced a picture */
          if (typeof video.requestVideoFrameCallback === 'function') video.requestVideoFrameCallback(() => draw());
          else video.onseeked = draw;
        } else {
          draw();
        }
      };
    });
  }

  function thumbFor(entry) {
    const kind = kindOf(entry);
    const box = div({ class: 'md-thumb' });
    const image = (src) => van.tags.img({ src, alt: '', loading: 'lazy', decoding: 'async' });
    let start = null;
    if (kind === 'image') {
      box.append(image(entry.url));
    } else if (kind === 'video') {
      const icon = div({ class: 'md-icon' }, iconEl('play', { size: 22 }));
      const badge = span({ class: 'md-badge', hidden: true });
      box.append(icon, badge);
      const sync = (task) => {
        if (!task.src) return;
        icon.remove();
        box.prepend(image(task.src));
        if (task.duration) {
          badge.textContent = formatMediaTime(task.duration);
          badge.hidden = false;
        }
      };
      const cached = posters.get(entry.url);
      if (cached) attachThumbTask(cached, box, sync);
      else start = () => attachThumbTask(queueThumbTask(entry.url, 'video'), box, sync);
    } else if (kind === 'audio') {
      const badge = span({ class: 'md-badge', hidden: true });
      box.append(div({ class: 'md-icon' }, iconEl('lyrics', { size: 22 })), badge);
      const sync = (task) => {
        if (!task.duration) return;
        badge.textContent = formatMediaTime(task.duration);
        badge.hidden = false;
      };
      const cached = posters.get(entry.url);
      if (cached) attachThumbTask(cached, box, sync);
      else start = () => attachThumbTask(queueThumbTask(entry.url, 'audio'), box, sync);
    }
    return { el: box, start };
  }

  // ── channel parameters ──────────────────────────────────────────────
  // State is the interface: taking a file, seeking, trimming, loop, volume and speed are writes of the
  // channel's parameters (media/<channel>/<param>), which the backend applies for every station. Fast
  // controls (the scrubber, sliders) use latest-wins writes, one write in flight. The relative transport
  // changes (play/pause, stop, restart) are backend commands.
  const toastError = (err) => ctx.toast?.(t('error', { error: err.message }), 'error');
  const paramError = (err) => t('error', { error: err.message });
  const param = (name, value, { fast = false } = {}) => {
    if (!channelId) return Promise.resolve();
    return ctx.kv.write(`media/${channelId}/${name}`, value, { latest: fast, message: paramError });
  };

  const hubNow = () => (typeof ctx.bus?.now === 'function' ? ctx.bus.now() : Date.now());
  function currentElapsed() {
    return mediaElapsed(live.val, hubNow(), currentDuration());
  }
  const liveEnded = () => mediaEnded(live.val, hubNow(), currentDuration());
  function currentDuration() {
    if (Number(live.val?.duration) > 0) return Number(live.val.duration);
    const url = liveFile() ?? '';
    return Number(posters.get(url)?.duration) || durations.get(url) || 0;
  }

  function take(entry) {
    const kind = kindOf(entry);
    if (!kind) return;
    if (live.val?.file === entry.url && !live.val.blank) return; // already on air; use restart for a replay
    // The take; the duration (when the poster probe already knows it) follows in KV order.
    const known = Number(posters.get(entry.url)?.duration) || 0;
    param('file', entry.url).then(() => known && param('duration', known));
  }

  // A poster probe may finish after the take. Report the real duration to the channel so the
  // playhead holds at the file's end (and Play can restart it) even when the take carried none.
  function ensureLiveDuration() {
    const l = live.val;
    const url = l?.file;
    if (!url) return;
    if (Number(l.duration) > 0) {
      durationFor = url;
      return;
    }
    if (durationFor === url || durationPending.has(url)) return;
    const kind = l.itemKind ?? mediaKindOfFile(url);
    if (kind === 'image') return;
    durationFor = url;
    const known = Number(posters.get(url)?.duration) || durations.get(url) || 0;
    if (known) {
      param('duration', known);
      return;
    }
    durationPending.add(url);
    probeFileDuration(url, kind)
      .then((duration) => {
        durations.set(url, duration);
        if (!disposed && liveFile() === url && !(Number(live.val?.duration) > 0)) param('duration', duration);
      })
      .catch(() => {})
      .finally(() => durationPending.delete(url));
  }

  // ── transport ───────────────────────────────────────────────────────
  // The channel's controls (play, stop, loop, volume, speed) are header items; the body keeps what belongs to
  // the one item on air: its title, the time and the trim timeline.
  const transportEl = div({ class: 'md-transport' });
  let nowEl = null;
  let durEl = null;
  let tl = null; // the timeline widgets; null when the item is a still image
  let ticker = 0;
  let pendingTrim = null; // optimistic {start,end} after a marker release, until KV reflects it
  let pendingSeek = null; // optimistic playhead after a seek, until the committed position catches up
  let playGlyph = ''; // the header play button's current icon and title, so a frame rewrites nothing
  let playTitle = '';
  let muteGlyph = '';
  const keyHint = (id) => {
    const key = ctx.commands.keysFor?.(id)?.[0];
    return key ? ` (${ctx.commands.format(key)})` : '';
  };

  /** The full duration the timeline spans (trim end, live duration or poster metadata). */
  function timelineSpan() {
    const l = live.val;
    return Math.max(currentDuration(), Number(l?.end) || 0, Number(l?.start) || 0, 0);
  }

  /** Live trim points, taking an in-progress marker drag into account. */
  function trimValues() {
    const l = live.val;
    const span = timelineSpan();
    if (!(span > 0)) return { start: 0, end: 0, span: 0 };
    const drag = tl?.trimDrag;
    const source = drag ?? pendingTrim;
    if (pendingTrim && !drag && performance.now() - pendingTrim.at > 2000) pendingTrim = null;
    const rawStart = Math.max(0, source ? source.start : Number(l?.start) || 0);
    const rawEnd = Math.max(0, source ? source.end : Number(l?.end) || 0);
    const end = rawEnd > 0 ? Math.min(rawEnd, span) : span;
    const gap = Math.min(MIN_TRIM, span);
    return { start: clamp(rawStart, 0, Math.max(0, end - gap)), end, span };
  }

  function commitTrim(start, end, span) {
    start = Math.max(0, start);
    end = Math.max(start, end);
    if (start < 0.05) start = 0;
    if (span > 0 && span - end < 0.05) end = 0;
    pendingTrim = { start: round1(start), end: round1(end), at: performance.now() };
    param('in', round1(start)).then(() => param('out', round1(end)));
    updateTimeUi();
  }

  function clampSeek(seconds) {
    const { start, end } = trimValues();
    let v = Math.max(0, Number(seconds) || 0);
    if (end > 0) v = Math.min(v, end);
    return Math.max(start, v);
  }

  /** The playhead: committed origin + hub time, with a brief optimistic value after a seek. */
  function displayElapsed() {
    if (pendingSeek) {
      const age = (performance.now() - pendingSeek.at) / 1000;
      const rate = clamp(Number(live.val?.speed) || 1, 0.25, 4);
      if (age < 2) return pendingSeek.value + Math.max(0, age) * rate;
      pendingSeek = null;
    }
    return currentElapsed();
  }

  function syncTicker() {
    if (disposed) return;
    if (shouldTick()) {
      if (!ticker) ticker = requestAnimationFrame(tick);
    } else {
      if (ticker) {
        cancelAnimationFrame(ticker);
        ticker = 0;
      }
      // Settle the labels when the item ended (or the panel was parked) while no frame was running.
      updateTimeUi();
    }
  }
  function shouldTick() {
    const l = live.val;
    return !!(
      tl &&
      l?.file &&
      !l.blank &&
      !l.paused &&
      (l.itemKind ?? mediaKindOfFile(l.file)) !== 'image' &&
      !liveEnded() &&
      el.getClientRects().length // parked (display:none) panels do not animate
    );
  }
  function tick() {
    ticker = 0;
    updateTimeUi();
    if (shouldTick()) ticker = requestAnimationFrame(tick);
  }

  /** Loop, mute, volume and speed follow the live record; they act on a file that is on the channel. */
  function updateTools() {
    const l = live.val;
    const playable = !!channelId && !!l?.file && (l.itemKind ?? mediaKindOfFile(l.file)) !== 'image';
    const vol = clamp(Number(l?.volume ?? 100), 0, 100);
    loopBtn.setActive(!!l?.loop);
    loopBtn.el.setAttribute('aria-pressed', String(!!l?.loop));
    loopBtn.setDisabled(!playable);
    const glyph = vol > 0 ? 'volume' : 'volumeOff';
    if (muteGlyph !== glyph) {
      muteGlyph = glyph;
      muteBtn.setIcon(glyph);
    }
    muteBtn.setActive(vol <= 0); // lit while muted, like the loop button while looping
    muteBtn.el.setAttribute('aria-pressed', String(vol <= 0));
    muteBtn.setDisabled(!playable);
    volumeEl.disabled = !playable;
    if (!playable && volumeOpen()) volumePop.hidePopover();
    speedSel.el.disabled = !playable;
    if (document.activeElement !== volumeEl) {
      volumeEl.value = String(vol);
      volumeVal.textContent = String(vol);
    }
    if (document.activeElement !== speedSel.el) speedSel.value = String(Number(l?.speed ?? 1));
  }

  /** The play button's label, icon and disabled state (the header's play and stop follow it). */
  function playState() {
    const l = live.val;
    const still = !!l?.file && (l.itemKind ?? mediaKindOfFile(l.file)) === 'image';
    const onAir = !!l?.file && !l.blank;
    const paused = onAir && !!l.paused;
    const ended = onAir && !still && liveEnded();
    const label = !onAir ? t('play') : paused ? t('resume') : still ? t('play') : ended ? t('restart') : t('pause');
    const glyph = !onAir || paused || still || ended ? 'play' : 'pause';
    return { label, glyph, disabled: still && onAir && !paused, onAir, ended };
  }

  /** The play button switches to play (restart) when a non-looping item has reached its end. */
  function updatePlayButton() {
    const state = playState();
    const hasItem = !!channelId && !!live.val?.file;
    if (playGlyph !== state.glyph) {
      playGlyph = state.glyph;
      playBtn.setIcon(state.glyph);
    }
    const title = `${state.label}${keyHint('media.playPause')}`;
    if (playTitle !== title) {
      playTitle = title;
      playBtn.setTitle(title);
    }
    playBtn.setDisabled(!hasItem || state.disabled);
    stopBtn.setDisabled(!hasItem || !state.onAir);
  }

  function updateTimeUi() {
    updatePlayButton();
    const span = timelineSpan();
    const { start, end } = trimValues();
    const raw = tl?.seekValue ?? displayElapsed();
    const shown = span > 0 ? clamp(raw, 0, end > 0 ? end : span) : Math.max(0, raw);
    if (nowEl) nowEl.textContent = formatMediaTime(shown);
    if (durEl) durEl.textContent = span > 0 ? formatMediaTime(span) : '—';
    tl?.update({ span, start, end, shown });
  }

  function seekTo(seconds) {
    if (!live.val?.file) return;
    const value = round1(clampSeek(seconds));
    pendingSeek = { value, at: performance.now() };
    param('position', value, { fast: true });
    updateTimeUi();
  }

  function renderTransport() {
    const l = live.val;
    const ch = channel();
    if (ticker) {
      cancelAnimationFrame(ticker);
      ticker = 0;
    }
    updatePlayButton();
    updateTools();
    if (!ch) {
      tl = null;
      nowEl = durEl = null;
      transportEl.replaceChildren(ctx.ui.Empty(t('noChannel')));
      return;
    }
    if (!l?.file) {
      tl = null;
      nowEl = durEl = null;
      transportEl.replaceChildren(div({ class: 'md-trow' }, span({ class: 'md-title' }, t('nothing')), span({ class: 'md-time' }, '—')));
      return;
    }
    const itemKind = l.itemKind ?? mediaKindOfFile(l.file);
    const top = div({ class: 'md-trow' }, span({ class: 'md-title', title: l.title ?? '' }, l.title || mediaTitle(l.file)));

    if (itemKind === 'image') {
      tl = null;
      nowEl = durEl = null;
      transportEl.replaceChildren(top);
      updateTimeUi();
      return;
    }

    nowEl = span({ class: 'md-now' }, formatMediaTime(0));
    durEl = span({ class: 'md-dur' }, '—');
    top.append(span({ class: 'md-time' }, nowEl, ' / ', durEl));
    tl = createTimeline({
      t,
      getSpan: timelineSpan,
      getTrim: trimValues,
      getPlayhead: () => (pendingSeek ? pendingSeek.value : currentElapsed()),
      onSeek: seekTo,
      onTrim: commitTrim,
      onUpdate: updateTimeUi,
    });
    transportEl.replaceChildren(top, tl.el);
    updateTimeUi();
    syncTicker();
  }

  // ── library grid ────────────────────────────────────────────────────
  const grid = ctx.ui.Grid({ min: '132px', class: 'md-grid', role: 'listbox', 'aria-label': t('library') });
  const empty = ctx.ui.Empty('', null, { hidden: true });
  const scrollEl = div({ class: 'sc-scroll' }, empty, grid);
  // One panel-wide observer queues a card's probe only once the card is near the viewport. The queue and
  // the cache outlive a render; the observations do not (renderGrid disconnects them first).
  if (typeof IntersectionObserver === 'function') {
    thumbObserver = new IntersectionObserver(
      (list) => {
        for (const entry of list) {
          if (!entry.isIntersecting) continue;
          thumbObserver.unobserve(entry.target);
          const start = thumbStarts.get(entry.target);
          thumbStarts.delete(entry.target);
          start?.();
        }
      },
      { root: scrollEl, rootMargin: '200px' },
    );
  }

  /** Append a file to the Rundown as a media cue on this channel (the same cue a drag makes). */
  const addToRundown = async (entry) => {
    const title = mediaTitle(entry.name);
    const res = await ctx.ui.addCue({ item: 'media.media', channel: channelId ?? undefined, value: entry.url, title });
    if (res) ctx.toast?.(t('added', { title, rundown: res.rundown ?? '' }), 'info');
    else if (!ctx.ui.canAddCue()) ctx.toast?.(t('noRundown'), 'warn');
  };

  // ── playlists ───────────────────────────────────────────────────────
  // A playlist is a rundown (files/rundown/<id>.rundown.json, the Rundown's file) whose cues each show an image or a
  // video, each going on at its end: the OGraf Playlist graphic plays it with its transitions and loop, and GO plays it
  // on the media channel. Here they are made (a folder, the files in view, a file's menu), shown at the top of the
  // library, and appended to; their cues are edited where every rundown is, in the Rundown panel and the cue editor.
  // An M3U file in the library imports as one. Which rundowns are playlists, and where their files are, the provider
  // says: this panel names no extension, it uses the service one declares for `media.playlists` (the Rundown does,
  // in its manifest: list/create/append/remove requests, its lists event and its ready pattern) and never reads or
  // writes rundown records.
  let lists = []; // [{ id, name, url, cues, loop }]
  const playlistApi = () => contributions('media.playlists')[0] ?? null;
  const playlistCall = (op, arg) => {
    const api = playlistApi();
    if (!api?.[op]) return Promise.reject(new Error(t('playlist.noService')));
    return ctx.bus.request(api[op], arg);
  };
  const playlists = () => lists;
  const nameOfList = (rec) => rec?.name || rec?.id || '';
  const m3uEntries = () => entries.val.filter((x) => !isDir(x) && isM3uFile(x.name));
  const pathOf = (entry) => entry.path ?? `${currentPath()}/${entry.name}`;

  // ── rename and delete: only inside the media folder ─────────────────
  // The hub enforces it (OGraf's manifest manages only `media`: 403 elsewhere, and a rename stays in its folder);
  // the panel only offers the items where they can work.
  const inMedia = (p) => {
    const parts = String(p ?? '').split('/');
    return parts.length > 1 && parts[0] === 'media' && parts.slice(1).every((s) => s && s !== '..' && !s.startsWith('.'));
  };
  const extOf = (name) => /.\.[^.]+$/.exec(name)?.[0].slice(1) ?? '';
  async function renameEntry(anchor, entry) {
    const from = pathOf(entry);
    if (!inMedia(from)) return;
    const ext = isDir(entry) ? '' : extOf(entry.name); // a file keeps its extension: the name is edited, not the kind
    const base = ext ? entry.name.slice(0, -ext.length) : entry.name;
    const typed = await ctx.ui.promptPopover(anchor, { label: t('rename.label'), value: base, okLabel: t('rename.ok'), cancelLabel: t('cancel') });
    const next = String(typed ?? '').trim();
    if (!next || next === base) return;
    if (/[\/\\]/.test(next) || next.startsWith('.')) return ctx.toast?.(t('rename.invalid'), 'warn');
    try {
      await files.rename(from, next + ext);
    } catch (err) {
      toastError(err);
    }
  }
  const deleteEntry = (entry) => {
    const p = pathOf(entry);
    if (inMedia(p)) files.remove(p).catch(toastError);
  };
  // An entry only another agent has (`agent`, the hub's merged listing) plays from there; a rename or delete reaches
  // it there.
  const manageItems = (anchor, entry) =>
    inMedia(pathOf(entry))
      ? [
          '-',
          { icon: 'edit', label: t('rename.item'), onClick: () => renameEntry(anchor, entry) },
          { icon: 'trash', label: t(isDir(entry) ? 'deleteFolder' : 'delete'), hold: true, onClick: () => deleteEntry(entry) },
        ]
      : [];
  const urlName = (url) => {
    const last = String(url ?? '').split(/[?#]/)[0].split('/').pop() ?? '';
    try {
      return decodeURIComponent(last);
    } catch {
      return last;
    }
  };
  const entryOfUrl = (url) => ({ name: urlName(url), url });
  /**
   * The cue a library file becomes in a playlist: the Media item on this channel (the same cue a drag makes),
   * going on at its end, with a length: an image the default, a video its own (probed), else an M3U item's.
   */
  const cueOf = async (entry, duration = null) => ({
    item: 'media.media',
    channel: channelId ?? undefined,
    value: entry.url,
    continue: 'end',
    duration: Number(duration) > 0 ? Number(duration) : kindOf(entry) === 'image' ? DEFAULT_IMAGE_SECONDS : (await probeDuration(entry.url)) || undefined,
  });

  /** Make a playlist (a new rundown that loops) of `list` ([entry] or [{ entry, duration }]) named `name`. */
  async function makePlaylist(name, list) {
    const base = String(name ?? '').replace(/\.(m3u8?|rundown\.json)$/i, '').trim().slice(0, 80);
    if (!base) return null;
    try {
      const cues = await Promise.all(list.map((x) => (x.entry ? cueOf(x.entry, x.duration) : cueOf(x))));
      const res = await playlistCall('create', { name: base, loop: true, cues });
      ctx.toast?.(t('playlist.made', { name: res.name, n: res.n }), 'info');
      return res.id;
    } catch (err) {
      toastError(err);
      return null;
    }
  }
  /** Ask for a name next to `anchor`, then make a playlist of `list`. */
  async function newPlaylist(anchor, list, value = '') {
    const name = await ctx.ui.promptPopover(anchor, { label: t('playlist.name'), value, okLabel: t('playlist.create'), cancelLabel: t('cancel') });
    if (name) await makePlaylist(name, list);
  }
  /** A folder's images and videos, in name order, as a playlist named after it, opened. */
  async function playlistOfFolder(name) {
    try {
      const all = await files.list(`${currentPath()}/${name}`);
      const list = all.filter((x) => !isDir(x) && ['image', 'video'].includes(kindOf(x))).sort((a, b) => a.name.localeCompare(b.name, undefined, { numeric: true }));
      if (!list.length) return ctx.toast?.(t('playlist.nothing'), 'warn');
      await makePlaylist(name.split('/').pop(), list);
    } catch (err) {
      toastError(err);
    }
  }
  /** An M3U file in the library as a playlist (its items, with their lengths). */
  async function importM3u(entry) {
    try {
      const items = (await loadPlaylist(entry.url)).filter((x) => ['image', 'video'].includes(kindOf({ name: urlName(x.url) })));
      if (!items.length) return ctx.toast?.(t('playlist.nothing'), 'warn');
      await makePlaylist(playlistTitle(entry.name), items.map((x) => ({ entry: entryOfUrl(x.url), duration: x.duration })));
    } catch (err) {
      toastError(err);
    }
  }
  /** Append files to a playlist. */
  async function appendTo(id, list) {
    try {
      let n = 0;
      for (const entry of list) {
        await playlistCall('append', { ...(await cueOf(entry)), list: id });
        n++;
      }
      ctx.toast?.(t('playlist.added', { name: nameOfList(lists.find((rec) => rec.id === id)) || id, n }), 'info');
    } catch (err) {
      toastError(err);
    }
  }
  const deleteList = (id) => playlistCall('remove', { id }).catch(toastError);
  const playlistCue = (rec) => ({ item: 'ograf.playlist', value: rec.url, title: nameOfList(rec) });
  const playlistToRundown = async (rec) => {
    const res = await ctx.ui.addCue(playlistCue(rec));
    if (res) ctx.toast?.(t('added', { title: nameOfList(rec), rundown: res.rundown ?? '' }), 'info');
    else if (!ctx.ui.canAddCue()) ctx.toast?.(t('noRundown'), 'warn');
  };
  const lengthOf = async (rec) => playlistSeconds((await loadSequence(rec.url)).items, { probe: probeDuration });
  /** Accept a library file dragged onto a playlist (its cue-drag payload). */
  const dropTarget = (el, { accept, onDrop }) => {
    el.addEventListener('dragover', (e) => {
      if (!accept(e)) return;
      e.preventDefault();
      e.stopPropagation();
      e.dataTransfer.dropEffect = 'copy';
      el.classList.add('drop-target');
    });
    el.addEventListener('dragleave', () => el.classList.remove('drop-target'));
    el.addEventListener('drop', (e) => {
      el.classList.remove('drop-target');
      if (!accept(e)) return;
      e.preventDefault();
      e.stopPropagation();
      onDrop(e);
    });
  };
  const droppedFile = (e) => {
    const p = ctx.ui.cueDrop(e);
    return p?.item === 'media.media' && typeof p.value === 'string' && p.value ? { name: urlName(p.value), url: p.value } : null;
  };

  const PlaylistCard = (rec) => {
    const badge = span({ class: 'md-badge', hidden: true });
    const card = ctx.ui.Card(
      {
        class: 'md-card md-playlist',
        media: div({ class: 'md-thumb' }, div({ class: 'md-icon' }, iconEl('list', { size: 22 })), badge),
        title: nameOfList(rec),
        tip: `${nameOfList(rec)}\n${t('playlist.hint')}`,
        draggable: 'true', // into the Rundown: a playlist cue
        ondragstart: (e) => ctx.ui.cueDrag(e, playlistCue(rec)),
        role: 'option',
        tabindex: '0',
        onkeydown: (e) => {
          if (e.key === 'Enter') {
            e.preventDefault();
            playlistToRundown(rec);
          }
        },
      },
      div({ class: 'md-sub sc-card-sub' }, t('playlist.items', { n: rec.cues }) + (rec.loop === true ? ` · ${t('playlist.loops')}` : '')),
    );
    dropTarget(card, { accept: (e) => ctx.ui.hasCueDrop(e), onDrop: (e) => droppedFile(e) && appendTo(rec.id, [droppedFile(e)]) });
    ctx.ui.contextMenu(card, () => [
      { icon: 'plus', label: t('addToRundown'), onClick: () => playlistToRundown(rec) },
      '-',
      { icon: 'trash', label: t('playlist.delete'), hold: true, onClick: () => deleteList(rec.id) },
    ]);
    // Its length when it scrolls into view (a video without a length of its own is probed).
    observeThumb(card, () =>
      lengthOf(rec).then((seconds) => {
        badge.textContent = formatDuration(seconds);
        badge.hidden = !seconds;
      }),
    );
    return card;
  };

  /** An M3U file in the library: playable as it is (a Playlist cue), and importable as a playlist. */
  const M3uCard = (entry) => {
    const cue = { item: 'ograf.playlist', value: entry.url, title: playlistTitle(entry.name) };
    const card = ctx.ui.Card(
      {
        class: 'md-card md-m3u',
        media: div({ class: 'md-thumb' }, div({ class: 'md-icon' }, iconEl('list', { size: 22 }))),
        title: entry.name,
        tip: `${entry.name}\n${t('playlist.m3uHint')}`,
        draggable: 'true',
        ondragstart: (e) => ctx.ui.cueDrag(e, cue),
        role: 'option',
        tabindex: '0',
        onclick: () => importM3u(entry),
      },
      div({ class: 'md-sub sc-card-sub' }, t('playlist.m3u')),
    );
    ctx.ui.contextMenu(card, () => [
      { icon: 'list', label: t('playlist.import'), onClick: () => importM3u(entry) },
      { icon: 'plus', label: t('addToRundown'), onClick: () => addCueOf(cue) },
      ...manageItems(card, entry),
    ]);
    return card;
  };
  const addCueOf = async (cue) => {
    const res = await ctx.ui.addCue(cue);
    if (res) ctx.toast?.(t('added', { title: cue.title, rundown: res.rundown ?? '' }), 'info');
    else if (!ctx.ui.canAddCue()) ctx.toast?.(t('noRundown'), 'warn');
  };

  const Card = (entry) => {
    if (isDir(entry)) {
      const name = folderName(entry);
      const folder = div(
        {
          class: 'md-card sc-card md-folder',
          role: 'option',
          tabindex: '0',
          title: name,
          onclick: () => enterDir(name),
          onkeydown: (e) => {
            if (e.key === 'Enter' || e.key === ' ') {
              e.preventDefault();
              enterDir(name);
            }
          },
        },
        div({ class: 'md-thumb', style: 'aspect-ratio:auto;min-height:54px;display:grid;place-items:center' }, span({ class: 'md-icon' }, iconEl('chevronRight', { size: 18 }))),
        div({ class: 'md-meta sc-card-body' }, div({ class: 'md-name sc-card-title' }, entry.name), div({ class: 'md-sub sc-card-sub' }, entry.agent ? t('folderOn', { agent: entry.agent }) : t('folder'))),
      );
      ctx.ui.contextMenu(folder, () => [
        { icon: 'folder', label: t('open'), onClick: () => enterDir(name) },
        { icon: 'list', label: t('playlist.fromFolder'), onClick: () => playlistOfFolder(name) },
        ...manageItems(folder, entry),
      ]);
      return folder;
    }
    const url = entry.url;
    const current = liveFile() === url;
    const thumb = thumbFor(entry);
    const card = ctx.ui.Card({
      class: `md-card${current && !live.val?.blank ? ' live' : current ? ' loaded' : ''}`,
      media: thumb.el,
      title: mediaTitle(entry.name),
      tip: `${entry.name}\n${t('takeHint')}${entry.agent ? `\n${t('onAgent', { agent: entry.agent })}` : ''}`,
      draggable: 'true', // drag into the Rundown to make it a cue on this channel
      ondragstart: (e) => ctx.ui.cueDrag(e, { item: 'media.media', channel: channelId ?? undefined, value: entry.url, title: mediaTitle(entry.name) }),
      role: 'option',
      tabindex: '0',
      'aria-current': current ? 'true' : 'false',
      onclick: () => take(entry),
      onkeydown: (e) => {
        if (e.key === 'Enter' || e.key === ' ') {
          e.preventDefault();
          take(entry);
        } else if (e.key === 'ArrowRight' || e.key === 'ArrowDown') {
          e.preventDefault();
          card.nextElementSibling?.focus();
        } else if (e.key === 'ArrowLeft' || e.key === 'ArrowUp') {
          e.preventDefault();
          card.previousElementSibling?.focus();
        }
      },
    });
    // The card's context menu (right-click, a long press, the menu key): what a click and a drag do.
    ctx.ui.contextMenu(card, () => {
      const lists = ['image', 'video'].includes(kindOf(entry)) ? playlists() : null;
      return [
        { icon: 'play', label: t('take'), onClick: () => take(entry) },
        { icon: 'plus', label: t('addToRundown'), onClick: () => addToRundown(entry) },
        ...(lists
          ? [
              '-',
              ...(lists.length ? [{ group: t('playlist.addTo') }, ...lists.map((rec) => ({ icon: 'list', label: nameOfList(rec), onClick: () => appendTo(rec.id, [entry]) }))] : []),
              { icon: 'list', label: t('playlist.new'), onClick: () => newPlaylist(card, [entry], mediaTitle(entry.name)) },
            ]
          : []),
        ...manageItems(card, entry),
      ];
    });
    observeThumb(card, thumb.start);
    return card;
  };

  function resetThumbs() {
    thumbObserver?.disconnect();
    thumbStarts = new WeakMap();
  }

  function renderGrid() {
    resetThumbs();
    const q = query.toLowerCase();
    const dirs = dirEntries().filter((x) => !q || x.name.toLowerCase().includes(q));
    // Playlists are rundowns, not files of a folder: they head the library's top level.
    const lists = dir ? [] : playlists().filter((rec) => !q || nameOfList(rec).toLowerCase().includes(q));
    const m3us = m3uEntries().filter((x) => !q || x.name.toLowerCase().includes(q));
    const files = visibleFiles();
    grid.replaceChildren(...lists.map(PlaylistCard), ...dirs.map(Card), ...m3us.map(M3uCard), ...files.map(Card));
    empty.hidden = !!(dirs.length || lists.length || m3us.length || files.length);
    empty.textContent = loading.val ? t('loading') : entries.val.length ? t('noMatches') : t('empty');
  }

  // ── header / channel menu ───────────────────────────────────────────
  // Channels are instances: one KV record channel/media/<id> each; the backend brings them up or down.
  const putChannel = (c) => ctx.kv.write(`channel/media/${c.id}`, { name: c.name, kind: c.kind, ...(Number.isInteger(c.order) ? { order: c.order } : {}) }, { message: paramError });
  const deleteChannel = (id) => ctx.kv.write(`channel/media/${id}`, undefined, { message: paramError });
  const nextChannelId = (base, list) => idFrom(base, list.map((c) => c.id), { max: 40, fallback: 'channel', numericPrefix: 'layer' });
  const kindLabel = (kind) => t(`kind.${kind}`);
  const addChannel = (kind) => {
    const list = channels.val;
    const id = nextChannelId(t('newChannel'), list);
    const name = `${kindLabel(kind)} ${list.length + 1}`;
    const order = list.reduce((m, c) => Math.max(m, Number.isInteger(c.order) ? c.order + 1 : 0), list.length);
    putChannel({ id, name, kind, order });
    applyChannel(id);
  };
  const renameChannel = () => {
    const ch = channel();
    if (!ch) return;
    // Rename in place: the channel select becomes an input until Enter/Escape.
    const el = rsel.el;
    const input = Object.assign(document.createElement('input'), { className: 'sc-input grow', value: ch.name, spellcheck: false, 'aria-label': t('renamePrompt') });
    el.before(input);
    el.hidden = true;
    input.focus();
    input.select();
    let done = false;
    const finish = (commit) => {
      if (done) return;
      done = true;
      const name = input.value.trim().slice(0, 60);
      input.remove();
      el.hidden = false;
      el.focus();
      const current = channel();
      if (commit && name && name !== ch.name && current?.id === ch.id) putChannel({ ...current, name });
    };
    input.addEventListener('keydown', (e) => {
      e.stopPropagation();
      if (e.key === 'Enter') {
        e.preventDefault();
        finish(true);
      } else if (e.key === 'Escape') {
        e.preventDefault();
        finish(false);
      }
    });
    input.addEventListener('blur', () => finish(true));
  };
  const setChannelKind = (kind) => {
    const ch = channel();
    if (!ch || kind === ch.kind) return;
    putChannel({ ...ch, kind });
  };
  const removeChannel = () => {
    const ch = channel();
    if (!ch) return;
    // The channel is one KV record: removing it is a single write, and the menu re-creates it just as fast.
    const rest = channels.val.filter((c) => c.id !== ch.id);
    deleteChannel(ch.id);
    applyChannel(rest[0]?.id ?? null);
  };
  const rsel = ctx.ui.channelPicker(ctx, {
    ext: 'media',
    value: channelId,
    onChange: (id) => applyChannel(id),
    title: t('channel.title'),
    menu: true,
    labels: { add: t('channel.add'), rename: t('channel.rename'), remove: t('channel.remove'), menu: t('channel.menu'), error: paramError },
    addItems: () => MEDIA_CHANNEL_KINDS.map((k) => ({ icon: 'plus', label: kindLabel(k), onClick: () => addChannel(k) })),
    menuAfter: () => [
      { group: t('channel.kind') },
      ...MEDIA_CHANNEL_KINDS.map((k) => ({ icon: 'dot', label: kindLabel(k), active: channel()?.kind === k, onClick: () => setChannelKind(k) })),
    ],
    rename: renameChannel,
    remove: removeChannel,
  });

  // ── header ──────────────────────────────────────────────────────────
  // Channel select (above), back, search (it takes the free width), then restart and play, off-air, the
  // channel's playback settings, and the library utilities last.
  const backBtn = ctx.header.addButton({ icon: 'chevronLeft', title: t('back'), onClick: () => enterDir(dir.split('/').slice(0, -1).join('/')) });
  backBtn.el.hidden = !dir;
  ctx.header.addInput({
    type: 'search',
    placeholder: t('search'),
    title: t('search'),
    onInput: (value) => {
      query = value;
      renderGrid();
    },
  });
  ctx.header.addButton({ icon: 'skipBack', title: t('restart'), pin: true, onClick: () => forward('restart') });
  const playBtn = ctx.header.addButton({ icon: 'play', variant: 'go', title: t('play'), onClick: () => forward(playState().ended ? 'restart' : 'playPause') });
  playBtn.el.classList.add('md-play');
  const stopBtn = ctx.header.addButton({ icon: 'stop', title: `${t('stop')}${keyHint('media.stop')}`, pin: true, onClick: () => forward('stop') });
  const loopBtn = ctx.header.addButton({ icon: 'loop', title: t('loop'), onClick: () => param('loop', !live.val?.loop) });
  const muteBtn = ctx.header.addButton({
    icon: 'volume',
    title: t('volume'),
    onClick: () => {
      const current = clamp(Number(live.val?.volume ?? 100), 0, 100);
      if (current > 0) {
        lastVolume = current;
        ctx.state.set({ volume: current });
        param('volume', 0);
      } else {
        param('volume', lastVolume || 100);
      }
    },
  });
  // Volume: a vertical slider in a popover under the speaker, open while the pointer is over the speaker or
  // the slider, or while either has keyboard focus (Tab from the speaker reaches it). A popover sits in the top
  // layer, so the header's overflow never clips it.
  const setVolume = (e) => {
    volumeVal.textContent = e.target.value;
    param('volume', Number(e.target.value), { fast: true });
  };
  const volumeEl = input({
    class: 'md-vol',
    type: 'range',
    min: '0',
    max: '100',
    step: '5',
    title: t('volume'),
    'aria-label': t('volume'),
    'aria-orientation': 'vertical',
    oninput: setVolume,
    onchange: setVolume,
  });
  const volumeVal = div({ class: 'md-vol-val' });
  const volumePop = div({ class: 'md-vol-pop', popover: 'manual' }, volumeEl, volumeVal);
  muteBtn.el.after(volumePop);
  let volumeHide = 0;
  const volumeOpen = () => volumePop.matches(':popover-open');
  const showVolume = () => {
    clearTimeout(volumeHide);
    if (volumeEl.disabled || volumeOpen()) return;
    volumePop.showPopover();
    const r = muteBtn.el.getBoundingClientRect();
    const left = r.left + r.width / 2 - volumePop.offsetWidth / 2;
    volumePop.style.left = `${Math.round(Math.max(4, Math.min(left, innerWidth - volumePop.offsetWidth - 4)))}px`;
    volumePop.style.top = `${Math.round(r.bottom + 2)}px`;
  };
  // A short grace period lets the pointer cross the gap from the speaker to the slider.
  const hideVolume = (ms = 200) => {
    clearTimeout(volumeHide);
    volumeHide = setTimeout(() => {
      const held = volumePop.matches(':hover') || muteBtn.el.matches(':hover') || volumePop.contains(document.activeElement) || document.activeElement === muteBtn.el;
      if (volumeOpen() && !held) volumePop.hidePopover();
    }, ms);
  };
  for (const target of [muteBtn.el, volumePop]) {
    target.addEventListener('pointerenter', showVolume);
    target.addEventListener('pointerleave', () => hideVolume());
    target.addEventListener('focusin', showVolume);
    target.addEventListener('focusout', () => hideVolume(0));
  }
  volumePop.addEventListener('keydown', (e) => {
    if (e.key !== 'Escape') return;
    e.stopPropagation();
    volumePop.hidePopover();
    muteBtn.el.focus();
  });
  ctx.addDisposer(() => {
    clearTimeout(volumeHide);
    volumePop.remove();
  });
  const speedSel = ctx.header.addSelect({
    title: t('speed'),
    options: [0.25, 0.5, 0.75, 1, 1.25, 1.5, 2].map((v) => ({ value: String(v), label: `${v}×` })),
    onChange: (v) => param('speed', Number(v), { fast: true }),
  });
  const picker = Object.assign(document.createElement('input'), { type: 'file', multiple: true, accept: 'image/*,video/*,audio/*', hidden: true });
  picker.onchange = () => {
    const chosen = [...picker.files];
    picker.value = '';
    upload(chosen);
  };
  ctx.header.addButton({ icon: 'upload', title: t('upload'), onClick: () => picker.click() });
  const newListBtn = ctx.header.addButton({
    icon: 'list',
    title: t('playlist.fromHere'),
    onClick: () => {
      const list = visibleFiles().filter((x) => ['image', 'video'].includes(kindOf(x)));
      if (!list.length) return ctx.toast?.(t('playlist.nothing'), 'warn');
      newPlaylist(newListBtn.el, list, dir.split('/').pop() || t('playlist.kind'));
    },
  });
  ctx.header.addButton({ icon: 'refresh', title: t('refresh'), onClick: () => loadDir() });
  updatePlayButton(); // the controls start in their no-item state, before any channel record arrives
  updateTools();

  // ── channel switching / watches ─────────────────────────────────────
  function watchLive() {
    liveOff?.();
    liveOff = null;
    if (!channelId) {
      live.val = null;
      return;
    }
    liveOff = ctx.kv.watch(`media/${channelId}/live`, (_k, value) => {
      const prev = live.val;
      const fileChanged = !prev || prev.file !== value?.file;
      live.val = value ?? null;
      if (fileChanged) {
        pendingTrim = null;
        pendingSeek = null;
      } else if (pendingTrim) {
        const settled = Math.abs((Number(value?.start) || 0) - pendingTrim.start) < 0.05 && Math.abs((Number(value?.end) || 0) - pendingTrim.end) < 0.05;
        if (settled || performance.now() - pendingTrim.at > 2000) pendingTrim = null;
      }
      if (pendingSeek && Math.abs((Number(value?.position) || 0) - pendingSeek.value) < 0.05) pendingSeek = null;
      ensureLiveDuration();
      if (fileChanged || prev?.itemKind !== value?.itemKind) renderTransport();
      else {
        updateTools();
        updateTimeUi();
        syncTicker();
      }
      renderGrid();
    });
  }

  function applyChannel(id) {
    channelId = id || null;
    ctx.state.set({ channel: channelId, dir });
    rsel.setValue(channelId);
    live.val = null;
    pendingSeek = null;
    pendingTrim = null;
    durationFor = null;
    watchLive();
    loadDir();
    renderTransport();
    renderGrid();
  }

  // ── startup ─────────────────────────────────────────────────────────
  const root = div({ class: 'sc-view md-panel' });
  root.append(transportEl, scrollEl); // the transport above the media cards
  van.add(el, root);
  // A parked panel (inactive tab, display:none) loses its animation frame; restart the playhead
  // ticker when it becomes visible again.
  const visible = new IntersectionObserver(([entry]) => {
    if (entry.isIntersecting) syncTicker();
  });
  visible.observe(root);

  // Kernel: channel list (channel/media/<id>); the picker sorts by order, then name.
  const instanceMap = new Map();
  const setChannels = (list) => {
    const next = (Array.isArray(list) ? list : [])
      .filter((c) => c && typeof c.id === 'string' && c.id)
      .map((c) => ({ id: c.id, name: c.name ?? c.id, kind: MEDIA_CHANNEL_KINDS.includes(c.kind) ? c.kind : 'any', order: Number.isInteger(c.order) ? c.order : undefined }));
    channels.val = next;
    const chosen = rsel.setChannels(next, { prefer: channelId });
    if (!liveOff || chosen !== channelId) applyChannel(chosen);
    else renderGrid();
  };
  const refreshChannels = () => setChannels([...instanceMap].map(([id, rec]) => ({ ...rec, id })));
  const offChannels = ctx.kv.watch('channel/media/*', (key, value) => {
    const id = key.slice('channel/media/'.length);
    if (value && typeof value === 'object') instanceMap.set(id, value);
    else instanceMap.delete(id);
    refreshChannels();
  });
  // The channel watch may have replayed before the selector existed.
  if (channels.val.length) setChannels(channels.val);

  async function upload(list) {
    if (!list?.length) return;
    const known = new Set(entries.val.filter((x) => !isDir(x)).map((x) => x.name));
    let done = 0;
    let replaced = 0;
    for (const file of list) {
      if (!isMediaFile(file.name)) continue;
      // No dialog: the upload replaces the file of the same name (it is the same content folder the
      // library lists), and the toast says how many were replaced.
      if (known.has(file.name)) replaced++;
      try {
        await files.upload(file, currentPath());
        done++;
      } catch (err) {
        ctx.toast?.(t('error', { error: err.message }), 'error');
      }
    }
    if (done) {
      ctx.toast?.(t('uploaded', { n: done }), 'info');
      if (replaced) ctx.toast?.(t('overwriteDone', { n: replaced }), 'info');
      await loadDir();
    }
  }

  function enterDir(next) {
    dir = next ?? '';
    ctx.state.set({ channel: channelId, dir });
    backBtn.el.hidden = !dir;
    loadDir().then(renderGrid);
  }

  // Drag and drop into the current folder.
  const dragBox = div({ class: 'md-drag' }, t('drop'));
  dragBox.hidden = true;
  root.append(dragBox);
  root.addEventListener('dragover', (e) => {
    if (!e.dataTransfer?.types?.includes('Files')) return;
    e.preventDefault();
    dragBox.hidden = false;
  });
  root.addEventListener('dragleave', (e) => {
    if (e.target === root) dragBox.hidden = true;
  });
  root.addEventListener('drop', (e) => {
    if (!e.dataTransfer?.types?.includes('Files')) return;
    e.preventDefault();
    dragBox.hidden = true;
    upload([...e.dataTransfer.files]);
  });

  const refreshFiles = ctx.ui.debounce(async () => {
    await loadDir();
    backBtn.el.hidden = !dir;
    renderGrid();
  }, 350);
  const offFiles = files.onChange(() => refreshFiles());
  // Playlists are rundowns: the provider lists them and says when they change (here, in the Rundown, another station).
  let listLoads = 0;
  const loadLists = ctx.ui.debounce(async () => {
    const run = ++listLoads;
    const res = await playlistCall('list', { media: true }).catch(() => null);
    if (run !== listLoads || disposed) return;
    lists = Array.isArray(res?.items) ? res.items : [];
    if (!dir) renderGrid();
  }, 60);
  let offListEvent = null;
  let offListReady = null;
  const bindPlaylistProvider = () => {
    offListEvent?.();
    offListReady?.();
    const api = playlistApi();
    offListEvent = api?.event ? ctx.bus.subscribe(api.event, () => loadLists()) : null;
    offListReady = api?.ready ? ctx.bus.alive(api.ready, (_key, alive) => alive && loadLists()) : null; // a provider that starts after the panel
    loadLists();
  };
  ctx.addDisposer(onExtensionsChange(bindPlaylistProvider));
  bindPlaylistProvider();
  ctx.bus.on('status', (s) => s === 'online' && loadLists());
  ctx.addDisposer(() => {
    disposed = true;
    if (ticker) cancelAnimationFrame(ticker);
    ticker = 0;
    offChannels?.();
    offFiles?.();
    liveOff?.();
    resetThumbs();
    cancelQueuedThumbTasks();
    visible.disconnect();
    for (const v of posterVideos) {
      try {
        v.pause();
        v.removeAttribute('src');
        v.load();
      } catch {
        /* ignore */
      }
    }
    posterVideos.clear();
    for (const a of audioProbes) {
      try {
        a.removeAttribute('src');
        a.load();
      } catch {
        /* ignore */
      }
      a.remove();
    }
    audioProbes.clear();
    refreshFiles.cancel?.();
  });

  // The backend executes these commands; this panel only says which channel it is showing. A panel-scoped key
  // gets that channel from ctx.commands.context; the buttons pass the same argument explicitly.
  const forward = (id) => {
    if (channelId) ctx.commands.run(`media.${id}`, { channel: channelId });
  };
  ctx.commands.context(() => (channelId ? { channel: channelId } : undefined));
}
