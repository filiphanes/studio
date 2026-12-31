/**
 * One media channel in the Player: its transport (from the start, play/pause, stop), what is on it, the timeline with the trim, and
 * how it plays (loop, volume, speed, picture and sound). What it has depends on the kind of the channel only, never on what plays:
 * nothing moves under the pointer as a clip starts, stops or changes; what does not apply is disabled.
 *
 * `createChannelRow(ctx, id, { onSelect, menu })` returns `{ el, update(live, channel), select(on), draw(), runs(), rename() }`: `live` is the channel's
 * live record (or undefined), `runs` whether its playhead moves, so that `draw` is called for each frame. `menu()` gives the items of its ⋯.
 */
import { followHeld } from '@studio/held';
import { mediaElapsed, mediaEnded, mediaItemKind, mediaTitle } from '@studio/media-channel';
import { knownDuration, probeDuration } from '@studio/media-play';
import { MIN_TRIM, createTimeline, round1 } from '@studio/media-timeline';
import { formatLength, formatRunningTime } from '@studio/schema-form';
import { defaultsFor } from '@studio/schema-registry';
import { schemaFor } from '@studio/schemas';
import { clamp } from '@studio/util';

const ECHO_MS = 2000; // how long a seek or a trim is shown before its record is back
const SPEEDS = [0.25, 0.5, 0.75, 1, 1.25, 1.5, 2];

