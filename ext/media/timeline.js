/**
 * The Media panel's transport timeline: one rail with the trim band, in/out markers and the playhead.
 *
 * `createTimeline({ t, getSpan, getTrim, getPlayhead, onSeek, onTrim, onUpdate })` returns
 * `{ el, update({ span, start, end, shown }), seekValue, trimDrag }`. The panel owns the channel's
 * state and writes parameters; the timeline owns only the pointer/keyboard drag, so a re-render
 * while scrubbing does not lose the drag.
 */
import { clamp } from '@studio/ui-kit';
import { formatMediaTime } from '@studio/media-channel';

/** Seconds; neither marker may cross the other. */
export const MIN_TRIM = 0.2;
export const round1 = (v) => Math.round(v * 10) / 10;

/** Trim times read as tenths on a short clip and as normal media time after a minute. */
export const formatTrimTime = (seconds) => {
  const total = Math.round(Math.max(0, Number(seconds) || 0) * 10);
  const whole = formatMediaTime(Math.floor(total / 10));
  return total % 10 ? `${whole}.${total % 10}` : whole;
};

export function createTimeline({ t, getSpan, getTrim, getPlayhead, onSeek, onTrim, onUpdate }) {
  const rail = document.createElement('div');
  rail.className = 'md-tl-rail';
  const range = document.createElement('div');
  range.className = 'md-tl-range';
  const fill = document.createElement('div');
  fill.className = 'md-tl-fill';
  const head = document.createElement('div');
  head.className = 'md-tl-head';
  const seek = document.createElement('div');
  seek.className = 'md-tl-seek';
  seek.setAttribute('role', 'slider');
  seek.tabIndex = 0;
  seek.setAttribute('aria-label', t('seek'));
  const startH = document.createElement('div');
  startH.className = 'md-tl-handle md-tl-in';
  startH.setAttribute('role', 'slider');
  startH.tabIndex = 0;
  startH.setAttribute('aria-label', t('start'));
  startH.title = t('start');
  startH.append(Object.assign(document.createElement('div'), { className: 'md-tl-grip' }));
  const endH = document.createElement('div');
  endH.className = 'md-tl-handle md-tl-out';
  endH.setAttribute('role', 'slider');
  endH.tabIndex = 0;
  endH.setAttribute('aria-label', t('end'));
  endH.title = t('end');
  endH.append(Object.assign(document.createElement('div'), { className: 'md-tl-grip' }));
  rail.append(range, fill, head, seek, startH, endH);
  const startTip = document.createElement('span');
  startTip.className = 'md-tl-tip';
  startTip.setAttribute('aria-hidden', 'true');
  const endTip = document.createElement('span');
  endTip.className = 'md-tl-tip';
  endTip.setAttribute('aria-hidden', 'true');
  const tips = document.createElement('div');
  tips.className = 'md-tl-tips';
  tips.append(startTip, endTip);
  const el = document.createElement('div');
  el.className = 'md-tl';
  el.append(rail, tips);

  let seekValue = null; // seconds under the pointer while scrubbing the rail
  let trimDrag = null; // { edge, s0, e0, start, end, x, width, span } while dragging an in/out marker

  const update = () => onUpdate();
  const secondsAt = (clientX) => {
    const span = getSpan();
    const rect = seek.getBoundingClientRect();
    return span > 0 ? clamp(((clientX - rect.left) / Math.max(1, rect.width)) * span, 0, span) : 0;
  };

  seek.addEventListener('pointerdown', (e) => {
    if (e.button > 0 || !(getSpan() > 0)) return;
    e.preventDefault();
    seek.setPointerCapture(e.pointerId);
    seek.focus({ preventScroll: true });
    el.classList.add('dragging');
    seekValue = secondsAt(e.clientX);
    update();
  });
  seek.addEventListener('pointermove', (e) => {
    if (seekValue == null) return;
    seekValue = secondsAt(e.clientX);
    update();
  });
  const endScrub = (e) => {
    if (seekValue == null) return;
    const value = seekValue;
    seekValue = null;
    el.classList.remove('dragging');
    try {
      seek.releasePointerCapture(e.pointerId);
    } catch {
      /* already released */
    }
    onSeek(value);
  };
  seek.addEventListener('pointerup', endScrub);
  seek.addEventListener('pointercancel', endScrub);
  seek.addEventListener('keydown', (e) => {
    const span = getSpan();
    if (!(span > 0)) return;
    const { start, end } = getTrim();
    // Keyboard steps start from the last committed position, not the interpolated playhead.
    let v = clamp(getPlayhead(), start, end);
    if (e.key === 'ArrowLeft' || e.key === 'ArrowDown') v -= e.shiftKey ? 5 : 1;
    else if (e.key === 'ArrowRight' || e.key === 'ArrowUp') v += e.shiftKey ? 5 : 1;
    else if (e.key === 'Home') v = start;
    else if (e.key === 'End') v = end;
    else return;
    e.preventDefault();
    onSeek(v);
  });

  const wireHandle = (edge, elHandle) => {
    elHandle.addEventListener('pointerdown', (e) => {
      e.preventDefault();
      e.stopPropagation();
      const span = getSpan();
      if (e.button > 0 || !(span > 0)) return;
      const { start, end } = getTrim();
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
      update();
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
      onTrim(start, end, span);
    };
    elHandle.addEventListener('pointerup', finish);
    elHandle.addEventListener('pointercancel', finish);
    elHandle.addEventListener('keydown', (e) => {
      const span = getSpan();
      if (!(span > 0)) return;
      const { start, end } = getTrim();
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
      onTrim(edge === 'start' ? v : start, edge === 'start' ? end : v, span);
    });
  };
  wireHandle('start', startH);
  wireHandle('end', endH);

  function render({ span, start, end, shown }) {
    const pct = (seconds) => (span > 0 ? clamp((seconds / span) * 100, 0, 100) : 0);
    const active = span > 0;
    const ps = pct(start);
    const pe = pct(end);
    const ph = pct(clamp(shown, start, end));
    el.classList.toggle('empty', !active);
    seek.tabIndex = active ? 0 : -1;
    seek.setAttribute('aria-disabled', String(!active));
    startH.tabIndex = active ? 0 : -1;
    endH.tabIndex = active ? 0 : -1;
    if (!active) return;

    range.style.left = `${ps}%`;
    range.style.right = `${100 - pe}%`;
    fill.style.left = `${ps}%`;
    fill.style.width = `${Math.max(0, ph - ps)}%`;
    head.style.left = `${ph}%`;
    startH.style.left = `${ps}%`;
    endH.style.left = `${pe}%`;

    const placeTip = (tip, percent, text, edge) => {
      tip.style.left = `${percent}%`;
      tip.classList.toggle('edge-l', percent < 7);
      tip.classList.toggle('edge-r', percent > 93);
      if (tip.textContent !== text) tip.textContent = text;
      tip.title = `${edge === 'start' ? t('start') : t('end')} · ${text}`;
    };
    placeTip(startTip, ps, formatTrimTime(start), 'start');
    placeTip(endTip, pe, formatTrimTime(end), 'end');

    seek.setAttribute('aria-valuemin', String(round1(start)));
    seek.setAttribute('aria-valuemax', String(round1(end)));
    seek.setAttribute('aria-valuenow', String(round1(clamp(shown, start, end))));
    seek.setAttribute('aria-valuetext', `${formatMediaTime(shown)} / ${formatMediaTime(span)}`);
    const gap = Math.min(MIN_TRIM, span);
    startH.setAttribute('aria-valuemax', String(round1(Math.max(0, end - gap))));
    startH.setAttribute('aria-valuenow', String(round1(start)));
    startH.setAttribute('aria-valuetext', formatTrimTime(start));
    startH.title = `${t('start')} · ${formatTrimTime(start)}`;
    endH.setAttribute('aria-valuemin', String(round1(Math.min(span, start + gap))));
    endH.setAttribute('aria-valuemax', String(round1(span)));
    endH.setAttribute('aria-valuenow', String(round1(end)));
    endH.setAttribute('aria-valuetext', formatTrimTime(end));
    endH.title = `${t('end')} · ${formatTrimTime(end)}`;
  }

  return {
    el,
    update: render,
    get seekValue() {
      return seekValue;
    },
    get trimDrag() {
      return trimDrag;
    },
  };
}
