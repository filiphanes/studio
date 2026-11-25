/** clock panel of the shell extension (moved from the shell's built-in panels). */
import van from 'vanjs-core';
import { cx } from '@studio/ui-kit';
import { t, formatDate } from '@studio/i18n';
import { fmtDuration, pad, useStyle } from '../common.js';

export const icon = 'clock'; // the panel menu reads this literal (core/hub/manifest.go discoverPanels)

const { div, label } = van.tags;

export function mount(el, ctx) {
  useStyle(ctx);
  const FPS = 25;
  const timer = van.state({ running: false, startedAt: 0, accumulated: 0 });
  const dateText = () => formatDate(ctx.bus.now(), { weekday: 'long', year: 'numeric', month: 'short', day: 'numeric' });
  const date = van.state(dateText());
  const tc = div({ class: 'tc mono' });
  const timerEl = div({ class: 'tc-timer mono' });
  const elapsed = () => timer.val.accumulated + (timer.val.running ? ctx.bus.now() - timer.val.startedAt : 0);

  van.add(
    el,
    div(
      { class: () => cx('bi-clock', timer.val.running && 'running') },
      div({ class: 'tc-label' }, t('clock.tod', { fps: FPS })),
      tc,
      div({ class: 'tc-date' }, date),
      div({ class: 'tc-row' }, div({ class: 'tc-tblock' }, div({ class: 'tc-label' }, t('clock.timer')), timerEl)),
    ),
  );

  let raf = 0;
  let lastKey = -1;
  // A clock behind an inactive tab (or otherwise off screen) skips its 25 fps DOM writes.
  let visible = true;
  const io = new IntersectionObserver(([entry]) => (visible = entry?.isIntersecting ?? true), { threshold: 0 });
  io.observe(el);
  const tick = () => {
    raf = requestAnimationFrame(tick);
    if (!visible) return;
    const now = new Date(ctx.bus.now());
    const frame = Math.floor((now.getMilliseconds() / 1000) * FPS);
    const key = now.getSeconds() * FPS + frame;
    if (key === lastKey) return;
    lastKey = key;
    tc.textContent = `${now.toTimeString().slice(0, 8)}:${pad(frame)}`;
    const elapsedText = fmtDuration(elapsed());
    if (timerEl.textContent !== elapsedText) timerEl.textContent = elapsedText;
    if (key === 0) date.val = dateText();
  };
  tick();

  const putTimer = (t) => ctx.kv.put('timer.onair', t).catch((err) => ctx.toast?.(err.message, 'error'));
  const startBtn = ctx.header.addButton({
    icon: 'play',
    label: t('clock.start'),
    title: t('clock.startTitle'),
    onClick: () =>
      timer.val.running
        ? putTimer({ running: false, startedAt: 0, accumulated: elapsed() })
        : putTimer({ running: true, startedAt: ctx.bus.now(), accumulated: timer.val.accumulated }),
  });
  ctx.header.addButton({ icon: 'reset', title: t('clock.reset'), hold: true, onClick: () => putTimer({ running: false, startedAt: 0, accumulated: 0 }) });
  const setTimer = (v) => {
    timer.val = v ?? { running: false, startedAt: 0, accumulated: 0 };
    startBtn.setActive(timer.val.running);
    startBtn.setLabel(t(timer.val.running ? 'clock.stop' : 'clock.start'));
  };
  ctx.kv.watch('timer.onair', (_k, v) => setTimer(v));
  return () => {
    cancelAnimationFrame(raf);
    io.disconnect();
  };
}