export function createChannelRow(ctx, id, { onSelect, menu }) {
  const { t } = ctx;
  const { h, iconEl, Btn, IconBtn, openMenu, inlineEdit } = ctx.ui;
  const liveHit = schemaFor('media/main/live');
  const liveProps = liveHit?.schema?.properties ?? {};
  const liveDefaults = liveHit ? defaultsFor(liveHit.schema, liveHit.root) ?? {} : {};
  const volumeProp = liveProps.volume ?? {};
  const held = followHeld(ctx);
  let live = {};
  let channel = { id, name: id };
  let seeked = null; // { value, at } until the record has it
  let trimmed = null; // { start, end, at }, the same
  let probed = null; // the file whose length was looked up
  let lastVolume = liveDefaults.volume; // what un-mute goes back to
  let volumeAt = -Infinity; // when the slider was moved last: it does not follow its own echoes

  const recent = (x) => !!x && performance.now() - x.at < ECHO_MS;
  const write = (name, value, { fast = false } = {}) => ctx.kv.write(`media/${id}/${name}`, value, { latest: fast, message: (err) => t('error', { error: err.message }) });
  const run = (command) => ctx.commands.run(`media.${command}`, { channel: id });
  const now = () => ctx.bus.now();
  const duration = () => {
    const value = Number(live.duration);
    return value > 0 ? value : knownDuration(live.file) || 0;
  };
  const still = () => mediaItemKind(live) === 'image';
  const onAir = () => !!live.file && !live.blank;
  const ended = () => onAir() && !still() && mediaEnded(live, now(), duration());
  const elapsed = () => {
    if (!recent(seeked)) seeked = null;
    if (!seeked) return mediaElapsed(live, now(), duration());
    return seeked.value + (runs() ? ((performance.now() - seeked.at) / 1000) * (Number(live.speed) || liveDefaults.speed) : 0);
  };
  const runs = () => onAir() && !live.paused && !still() && !ended();
  const span = () => Math.max(duration(), Number(live.end) || 0, Number(live.start) || 0);
  const trim = () => {
    const length = span();
    if (!recent(trimmed)) trimmed = null;
    const of = rail.trimDrag ?? trimmed ?? live;
    const endValue = Number(of.end);
    const end = endValue > 0 ? Math.min(endValue, length) : length;
    return { start: clamp(Number(of.start) || 0, 0, Math.max(0, end - Math.min(MIN_TRIM, length))), end };
  };

  // ── its controls ──
  const button = (icon, title, onclick, more = {}) => IconBtn({ size: 'xs', icon, title, onclick, ...more });
  const restart = button('skipBack', t('restart'), () => run('restart'));
  const play = button('play', t('play'), () => run(ended() ? 'restart' : 'playPause'), { class: 'md-play' });
  const stop = button('stop', t('stop'), () => run('stop'), { class: 'md-stop' });
  const name = h('button', { type: 'button', class: 'md-name', onclick: () => onSelect(id) });
  const title = h('span', { class: 'md-title' });
  const at = h('span', { class: 'md-now' });
  const length = h('span', { class: 'md-dur' });
  const time = h('span', { class: 'md-time' }, at, ' / ', length);
  const loop = button('loop', t('loop'), () => write('loop', !live.loop), { class: 'md-loop' });
  const mute = button(
    'volume',
    t('volume'),
    () => {
      const volume = Number(live.volume ?? liveDefaults.volume);
      write('volume', volume > 0 ? 0 : lastVolume);
    },
    { class: 'md-mute' },
  );
  const setVolume = () => {
    volumeAt = performance.now();
    write('volume', Number(volume.value), { fast: true });
  };
  const volume = h('input', { class: 'md-vol', type: 'range', min: String(volumeProp.minimum), max: String(volumeProp.maximum), step: '5', title: t('volume'), 'aria-label': t('volume'), oninput: setVolume, onchange: setVolume });
  const speed = Btn({ size: 'xs', label: '1×', title: t('speed'), class: 'md-speed', onclick: (e) => openMenu(speed, speeds(), { fromKeyboard: e.detail === 0 }) });
  speed.setAttribute('aria-haspopup', 'menu');
  const speeds = () => {
    const rate = Number(live.speed ?? liveDefaults.speed);
    return [...new Set([...SPEEDS, rate])] // a cue may have set one of its own
      .sort((a, b) => a - b)
      .map((v) => ({ label: `${v}×`, active: v === rate, onClick: () => write('speed', v, { fast: true }) }));
  };
  // Picture and sound of a video, each on or off. One of them is always on: switching the last one off switches the other on.
  const plays = () => ({ video: live.stream !== 'audio', audio: live.stream !== 'video' });
  const toggle = (part, other) => () => write('stream', !plays()[part] ? liveDefaults.stream : other);
  const picture = button('monitor', t('stream.picture'), toggle('video', 'audio'), { class: 'md-picture' });
  const sound = button('music', t('stream.sound'), toggle('audio', 'video'), { class: 'md-sound' });
  const more = button('more', t('channel.menu'), (e) => openMenu(more, menu(), { fromKeyboard: e.detail === 0 }), { class: 'md-more' });
  held.mark(stop, () => `media/${id}/blank`);
  held.mark(mute, () => `media/${id}/volume`);
  const tools = h('div', { class: 'md-tools' }, loop, mute, volume, speed, picture, sound);
  const rail = createTimeline({
    t,
    getSpan: span,
    getTrim: trim,
    getPlayhead: () => (recent(seeked) ? seeked.value : elapsed()),
    onSeek: (seconds) => {
      const { start, end } = trim();
      seeked = { value: round1(clamp(seconds, start, end)), at: performance.now() };
      write('position', seeked.value, { fast: true });
      draw();
    },
    onTrim: (start, end, of) => {
      trimmed = { start: start < 0.05 ? 0 : round1(start), end: of - end < 0.05 ? 0 : round1(end), at: performance.now() };
      const { end: out } = trimmed;
      write('in', trimmed.start).then(() => write('out', out));
      draw();
    },
    onUpdate: () => draw(),
  });
  const el = h('div', { class: 'md-ch', 'data-channel': id }, h('div', { class: 'md-head' }, name, title, time), h('div', { class: 'md-bar' }, restart, play, stop, tools, more), rail.el);
  // Anywhere but on a control: files of the Library go to this channel now.
  el.addEventListener('click', (e) => !e.target.closest('button, input, select, .md-tl') && onSelect(id));

  const setIcon = (btn, icon) => {
    if (btn.dataset.icon === icon) return;
    btn.dataset.icon = icon;
    btn.querySelector('.sc-btn-ico').replaceChildren(iconEl(icon, { size: 10 }));
  };
  const setLabel = (btn, label) => {
    if (btn.title === label) return;
    btn.title = label;
    btn.setAttribute('aria-label', label);
  };

  /** What moves with the clock: the playhead, and Play, which starts a clip that is over again. */
  function draw() {
    const over = ended();
    const moving = onAir() && !live.paused && !still() && !over;
    setIcon(play, moving ? 'pause' : 'play');
    setLabel(play, moving ? t('pause') : onAir() && live.paused ? t('resume') : over ? t('restart') : t('play'));
    const total = live.file && !still() ? span() : 0;
    const { start, end } = trim();
    const shown = rail.seekValue ?? elapsed();
    at.textContent = formatRunningTime(total > 0 ? clamp(shown, 0, end) : shown);
    length.textContent = total > 0 ? formatLength(total) : '—';
    at.style.minWidth = `${length.textContent.length}ch`; // as wide at 0 s as at the end
    rail.update({ span: total, start, end, shown });
  }

  /** A file may be taken before its length is known: the channel is told, so that the playhead holds at its end. */
  function keepDuration() {
    const url = live.file;
    if (!url || probed === url || Number(live.duration) > 0 || still()) return;
    probed = url;
    probeDuration(url).then((secs) => secs > 0 && el.isConnected && live.file === url && !(Number(live.duration) > 0) && write('duration', secs));
  }

  return {
    el,
    runs,
    draw,
    select(on) {
      el.classList.toggle('sel', on);
      name.setAttribute('aria-current', String(on));
    },
    rename: () => inlineEdit(name, { instead: 'sc-input md-rename', value: channel.name, label: t('renamePrompt'), onCommit: (text) => ctx.kv.write(`channel/media/${id}`, { name: text.slice(0, 60) }, { merge: true, message: (err) => t('error', { error: err.message }) }) }),
    update(record, rec) {
      const next = record ?? {};
      if (next.file !== live.file) seeked = trimmed = probed = null;
      if (seeked && next.position === seeked.value && next.startedAt !== live.startedAt) seeked = null;
      if (trimmed) {
        const start = Number(next.start) || 0;
        const end = Number(next.end) || 0;
        if (Math.abs(start - trimmed.start) < 0.05 && Math.abs(end - trimmed.end) < 0.05) trimmed = null;
      }
      live = next;
      channel = rec;
      keepDuration();
      name.textContent = name.title = channel.name;
      title.textContent = title.title = live.file ? live.title || mediaTitle(live.file) : '';
      const clip = !!live.file && !still();
      el.classList.toggle('on-air', onAir());
      restart.disabled = !clip;
      play.disabled = !live.file || (still() && onAir() && !live.paused);
      stop.disabled = !onAir();
      time.classList.toggle('none', !clip);
      const pictures = channel.kind === 'image' && !clip; // a channel for pictures has no time and no sound
      el.classList.toggle('pictures', pictures);
      time.hidden = tools.hidden = rail.el.hidden = pictures;
      picture.hidden = sound.hidden = channel.kind === 'audio';
      speed.disabled = !clip; // a file starts at 1×
      picture.disabled = sound.disabled = mediaItemKind(live) !== 'video';
      for (const [btn, on] of [[picture, plays().video], [sound, plays().audio]]) {
        btn.classList.toggle('is-active', on && !btn.disabled);
        btn.setAttribute('aria-pressed', String(on));
      }
      loop.classList.toggle('is-active', !!live.loop);
      loop.setAttribute('aria-pressed', String(!!live.loop));
      const level = clamp(Number(live.volume ?? liveDefaults.volume), volumeProp.minimum, volumeProp.maximum);
      if (level > 0) lastVolume = level;
      setIcon(mute, level > 0 ? 'volume' : 'volumeOff');
      mute.classList.toggle('is-active', level <= 0);
      mute.setAttribute('aria-pressed', String(level <= 0));
      if (performance.now() - volumeAt > 500) volume.value = String(level);
      const rate = Number(live.speed ?? liveDefaults.speed);
      speed.textContent = `${rate}×`;
      setLabel(speed, `${t('speed')}: ${rate}×`);
      speed.classList.toggle('is-active', rate !== liveDefaults.speed);
      draw();
    },
  };
}
