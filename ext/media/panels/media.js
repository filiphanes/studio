/**
 * Media panel: control a media channel's file, transport and settings.
 *
 * The panel is deliberately independent of OGraf: it only owns `media.<channel>.live` and its
 * commands. The playhead is derived from the record's playback origin and the hub clock; whether
 * (and which) OGraf sources consume the channel is not its concern.
 */
export const icon = 'media'; // the panel menu reads this literal (core/hub/manifest.go discoverPanels)
import { openMenu } from '@studio/layout-engine';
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

const CSS = `
.md-panel { display:flex; flex-direction:column; height:100%; min-height:0; outline:none; position:relative; }
.md-scroll { flex:1; min-height:0; overflow:auto; }
.md-main { display:flex; flex-direction:column; height:100%; min-height:0; }
.md-grid { --sc-min:132px; padding:4px; }
.md-card { cursor:pointer; outline:none; user-select:none; -webkit-user-select:none; content-visibility:auto; contain-intrinsic-size:auto 116px; }
.md-card:hover { border-color:var(--border-strong); }
.md-card:focus-visible { outline:2px solid var(--accent); outline-offset:-2px; }
.md-card.live { border-color:var(--tally); border-top-width:3px; background:color-mix(in srgb, var(--tally) 10%, var(--panel-2)); }
.md-card.loaded { border-color:color-mix(in srgb, var(--warn) 45%, var(--border)); }
.md-thumb { position:relative; aspect-ratio:16/9; overflow:hidden; background-color:#1b1d22;
  background-image:url("data:image/svg+xml,%3Csvg xmlns='http://www.w3.org/2000/svg' width='16' height='16'%3E%3Cpath fill='%2323262c' d='M0 0h8v8H0zM8 8h8v8H8z'/%3E%3C/svg%3E");
  background-size:16px 16px; }
.md-thumb img { position:absolute; inset:0; width:100%; height:100%; object-fit:contain; pointer-events:none; -webkit-user-drag:none; }
.md-thumb .md-icon { position:absolute; inset:0; display:grid; place-items:center; color:var(--text-faint); }
.md-badge { position:absolute; right:3px; bottom:3px; font:10px/1 var(--mono); padding:2px 4px; border-radius:0; background:rgba(0,0,0,.68); color:#fff; }
.md-meta { min-width:0; }
.md-name { min-width:0; }
.md-sub { min-width:0; }
.md-folder { display:flex; align-items:center; gap:6px; }
.md-folder .md-icon { font-size:23px; }
.md-transport { flex:none; border-top:1px solid var(--border); background:var(--panel); padding:4px 6px 5px; display:flex; flex-direction:column; gap:4px; }
.md-trow { display:flex; align-items:center; flex-wrap:wrap; gap:1px; min-width:0; }
.md-play { flex:none; display:grid; place-items:center; width:30px; height:26px; background:var(--accent); color:#fff; }
.md-play:hover, .md-play:focus-visible { background:color-mix(in srgb, var(--accent) 80%, #fff); }
.md-play.stop { background:var(--tally); }
.md-play:disabled { background:var(--bg-deep); color:var(--text-faint); cursor:default; }
.md-play .sc-ico { width:14px; height:14px; }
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
.md-tl-handle:hover, .md-tl-handle:focus-visible, .md-tl-handle.dragging { background:color-mix(in srgb, var(--accent) 80%, #fff); outline:2px solid color-mix(in srgb, var(--accent) 50%, transparent); outline-offset:-2px; }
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
.md-tools { gap:1px; }
.md-knob { flex:none; padding:2px 5px; color:var(--text-dim); }
.md-knob:hover, .md-knob:focus-visible, .md-knob.on { color:var(--text); background:var(--header-2); }
.md-sel { padding:0 3px; font:11.5px var(--mono); }
.md-vol { width:58px; accent-color:var(--accent); }
.md-hint { padding:10px 8px; font-size:12.5px; color:var(--text-faint); }
.md-hint b { color:var(--text); }
.md-empty { padding:18px 12px; text-align:center; font-size:12.5px; color:var(--text-faint); }
.md-drag { position:absolute; inset:6px; border:1px dashed var(--accent); border-radius:0; background:color-mix(in srgb, var(--accent) 10%, transparent); display:grid; place-items:center; font:600 13px var(--sans); color:var(--text); pointer-events:none; z-index:5; }
.md-drag[hidden] { display:none; }
.md-off { display:none; }
`;

