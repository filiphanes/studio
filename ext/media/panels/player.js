/**
 * Player panel: one media channel, its file, transport, trim and settings. What it plays is chosen in the Library and in the
 * Rundown; which channel it shows the Library knows (`ctx.selection.note`), so a file goes there first.
 *
 * The panel is deliberately independent of OGraf: it writes the channel's parameters (`media/<channel>/<param>`), which the
 * backend applies for every station, and runs its commands. The playhead is derived from the `live` record's playback origin
 * and the hub clock; whether (and which) sources consume the channel is not its concern.
 */
export const icon = 'play'; // the panel menu reads this literal (core/src/manifest.rs discover_panels)
export const role = 'operate';
import { idFrom } from '@studio/keyexpr';
import { followHeld } from '@studio/held';
import { MEDIA_CHANNEL_KINDS, MEDIA_DEFAULTS, MEDIA_STREAMS, mediaElapsed, mediaEnded, mediaKindOfFile, mediaTitle } from '@studio/media-channel';
import { knownDuration, probeDuration } from '@studio/media-play';
import { formatLength, formatRunningTime } from '@studio/schema-form';
import { clamp } from '@studio/util';
import { MIN_TRIM, createTimeline, round1 } from '../timeline.js';

const CSS = `
.md-transport { flex:none; border-bottom:1px solid var(--border); background:var(--panel); padding:4px 6px 5px; display:flex; flex-direction:column; gap:4px; }
.md-transport:empty { display:none; }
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
.md-tl-tips { position:relative; height:12px; margin-top:1px; container-type:inline-size; }
/* Centred under its marker (--at, percent of the rail), and never past either end. */
.md-tl-tip { position:absolute; top:0; left:0; transform:translateX(clamp(0px, var(--at) * 1cqw - 50%, 100cqw - 100%)); font:11px var(--mono); color:var(--text-dim);
  white-space:nowrap; pointer-events:none; font-variant-numeric:tabular-nums; }
.md-tl.empty .md-tl-range, .md-tl.empty .md-tl-fill, .md-tl.empty .md-tl-head,
.md-tl.empty .md-tl-handle, .md-tl.empty .md-tl-tip { display:none; }
.md-tl.empty .md-tl-rail, .md-tl.empty .md-tl-seek { cursor:default; }
.md-tl.dragging, .md-tl.dragging * { cursor:ew-resize !important; }
/* Under the speaker (its implicit anchor), moved sideways where the window ends. */
.md-vol-pop { position:fixed; inset:auto; position-area:bottom; margin:2px 4px; padding:8px 5px 5px; border:1px solid var(--border-strong); border-radius:0;
  background:var(--panel); color:var(--text); box-shadow:0 6px 18px rgba(0,0,0,.45); }
.md-vol-pop:popover-open { display:flex; flex-direction:column; align-items:center; gap:4px; }
.md-vol { display:block; width:18px; height:110px; margin:0; writing-mode:vertical-lr; direction:rtl; accent-color:var(--accent); }
.md-vol-val { font:10.5px/1 var(--mono); color:var(--text-dim); font-variant-numeric:tabular-nums; }
`;