export function mount(el, ctx) {
  const { van, t, ui } = ctx;
  const { div, span, input } = van.tags;
  const files = ctx.files.in('ograf'); // the shared media store (files/ograf/media/…); no OGraf runtime state
  ctx.presenter?.injectCss?.('media-panel', CSS);

  const channels = van.state([]);
  const live = van.state(null);
  const entries = van.state([]);
  const loading = van.state(false);
  let channelId = ctx.state.get().channel ?? null;
  let dir = ctx.state.get().dir ?? '';
  let query = '';
  let liveOff = null;
  let lastVolume = Math.max(0, Math.min(100, Number(ctx.state.get().volume) || 100));
  const posters = new Map(); // url → { src, duration } | { error: true }
  const durations = new Map(); // url → seconds, from a metadata-only probe of the live file
  const posterQueue = [];
  const durationPending = new Set();
  let durationFor = null; // live file whose duration was already reported to the backend
  let posterActive = 0;
  const posterVideos = new Set();
  const audioProbes = new Set();
  const thumbs = new Set();
  let disposed = false;

  const MIN_TRIM = 0.2; // seconds; neither marker may cross the other
  const clamp = (v, lo, hi) => Math.min(hi, Math.max(lo, v));
  const round1 = (v) => Math.round(v * 10) / 10;
  // Trim markers are adjusted in 0.1 s steps, so show a tenth only when there is one.
  const formatTrimTime = (seconds) => {
    const total = Math.round(Math.max(0, Number(seconds) || 0) * 10);
    const whole = formatMediaTime(Math.floor(total / 10));
    return total % 10 ? `${whole}.${total % 10}` : whole;
  };

  const channel = () => channels.val.find((c) => c.id === channelId) ?? null;
  const chId = () => `media.${channelId}`;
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

  async function loadDir() {
    loading.val = true;
    try {
      const list = await files.list(currentPath());
      entries.val = (Array.isArray(list) ? list : []).sort((a, b) => Number(isDir(b)) - Number(isDir(a)) || a.name.localeCompare(b.name, undefined, { numeric: true }));
    } catch {
      entries.val = [];
    } finally {
      loading.val = false;
      renderGrid();
    }
  }

  // ── video posters (lazy, no ffmpeg) ─────────────────────────────────
  function queuePoster(url) {
    if (posters.has(url)) return posters.get(url);
    const task = { url };
    posters.set(url, task);
    posterQueue.push(task);
    pumpPosters();
    return task;
  }

  function pumpPosters() {
    while (!disposed && posterActive < 2 && posterQueue.length) {
      const task = posterQueue.shift();
      posterActive++;
      capturePoster(task.url)
        .then((result) => Object.assign(task, result))
        .catch(() => Object.assign(task, { error: true }))
        .finally(() => {
          posterActive--;
          pumpPosters();
        });
    }
  }

  // Audio has no thumbnail, but a length badge still helps while scanning the library.
  function queueAudioDuration(url) {
    if (posters.has(url)) return posters.get(url);
    const task = { url };
    posters.set(url, task);
    probeAudioDuration(url)
      .then((duration) => Object.assign(task, { duration }))
      .catch(() => Object.assign(task, { error: true }));
    return task;
  }

  function probeAudioDuration(url) {
    return new Promise((resolve, reject) => {
      const audio = document.createElement('audio');
      audioProbes.add(audio);
      audio.style.cssText = 'position:fixed;left:-10000px;top:0;width:1px;height:1px;opacity:0;pointer-events:none';
      document.body.append(audio);
      let done = false;
      const finish = (fn, value) => {
        if (done) return;
        done = true;
        clearTimeout(timer);
        try {
          audio.removeAttribute('src');
          audio.load();
        } catch {
          /* ignore */
        }
        audioProbes.delete(audio);
        audio.remove();
        fn(value);
      };
      const timer = setTimeout(() => finish(reject, new Error('metadata timeout')), 8000);
      audio.preload = 'metadata';
      audio.onloadedmetadata = () => {
        const duration = Number.isFinite(audio.duration) && audio.duration > 0 ? audio.duration : 0;
        if (duration) finish(resolve, duration);
        else finish(reject, new Error('unknown duration'));
      };
      audio.onerror = () => finish(reject, new Error('unsupported media'));
      audio.src = url;
    });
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
    if (kind === 'image') {
      box.append(van.tags.img({ src: entry.url, alt: '', loading: 'lazy', decoding: 'async' }));
    } else if (kind === 'video') {
      const icon = div({ class: 'md-icon' }, iconEl('play', { size: 22 }));
      box.append(icon);
      const badge = span({ class: 'md-badge', hidden: true });
      box.append(badge);
      const task = queuePoster(entry.url);
      const sync = () => {
        if (task.src) {
          icon.remove();
          box.prepend(van.tags.img({ src: task.src, alt: '', loading: 'lazy', decoding: 'async' }));
          if (task.duration) {
            badge.textContent = formatMediaTime(task.duration);
            badge.hidden = false;
          }
        }
      };
      if (task.src) sync();
      else {
        const timer = setInterval(() => {
          sync();
          if (task.src || task.error) {
            clearInterval(timer);
            thumbs.delete(timer);
          }
        }, 350);
        thumbs.add(timer);
      }
    } else if (kind === 'audio') {
      const badge = span({ class: 'md-badge', hidden: true });
      box.append(div({ class: 'md-icon' }, iconEl('lyrics', { size: 22 })), badge);
      const task = queueAudioDuration(entry.url);
      const sync = () => {
        if (!task.duration) return;
        badge.textContent = formatMediaTime(task.duration);
        badge.hidden = false;
      };
      if (task.duration) sync();
      else {
        const timer = setInterval(() => {
          sync();
          if (task.duration || task.error) {
            clearInterval(timer);
            thumbs.delete(timer);
          }
        }, 350);
        thumbs.add(timer);
      }
    }
    return box;
  }

  // ── channel parameters ──────────────────────────────────────────────
  // State is the interface: taking a file, seeking, trimming, loop, volume and speed are writes of the
  // channel's parameters (media.<channel>.<param>), which the backend applies for every station. Fast
  // controls (the scrubber, sliders) use kv.set: latest-wins, one write in flight. The relative transport
  // changes (play/pause, stop, restart) are backend commands.
  const toastError = (err) => ctx.toast?.(t('error', { error: err.message }), 'error');
  const param = (name, value, { fast = false } = {}) => {
    if (!channelId) return Promise.resolve();
    const key = `media.${channelId}.${name}`;
    return (fast ? ctx.kv.set(key, value) : ctx.kv.put(key, value)).catch(toastError);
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
  const transportEl = div({ class: 'md-transport' });
  let nowEl = null;
  let durEl = null;
  let tl = null; // the timeline widgets; null when the item is a still image
  let toolRefs = null;
  let ticker = 0;
  let seekDrag = null; // seconds under the pointer while scrubbing the rail
  let trimDrag = null; // { edge, s0, e0, start, end, x, width, span } while dragging an in/out marker
  let pendingTrim = null; // optimistic {start,end} after a marker release, until KV reflects it
  let pendingSeek = null; // optimistic playhead after a seek, until the committed position catches up
  let playBtn = null; // the transport play/pause button, updated without rebuilding the row
  let stopBtn = null;
  const keyHint = (id) => {
    const key = ctx.commands.keysFor?.(id)?.[0];
    return key ? ` (${ui.keyLabel(key)})` : '';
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
    const source = trimDrag ?? pendingTrim;
    if (pendingTrim && !trimDrag && performance.now() - pendingTrim.at > 2000) pendingTrim = null;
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

  function updateTools() {
    const l = live.val;
    if (!toolRefs) return;
    const { loop, mute, volume, speed } = toolRefs;
    loop.classList.toggle('on', !!l?.loop);
    loop.setAttribute('aria-pressed', String(!!l?.loop));
    const vol = clamp(Number(l?.volume ?? 100), 0, 100);
    mute.classList.toggle('on', vol > 0);
    mute.setAttribute('aria-pressed', String(vol <= 0));
    mute.replaceChildren(iconEl(vol > 0 ? 'volume' : 'volumeOff', { size: 14 }));
    if (document.activeElement !== volume) volume.value = String(vol);
    if (document.activeElement !== speed) speed.value = String(Number(l?.speed ?? 1));
  }

  /** The play button switches to play (restart) when a non-looping item has reached its end. */
  function updatePlayButton() {
    if (!playBtn) return;
    const l = live.val;
    const still = !!l?.file && (l.itemKind ?? mediaKindOfFile(l.file)) === 'image';
    const onAir = !!l?.file && !l.blank;
    const paused = onAir && !!l.paused;
    const ended = onAir && !still && liveEnded();
    const label = !onAir ? t('play') : paused ? t('resume') : still ? t('play') : ended ? t('restart') : t('pause');
    const glyph = !onAir || paused || still || ended ? 'play' : 'pause';
    if (playBtn.dataset.icon !== glyph) {
      playBtn.dataset.icon = glyph;
      playBtn.replaceChildren(iconEl(glyph, { size: 14 }));
    }
    const title = `${label}${keyHint('media.playPause')}`;
    if (playBtn.title !== title) playBtn.title = title;
    if (playBtn.getAttribute('aria-label') !== label) playBtn.setAttribute('aria-label', label);
    playBtn.disabled = still && onAir && !paused;
    if (stopBtn) stopBtn.disabled = !onAir;
  }

  function updateTimeUi() {
    const l = live.val;
    updatePlayButton();
    const span = timelineSpan();
    const { start, end } = trimValues();
    const raw = seekDrag != null ? seekDrag : displayElapsed();
    const shown = span > 0 ? clamp(raw, 0, end > 0 ? end : span) : Math.max(0, raw);
    if (nowEl) nowEl.textContent = formatMediaTime(shown);
    if (durEl) durEl.textContent = span > 0 ? formatMediaTime(span) : '—';
    if (!tl) return;

    const pct = (seconds) => (span > 0 ? clamp((seconds / span) * 100, 0, 100) : 0);
    const active = span > 0;
    const ps = pct(start);
    const pe = pct(end);
    const ph = pct(clamp(shown, start, end));
    tl.el.classList.toggle('empty', !active);
    tl.seek.tabIndex = active ? 0 : -1;
    tl.seek.setAttribute('aria-disabled', String(!active));
    tl.startH.tabIndex = active ? 0 : -1;
    tl.endH.tabIndex = active ? 0 : -1;
    if (!active) return;

    tl.range.style.left = `${ps}%`;
    tl.range.style.right = `${100 - pe}%`;
    tl.fill.style.left = `${ps}%`;
    tl.fill.style.width = `${Math.max(0, ph - ps)}%`;
    tl.head.style.left = `${ph}%`;
    tl.startH.style.left = `${ps}%`;
    tl.endH.style.left = `${pe}%`;

    const placeTip = (tip, percent, text, edge) => {
      tip.style.left = `${percent}%`;
      tip.classList.toggle('edge-l', percent < 7);
      tip.classList.toggle('edge-r', percent > 93);
      if (tip.textContent !== text) tip.textContent = text;
      tip.title = `${edge === 'start' ? t('start') : t('end')} · ${text}`;
    };
    placeTip(tl.startTip, ps, formatTrimTime(start), 'start');
    placeTip(tl.endTip, pe, formatTrimTime(end), 'end');

    tl.seek.setAttribute('aria-valuemin', String(round1(start)));
    tl.seek.setAttribute('aria-valuemax', String(round1(end)));
    tl.seek.setAttribute('aria-valuenow', String(round1(clamp(shown, start, end))));
    tl.seek.setAttribute('aria-valuetext', `${formatMediaTime(shown)} / ${formatMediaTime(span)}`);
    const gap = Math.min(MIN_TRIM, span);
    tl.startH.setAttribute('aria-valuemax', String(round1(Math.max(0, end - gap))));
    tl.startH.setAttribute('aria-valuenow', String(round1(start)));
    tl.startH.setAttribute('aria-valuetext', formatTrimTime(start));
    tl.startH.title = `${t('start')} · ${formatTrimTime(start)}`;
    tl.endH.setAttribute('aria-valuemin', String(round1(Math.min(span, start + gap))));
    tl.endH.setAttribute('aria-valuemax', String(round1(span)));
    tl.endH.setAttribute('aria-valuenow', String(round1(end)));
    tl.endH.setAttribute('aria-valuetext', formatTrimTime(end));
    tl.endH.title = `${t('end')} · ${formatTrimTime(end)}`;
  }

  function seekTo(seconds) {
    if (!live.val?.file) return;
    const value = round1(clampSeek(seconds));
    pendingSeek = { value, at: performance.now() };
    param('position', value, { fast: true });
    updateTimeUi();
  }

  /** One full-width rail: trim band, in/out markers and the playhead share the same scale. */
  function buildTimeline() {
    const rail = div({ class: 'md-tl-rail' });
    const range = div({ class: 'md-tl-range' });
    const fill = div({ class: 'md-tl-fill' });
    const head = div({ class: 'md-tl-head' });
    const seek = div({ class: 'md-tl-seek', role: 'slider', tabindex: '0', 'aria-label': t('seek') });
    const startH = div(
      { class: 'md-tl-handle md-tl-in', role: 'slider', tabindex: '0', 'aria-label': t('start'), title: t('start') },
      div({ class: 'md-tl-grip' }),
    );
    const endH = div(
      { class: 'md-tl-handle md-tl-out', role: 'slider', tabindex: '0', 'aria-label': t('end'), title: t('end') },
      div({ class: 'md-tl-grip' }),
    );
    rail.append(range, fill, head, seek, startH, endH);
    const startTip = span({ class: 'md-tl-tip', 'aria-hidden': 'true' });
    const endTip = span({ class: 'md-tl-tip', 'aria-hidden': 'true' });
    const el = div({ class: 'md-tl' }, rail, div({ class: 'md-tl-tips' }, startTip, endTip));

    const secondsAt = (clientX) => {
      const span = timelineSpan();
      const rect = seek.getBoundingClientRect();
      return span > 0 ? clamp(((clientX - rect.left) / Math.max(1, rect.width)) * span, 0, span) : 0;
    };
    const scrub = (e) => {
      seekDrag = secondsAt(e.clientX);
      updateTimeUi();
    };

    seek.addEventListener('pointerdown', (e) => {
      if (e.button > 0 || !(timelineSpan() > 0)) return;
      e.preventDefault();
      seek.setPointerCapture(e.pointerId);
      seek.focus({ preventScroll: true });
      el.classList.add('dragging');
      scrub(e);
    });
    seek.addEventListener('pointermove', (e) => {
      if (seekDrag == null) return;
      scrub(e);
    });
    const endScrub = (e) => {
      if (seekDrag == null) return;
      const value = seekDrag;
      seekDrag = null;
      el.classList.remove('dragging');
      try {
        seek.releasePointerCapture(e.pointerId);
      } catch {
        /* already released */
      }
      seekTo(value);
    };
    seek.addEventListener('pointerup', endScrub);
    seek.addEventListener('pointercancel', endScrub);
    seek.addEventListener('keydown', (e) => {
      const span = timelineSpan();
      if (!(span > 0)) return;
      const { start, end } = trimValues();
      // Keyboard steps start from the last committed position, not the interpolated playhead.
      let v = clamp(pendingSeek ? pendingSeek.value : currentElapsed(), start, end);
      if (e.key === 'ArrowLeft' || e.key === 'ArrowDown') v -= e.shiftKey ? 5 : 1;
      else if (e.key === 'ArrowRight' || e.key === 'ArrowUp') v += e.shiftKey ? 5 : 1;
      else if (e.key === 'Home') v = start;
      else if (e.key === 'End') v = end;
      else return;
      e.preventDefault();
      seekTo(v);
    });

    const wireHandle = (edge, elHandle) => {
      elHandle.addEventListener('pointerdown', (e) => {
        e.preventDefault();
        e.stopPropagation();
        const span = timelineSpan();
        if (e.button > 0 || !(span > 0)) return;
        const { start, end } = trimValues();
        trimDrag = { edge, s0: start, e0: end, start, end, x: e.clientX, width: Math.max(1, rail.getBoundingClientRect().width), span };
        elHandle.setPointerCapture(e.pointerId);
        elHandle.focus({ preventScroll: true });
        elHandle.classList.add('dragging');
        el.classList.add('dragging');
      });
      elHandle.addEventListener('pointermove', (e) => {
        if (!trimDrag || trimDrag.edge !== edge) return;
        const delta = ((e.clientX - trimDrag.x) / trimDrag.width) * trimDrag.span;
        const gap = Math.min(MIN_TRIM, trimDrag.span);
        if (edge === 'start') trimDrag.start = clamp(round1(trimDrag.s0 + delta), 0, Math.max(0, trimDrag.e0 - gap));
        else trimDrag.end = clamp(round1(trimDrag.e0 + delta), Math.min(trimDrag.span, trimDrag.s0 + gap), trimDrag.span);
        updateTimeUi();
      });
      const finish = (e) => {
        if (!trimDrag || trimDrag.edge !== edge) return;
        elHandle.classList.remove('dragging');
        el.classList.remove('dragging');
        try {
          elHandle.releasePointerCapture(e.pointerId);
        } catch {
          /* already released */
        }
        const span = trimDrag.span;
        const start = Math.max(0, trimDrag.start);
        const end = Math.max(start, trimDrag.end);
        trimDrag = null;
        commitTrim(start, end, span);
      };
      elHandle.addEventListener('pointerup', finish);
      elHandle.addEventListener('pointercancel', finish);
      elHandle.addEventListener('keydown', (e) => {
        const span = timelineSpan();
        if (!(span > 0)) return;
        const { start, end } = trimValues();
        const gap = Math.min(MIN_TRIM, span);
        let v = edge === 'start' ? start : end;
        const step = e.shiftKey ? 1 : 0.1;
        if (e.key === 'ArrowLeft' || e.key === 'ArrowDown') v -= step;
        else if (e.key === 'ArrowRight' || e.key === 'ArrowUp') v += step;
        else if (e.key === 'Home') v = 0;
        else if (e.key === 'End') v = edge === 'start' ? end - gap : span;
        else return;
        e.preventDefault();
        e.stopPropagation();
        if (edge === 'start') v = clamp(round1(v), 0, Math.max(0, end - gap));
        else v = clamp(round1(v), Math.min(span, start + gap), span);
        commitTrim(edge === 'start' ? v : start, edge === 'start' ? end : v, span);
      });
    };
    wireHandle('start', startH);
    wireHandle('end', endH);

    return { el, rail, seek, range, fill, head, startH, endH, startTip, endTip };
  }

  function buildTools(l) {
    const vol = clamp(Number(l.volume ?? 100), 0, 100);
    const loop = ctx.ui.Btn({ class: `md-knob${l.loop ? ' on' : ''}`, size: 'sm', icon: 'loop', title: t('loop'), 'aria-pressed': String(!!l.loop), onClick: () => param('loop', !live.val?.loop) });
    const mute = ctx.ui.Btn({
      class: `md-knob${vol > 0 ? ' on' : ''}`,
      size: 'sm',
      icon: vol > 0 ? 'volume' : 'volumeOff',
      title: t('volume'),
      'aria-pressed': String(vol <= 0),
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
    const volume = input({
      class: 'md-vol',
      type: 'range',
      min: '0',
      max: '100',
      step: '5',
      value: String(vol),
      title: t('volume'),
      'aria-label': t('volume'),
      oninput: (e) => param('volume', Number(e.target.value), { fast: true }),
      onchange: (e) => param('volume', Number(e.target.value), { fast: true }),
    });
    const speed = ctx.ui.Select({
      class: 'md-sel',
      title: t('speed'),
      'aria-label': t('speed'),
      value: String(l.speed ?? 1),
      options: [0.25, 0.5, 0.75, 1, 1.25, 1.5, 2].map((v) => ({ value: String(v), label: `${v}×` })),
      onchange: (e) => param('speed', Number(e.target.value), { fast: true }),
    });
    toolRefs = { loop, mute, volume, speed };
    return div({ class: 'md-trow md-tools' }, loop, mute, volume, speed);
  }

  function renderTransport() {
    const l = live.val;
    const ch = channel();
    if (ticker) {
      cancelAnimationFrame(ticker);
      ticker = 0;
    }
    if (!ch) {
      tl = null;
      toolRefs = null;
      nowEl = durEl = null;
      playBtn = null;
      stopBtn = null;
      transportEl.replaceChildren(div({ class: 'md-hint' }, t('noChannel')));
      return;
    }
    if (!l?.file) {
      tl = null;
      toolRefs = null;
      nowEl = durEl = null;
      playBtn = null;
      stopBtn = null;
      transportEl.replaceChildren(div({ class: 'md-trow' }, span({ class: 'md-title' }, t('nothing')), span({ class: 'md-time' }, '—')));
      return;
    }
    const itemKind = l.itemKind ?? mediaKindOfFile(l.file);
    const onAir = !l.blank;
    const paused = onAir && !!l.paused;
    const still = itemKind === 'image';
    const ended = onAir && !still && liveEnded();
    const playLabel = !onAir ? t('play') : paused ? t('resume') : still ? t('play') : ended ? t('restart') : t('pause');
    playBtn = ctx.ui.Btn({
      class: 'md-play',
      icon: !onAir || paused || still || ended ? 'play' : 'pause',
      title: `${playLabel}${keyHint('media.playPause')}`,
      disabled: still && onAir && !paused,
      onClick: () => forward(liveEnded() ? 'restart' : 'playPause'),
    });
    stopBtn = ctx.ui.Btn({
      class: 'md-play stop',
      icon: 'stop',
      title: `${t('stop')}${keyHint('media.stop')}`,
      disabled: !onAir,
      onClick: () => forward('stop'),
    });
    const stop = stopBtn;
    const top = div({ class: 'md-trow' }, playBtn, stop, span({ class: 'md-title', title: l.title ?? '' }, l.title || mediaTitle(l.file)));

    if (itemKind === 'image') {
      tl = null;
      toolRefs = null;
      nowEl = durEl = null;
      transportEl.replaceChildren(top);
      updateTimeUi();
      return;
    }

    nowEl = span({ class: 'md-now' }, formatMediaTime(0));
    durEl = span({ class: 'md-dur' }, '—');
    top.append(span({ class: 'md-time' }, nowEl, ' / ', durEl));
    tl = buildTimeline();
    transportEl.replaceChildren(top, tl.el, buildTools(l));
    updateTimeUi();
    updateTools();
    syncTicker();
  }

  // ── library grid ────────────────────────────────────────────────────
  const grid = ctx.ui.Grid({ min: '132px', class: 'md-grid', role: 'listbox', 'aria-label': t('library') });
  const empty = div({ class: 'md-empty md-off' });

  const Card = (entry) => {
    if (isDir(entry)) {
      const name = folderName(entry);
      return div(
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
        div({ class: 'md-meta sc-card-body' }, div({ class: 'md-name sc-card-title' }, entry.name), div({ class: 'md-sub sc-card-sub' }, t('folder'))),
      );
    }
    const url = entry.url;
    const current = liveFile() === url;
    const card = ctx.ui.Card({
      class: `md-card${current && !live.val?.blank ? ' live' : current ? ' loaded' : ''}`,
      media: thumbFor(entry),
      title: mediaTitle(entry.name),
      tip: `${entry.name}\n${t('takeHint')}`,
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
    return card;
  };

  function renderGrid() {
    const dirs = dirEntries().filter((x) => !query || x.name.toLowerCase().includes(query.toLowerCase()));
    const files = visibleFiles();
    grid.replaceChildren(...dirs.map(Card), ...files.map(Card));
    empty.classList.toggle('md-off', !!(dirs.length || files.length));
    empty.textContent = loading.val ? t('loading') : entries.val.length ? t('noMatches') : t('empty');
  }

  // ── header / channel menu ───────────────────────────────────────────
  let rsel = null;
  // Channels are instances: one KV record channel.media.<id> each; the backend brings them up or down.
  const putChannel = (c) => ctx.kv.put(`channel.media.${c.id}`, { name: c.name, kind: c.kind, ...(Number.isInteger(c.order) ? { order: c.order } : {}) }).catch(toastError);
  const deleteChannel = (id) => ctx.kv.delete(`channel.media.${id}`).catch(toastError);
  const nextChannelId = (base, list) => {
    const stem = String(base || 'channel').toLowerCase().normalize('NFD').replace(/\p{M}/gu, '').replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 30) || 'channel';
    let id = stem;
    for (let i = 2; list.some((c) => c.id === id); i++) id = `${stem}-${i}`;
    return id;
  };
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
    const name = prompt(t('renamePrompt'), ch.name);
    if (!name || name.trim() === ch.name) return;
    putChannel({ ...ch, name: name.trim().slice(0, 60) });
  };
  const setChannelKind = (kind) => {
    const ch = channel();
    if (!ch || kind === ch.kind) return;
    putChannel({ ...ch, kind });
  };
  const removeChannel = () => {
    const ch = channel();
    if (!ch) return;
    if (!confirm(t('removeConfirm', { name: ch.name }))) return;
    const rest = channels.val.filter((c) => c.id !== ch.id);
    deleteChannel(ch.id);
    applyChannel(rest[0]?.id ?? null);
  };
  const channelMenu = (anchor) => {
    const ch = channel();
    openMenu(
      anchor,
      [
        { group: t('channel.add') },
        ...MEDIA_CHANNEL_KINDS.map((k) => ({ icon: '＋', label: kindLabel(k), onClick: () => addChannel(k) })),
        ...(ch
          ? [
              '-',
              { icon: '✎', label: t('channel.rename'), onClick: renameChannel },
              { group: t('channel.kind') },
              ...MEDIA_CHANNEL_KINDS.map((k) => ({ icon: '◉', label: kindLabel(k), active: ch.kind === k, onClick: () => setChannelKind(k) })),
              '-',
              { icon: '✕', label: t('channel.remove'), onClick: removeChannel },
            ]
          : []),
      ],
      { fromKeyboard: true },
    );
  };

  // ── channel switching / watches ─────────────────────────────────────
  function watchLive() {
    liveOff?.();
    liveOff = null;
    if (!channelId) {
      live.val = null;
      return;
    }
    liveOff = ctx.kv.watch(`media.${channelId}.live`, (_k, value) => {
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
    if (rsel) rsel.value = channelId ?? '';
    live.val = null;
    pendingSeek = null;
    pendingTrim = null;
    seekDrag = null;
    trimDrag = null;
    durationFor = null;
    watchLive();
    loadDir();
    renderTransport();
    renderGrid();
  }

  // ── startup ─────────────────────────────────────────────────────────
  const root = div({ class: 'md-panel' });
  const main = div({ class: 'md-main' }, div({ class: 'md-scroll' }, empty, grid), transportEl);
  root.append(main);
  van.add(el, root);
  // A parked panel (inactive tab, display:none) loses its animation frame; restart the playhead
  // ticker when it becomes visible again.
  const visible = new IntersectionObserver(([entry]) => {
    if (entry.isIntersecting) syncTicker();
  });
  visible.observe(root);

  // Kernel: channel list (channel.media.<id>, ordered by `order`, then name).
  const instanceMap = new Map();
  const setChannels = (list) => {
    const next = (Array.isArray(list) ? list : [])
      .filter((c) => c && typeof c.id === 'string' && c.id)
      .map((c) => ({ id: c.id, name: c.name ?? c.id, kind: MEDIA_CHANNEL_KINDS.includes(c.kind) ? c.kind : 'any', order: Number.isInteger(c.order) ? c.order : undefined }))
      .sort((a, b) => (a.order ?? 1e9) - (b.order ?? 1e9) || a.name.localeCompare(b.name));
    channels.val = next;
    if (rsel) {
      rsel.setOptions(next.map((c) => ({ value: c.id, label: c.name })));
      rsel.value = channelId ?? '';
    }
    if (!next.some((c) => c.id === channelId) || !liveOff) applyChannel(next[0]?.id ?? null);
    else renderGrid();
  };
  const refreshChannels = () => setChannels([...instanceMap].map(([id, rec]) => ({ ...rec, id })));
  const offChannels = ctx.kv.watch('channel.media.*', (key, value) => {
    const id = key.slice('channel.media.'.length);
    if (value && typeof value === 'object') instanceMap.set(id, value);
    else instanceMap.delete(id);
    refreshChannels();
  });
  rsel = ctx.header.addSelect({ title: t('channel.title'), options: [], value: channelId ?? '', onChange: (id) => applyChannel(id) });
  ctx.header.addButton({ icon: '⋯', title: t('channel.menu'), onClick: (e) => channelMenu(e.currentTarget) });
  // The channel watch may have replayed before the selector existed.
  if (channels.val.length) setChannels(channels.val);

  const backBtn = ctx.header.addButton({ icon: '‹', title: t('back'), onClick: () => enterDir(dir.split('/').slice(0, -1).join('/')) });
  backBtn.el.hidden = !dir;
  const search = ctx.header.addInput({
    type: 'search',
    placeholder: t('search'),
    title: t('search'),
    onInput: (value) => {
      query = value;
      renderGrid();
    },
  });
  const picker = Object.assign(document.createElement('input'), { type: 'file', multiple: true, accept: 'image/*,video/*,audio/*', hidden: true });
  picker.onchange = () => {
    const chosen = [...picker.files];
    picker.value = '';
    upload(chosen);
  };
  ctx.header.addButton({ icon: '⇪', title: t('upload'), onClick: () => picker.click() });
  ctx.header.addButton({ icon: '⟳', title: t('refresh'), onClick: () => loadDir() });
  ctx.header.addSeparator();
  ctx.header.addButton({ icon: '⏮', title: t('restart'), onClick: () => forward('restart') });

  async function upload(list) {
    if (!list?.length) return;
    const known = new Set(entries.val.filter((x) => !isDir(x)).map((x) => x.name));
    let done = 0;
    for (const file of list) {
      if (!isMediaFile(file.name)) continue;
      if (known.has(file.name) && !confirm(t('overwrite', { name: file.name }))) continue;
      try {
        await files.upload(file, currentPath());
        done++;
      } catch (err) {
        ctx.toast?.(t('error', { error: err.message }), 'error');
      }
    }
    if (done) {
      ctx.toast?.(t('uploaded', { n: done }), 'info');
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

  const refreshFiles = ctx.ui.debounce(() => loadDir().then(renderGrid), 350);
  const offFiles = files.onChange(() => refreshFiles());
  ctx.addDisposer(() => {
    disposed = true;
    if (ticker) cancelAnimationFrame(ticker);
    ticker = 0;
    offChannels?.();
    offFiles?.();
    liveOff?.();
    for (const t of thumbs) clearInterval(t);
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

  // The backend executes these commands (requests on command.media.<id>); this panel only says which channel
  // it is showing. The playhead stays derived from the committed origin, so no position is sent back.
  const forward = (id) => {
    if (!channelId) return;
    ctx.bus.request(`command.media.${id}`, { channel: channelId }).catch(toastError);
  };
  ctx.commands.handle('media.playPause', () => forward('playPause'));
  ctx.commands.handle('media.stop', () => forward('stop'));
  ctx.commands.handle('media.restart', () => forward('restart'));
}