export function mount(el, ctx) {
  const { t } = ctx;
  const { h } = ctx.ui;
  ctx.ui.injectCss('media-player', CSS);

  let channels = []; // [{ id, name, kind, order }]
  let live = null; // the channel's live record
  let channelId = ctx.state.get().channel ?? null;
  let liveOff = null;
  let lastVolume = Math.max(0, Math.min(100, Number(ctx.state.get().volume) || 100));
  let durationFor = null; // live file whose duration was already reported to the backend
  let disposed = false;

  const channel = () => channels.find((c) => c.id === channelId) ?? null;
  const kindOnAir = () => live.itemKind ?? mediaKindOfFile(live.file);

  // ── channel parameters ──────────────────────────────────────────────
  // Taking a file, seeking, trimming, loop, volume and speed are writes of the channel's parameters. Fast controls (the
  // scrubber, sliders) use latest-wins writes, one write in flight. The relative transport changes (play/pause, stop,
  // restart) are backend commands.
  const paramError = (err) => t('error', { error: err.message });
  const param = (name, value, { fast = false } = {}) => {
    if (!channelId) return Promise.resolve();
    return ctx.kv.write(`media/${channelId}/${name}`, value, { latest: fast, message: paramError });
  };
  const currentDuration = () => (Number(live?.duration) > 0 ? Number(live.duration) : knownDuration(live?.file) || 0);
  const currentElapsed = () => mediaElapsed(live, ctx.bus.now(), currentDuration());
  const liveEnded = () => mediaEnded(live, ctx.bus.now(), currentDuration());

  // A file may be taken before its length is known. Report the real one to the channel so the playhead holds at the
  // file's end (and Play can restart it).
  function ensureLiveDuration() {
    const url = live?.file;
    if (!url) return;
    if (Number(live.duration) > 0) {
      durationFor = url;
      return;
    }
    if (durationFor === url || kindOnAir() === 'image') return;
    durationFor = url;
    probeDuration(url).then((duration) => {
      if (duration > 0 && !disposed && live?.file === url && !(Number(live.duration) > 0)) param('duration', duration);
    });
  }

  // ── transport ───────────────────────────────────────────────────────
  // The channel's controls (play, stop, loop, volume, speed) are header items; the body keeps what belongs to
  // the one item on air: its title, the time and the trim timeline.
  const transportEl = h('div', { class: 'md-transport' });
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
    const key = ctx.commands.keysFor(id)[0];
    return key ? ` (${ctx.commands.format(key)})` : '';
  };

  /** The full duration the timeline spans (trim end, live duration or poster metadata). */
  function timelineSpan() {
    const l = live;
    return Math.max(currentDuration(), Number(l?.end) || 0, Number(l?.start) || 0, 0);
  }

  /** Live trim points, taking an in-progress marker drag into account. */
  function trimValues() {
    const l = live;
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
      const rate = clamp(Number(live?.speed) || 1, 0.25, 4);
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
    const l = live;
    return !!(
      tl &&
      l?.file &&
      !l.blank &&
      !l.paused &&
      kindOnAir() !== 'image' &&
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
    const l = live;
    const playable = !!channelId && !!l?.file && kindOnAir() !== 'image';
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
    streamSel.el.disabled = !playable || kindOnAir() !== 'video';
    if (document.activeElement !== streamSel.el) streamSel.value = l?.stream ?? MEDIA_DEFAULTS.stream;
    if (document.activeElement !== volumeEl) {
      volumeEl.value = String(vol);
      volumeVal.textContent = String(vol);
    }
    if (document.activeElement !== speedSel.el) speedSel.value = String(Number(l?.speed ?? 1));
  }

  /** The play button's label, icon and disabled state (the header's play and stop follow it). */
  function playState() {
    const l = live;
    const still = !!l?.file && kindOnAir() === 'image';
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
    const hasItem = !!channelId && !!live?.file;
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
    if (nowEl) nowEl.textContent = formatRunningTime(shown);
    if (durEl) durEl.textContent = span > 0 ? formatLength(span) : '—';
    tl?.update({ span, start, end, shown });
  }

  function seekTo(seconds) {
    if (!live?.file) return;
    const value = round1(clampSeek(seconds));
    pendingSeek = { value, at: performance.now() };
    param('position', value, { fast: true });
    updateTimeUi();
  }

  function renderTransport() {
    const l = live;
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
      transportEl.replaceChildren();
      return;
    }
    const itemKind = kindOnAir();
    const top = h('div', { class: 'md-trow' }, h('span', { class: 'md-title', title: l.title ?? '' }, l.title || mediaTitle(l.file)));

    if (itemKind === 'image') {
      tl = null;
      nowEl = durEl = null;
      transportEl.replaceChildren(top);
      updateTimeUi();
      return;
    }

    nowEl = h('span', { class: 'md-now' }, formatRunningTime(0));
    durEl = h('span', { class: 'md-dur' }, '—');
    top.append(h('span', { class: 'md-time' }, nowEl, ' / ', durEl));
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

  // ── the channel's menu ──────────────────────────────────────────────
  // Channels are instances: one KV record channel/media/<id> each; the backend brings them up or down.
  const putChannel = (c) => ctx.kv.write(`channel/media/${c.id}`, { name: c.name, kind: c.kind, ...(Number.isInteger(c.order) ? { order: c.order } : {}) }, { message: paramError });
  const deleteChannel = (id) => ctx.kv.write(`channel/media/${id}`, undefined, { message: paramError });
  const nextChannelId = (base, list) => idFrom(base, list.map((c) => c.id), { max: 40, fallback: 'channel', numericPrefix: 'layer' });
  const kindLabel = (kind) => t(`kind.${kind}`);
  const addChannel = (kind) => {
    const list = channels;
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
    ctx.ui.inlineEdit(rsel.el, {
      instead: 'sc-input grow',
      value: ch.name,
      label: t('renamePrompt'),
      onCommit: (name) => {
        const current = channel();
        if (current?.id === ch.id) putChannel({ ...current, name: name.slice(0, 60) });
      },
    });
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
    const rest = channels.filter((c) => c.id !== ch.id);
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

  // ── header: the channel, restart and play, off-air, then the channel's playback settings ──
  // The backend executes the commands; this panel only says which channel it is showing. A panel-scoped key gets that
  // channel from ctx.commands.context; the buttons pass the same argument explicitly.
  const forward = (id) => channelId && ctx.commands.run(`media.${id}`, { channel: channelId });
  ctx.commands.context(() => (channelId ? { channel: channelId } : undefined));
  ctx.header.addSpacer();
  ctx.header.addButton({ icon: 'skipBack', title: t('restart'), pin: true, onClick: () => forward('restart') });
  const playBtn = ctx.header.addButton({ icon: 'play', variant: 'go', title: t('play'), onClick: () => forward(playState().ended ? 'restart' : 'playPause') });
  playBtn.el.classList.add('md-play');
  const stopBtn = ctx.header.addButton({ icon: 'stop', title: `${t('stop')}${keyHint('media.stop')}`, pin: true, onClick: () => forward('stop') });
  const held = followHeld(ctx);
  const heldMarks = [held.mark(stopBtn.el, () => `media/${channelId}/blank`)];
  const loopBtn = ctx.header.addButton({ icon: 'loop', title: t('loop'), onClick: () => param('loop', !live?.loop) });
  const muteBtn = ctx.header.addButton({
    icon: 'volume',
    title: t('volume'),
    onClick: () => {
      const current = clamp(Number(live?.volume ?? 100), 0, 100);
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
  const volumeEl = h('input', {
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
  const volumeVal = h('div', { class: 'md-vol-val' });
  const volumePop = h('div', { class: 'md-vol-pop', popover: 'manual' }, volumeEl, volumeVal);
  heldMarks.push(held.mark(muteBtn.el, () => `media/${channelId}/volume`));
  muteBtn.el.after(volumePop);
  let volumeHide = 0;
  const volumeOpen = () => volumePop.matches(':popover-open');
  const showVolume = () => {
    clearTimeout(volumeHide);
    if (volumeEl.disabled || volumeOpen()) return;
    volumePop.showPopover({ source: muteBtn.el });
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
  const streamSel = ctx.header.addSelect({
    title: t('schemas.stream.description'),
    options: MEDIA_STREAMS.map((v) => ({ value: v, label: t(`stream.${v}`) })),
    onChange: (v) => param('stream', v),
  });
  updatePlayButton(); // the controls start in their no-item state, before any channel record arrives
  updateTools();

  // ── channel switching / watches ─────────────────────────────────────
  function watchLive() {
    liveOff?.();
    liveOff = null;
    if (!channelId) return;
    liveOff = ctx.kv.watch(`media/${channelId}/live`, (_k, value) => {
      const prev = live;
      const fileChanged = !prev || prev.file !== value?.file;
      live = value ?? null;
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
    });
  }

  function applyChannel(id) {
    channelId = id || null;
    for (const mark of heldMarks) mark.update();
    ctx.state.set({ channel: channelId });
    ctx.selection.note({ kind: 'media.player', channel: channelId });
    rsel.setValue(channelId);
    live = null;
    pendingSeek = null;
    pendingTrim = null;
    durationFor = null;
    watchLive();
    renderTransport();
  }

  // ── startup ─────────────────────────────────────────────────────────
  const root = h('div', { class: 'sc-view' }, transportEl);
  el.append(root);
  // A parked panel (inactive tab, display:none) loses its animation frame; restart the playhead
  // ticker when it becomes visible again.
  const visible = new IntersectionObserver(([entry]) => {
    if (entry.isIntersecting) syncTicker();
  });
  visible.observe(root);

  // Kernel: channel list (channel/media/<id>); the picker sorts by order, then name.
  // They arrive one at a time: until all are here, a saved channel that is missing is no reason to take another.
  let channelsReady = false;
  const instanceMap = ctx.kv.map('channel/media/*', () => channelsReady && refreshChannels());
  function refreshChannels() {
    channels = [...instanceMap]
      .filter(([, rec]) => rec)
      .map(([id, rec]) => ({ id, name: rec.name ?? id, kind: MEDIA_CHANNEL_KINDS.includes(rec.kind) ? rec.kind : 'any', order: Number.isInteger(rec.order) ? rec.order : undefined }));
    const chosen = rsel.setChannels(channels, { prefer: channelId });
    if (!liveOff || chosen !== channelId) applyChannel(chosen);
  }
  instanceMap.ready.then(() => {
    channelsReady = true;
    refreshChannels();
  });

  ctx.addDisposer(() => {
    disposed = true;
    if (ticker) cancelAnimationFrame(ticker);
    ticker = 0;
    liveOff?.();
    visible.disconnect();
  });
}
