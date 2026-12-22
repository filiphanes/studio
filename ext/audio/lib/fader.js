/**
 * A mixing desk's fader for a touch screen: a level can only move with the finger that holds it, never to it.
 *
 * It is not <sc-fader>, because that one sets the level where its track is pressed, goes to the top on End and lets a
 * second finger move the first one's drag: here each of those is a sudden level in a room. Any press on the column
 * takes hold of the fader where it stands; the first few pixels are given away, so a tap or the start of a sideways
 * scroll changes nothing; one finger holds one fader, and any number of faders are held at once. The keyboard's side is a
 * range input, unseen: the shell's shortcuts take the arrow keys from anything else that has the focus.
 *
 *   createFader({ label, onInput(db), onHeld(held) }) → { el, set(db | null), enable(on), release(), held, meter(levels | null), text(db) }
 *     set      the level the desk reports; it waits while the fader is held. null: not known, shown as such
 *     release  lets go without a further change (the desk went away, or the fader is about to mean another level)
 *     meter    { in, out } in dB, null for one the desk does not tell
 */
import { h } from '@studio/ui-kit';
import { MAX_DB, OFF_DB, dbToPosition, formatDb, positionToDb } from './model.js';

const SLACK_PX = 4;
const METER_FLOOR = -60;
const TICKS = [10, 5, 0, -5, -10, -20, -30, -40, -60];

export const FADER_CSS = `
.wf { position:relative; flex:1; min-height:120px; display:flex; justify-content:center; gap:3px; touch-action:pan-x; cursor:ns-resize; user-select:none; -webkit-user-select:none; }
.wf.off { cursor:default; }
.wf-travel { position:relative; width:46px; margin:15px 0; }
.wf-slot { position:absolute; inset:0 auto 0 calc(50% + 6px); width:3px; margin-left:-1px; background:var(--bg-deep); border:1px solid var(--border-strong); }
.wf-tick { position:absolute; left:0; right:0; height:1px; background:var(--border); }
.wf-tick::before { content:attr(data-db); position:absolute; left:0; top:-5px; padding-right:2px; background:var(--wf-bg, var(--panel)); font:9px/10px var(--mono); color:var(--text-faint); }
.wf-tick.zero { background:var(--border-strong); }
.wf-tick.zero::before { color:var(--text-dim); }
.wf-cap { position:absolute; left:14px; right:-4px; height:28px; bottom:calc(var(--p, 0) * 100% - 14px); background:var(--header-2); border:1px solid var(--border-strong); }
.wf-cap::after { content:''; position:absolute; left:0; right:0; top:50%; height:2px; margin-top:-1px; background:var(--text); }
.wf.held .wf-cap { background:var(--border-strong); }
.wf-keys { position:absolute; inset:0; width:100%; height:100%; margin:0; opacity:0; pointer-events:none; }
.wf:has(:focus-visible) .wf-cap { outline:2px solid var(--accent); outline-offset:1px; }
.wf.off .wf-cap, .wf.unknown .wf-cap { opacity:.4; }
.wf-meter { position:relative; width:5px; margin:15px 0; background:var(--bg-deep); overflow:hidden; }
.wf-meter > i { position:absolute; inset:0; background:var(--ok); transform-origin:bottom; transform:scaleY(0); }
.wf-meter.across { width:auto; height:5px; margin:0; }
.wf-meter.across > i { transform-origin:left; transform:scaleX(0); }
.wf-meter.hot > i { background:var(--warn); }
.wf-meter.clip > i { background:var(--err); }
.wf-takes { position:relative; display:block; width:64px; height:8px; background:var(--bg-deep); overflow:hidden; }
.wf-takes > i { position:absolute; inset:0; background:var(--warn); transform-origin:right; transform:scaleX(0); }
`;

/** What a gate or a compressor takes away now, up to 24 dB, from the right. */
export function createTakes(title) {
  const bar = h('i');
  let shown = '';
  return {
    el: h('span', { class: 'wf-takes', title }, bar),
    set(db) {
      const next = `scaleX(${Math.min(1, Math.max(0, -(db ?? 0)) / 24).toFixed(2)})`;
      if (next !== shown) bar.style.transform = shown = next;
    },
  };
}

/** One level bar, −60…0 dB, upright or `across`. */
export function createMeter(title, { across = false } = {}) {
  const bar = h('i');
  const el = h('div', { class: `wf-meter${across ? ' across' : ''}`, title });
  el.append(bar);
  let shown = null;
  return {
    el,
    set(db) {
      const level = Number.isFinite(db) ? Math.round(Math.max(METER_FLOOR, Math.min(0, db)) * 4) / 4 : METER_FLOOR;
      if (level === shown) return;
      shown = level;
      bar.style.transform = `scale${across ? 'X' : 'Y'}(${1 - level / METER_FLOOR})`;
      el.classList.toggle('clip', level >= -0.5);
      el.classList.toggle('hot', level >= -9 && level < -0.5);
    },
  };
}

export function createFader({ label, onInput, onHeld = () => {}, meterTitles = null }) {
  const cap = h('div', { class: 'wf-cap' });
  const travel = h('div', { class: 'wf-travel' });
  for (const db of TICKS) {
    const tick = h('div', { class: `wf-tick${db === 0 ? ' zero' : ''}`, 'data-db': Math.abs(db) });
    tick.style.bottom = `${dbToPosition(db) * 100}%`;
    travel.append(tick);
  }
  travel.append(h('div', { class: 'wf-slot' }), cap);
  const keys = h('input', { type: 'range', class: 'wf-keys', min: OFF_DB, max: MAX_DB, step: 'any', 'aria-orientation': 'vertical', 'aria-label': label });
  const el = h('div', { class: 'wf' });
  const meters = meterTitles ? meterTitles.map((title) => createMeter(title)) : [];
  el.append(keys, travel, ...meters.map((m) => m.el));

  let level = null; // what is shown
  let enabled = true;
  let hold = null; // { pointerId, y, position, moved }

  const show = (db) => {
    level = db;
    el.classList.toggle('unknown', db === null);
    el.style.setProperty('--p', dbToPosition(db ?? OFF_DB).toFixed(4));
    keys.value = db ?? OFF_DB;
    keys.setAttribute('aria-valuetext', `${formatDb(db)} dB`);
  };
  const move = (position) => {
    const db = positionToDb(position);
    if (db === level) return;
    show(db);
    onInput(db);
  };
  const letGo = () => {
    if (!hold) return;
    const { pointerId } = hold;
    hold = null;
    el.classList.remove('held');
    if (el.hasPointerCapture(pointerId)) el.releasePointerCapture(pointerId);
    onHeld(false);
  };

  el.addEventListener('pointerdown', (e) => {
    if (hold || !enabled || level === null || e.button !== 0) return;
    e.preventDefault(); // the focus goes to the keyboard's side, not to the page
    keys.focus({ preventScroll: true, focusVisible: false });
    el.setPointerCapture(e.pointerId);
    hold = { pointerId: e.pointerId, y: e.clientY, position: dbToPosition(level), moved: false };
    el.classList.add('held');
    onHeld(true);
  });
  el.addEventListener('pointermove', (e) => {
    if (e.pointerId !== hold?.pointerId) return;
    const dy = hold.y - e.clientY;
    if (!hold.moved) {
      if (Math.abs(dy) < SLACK_PX) return;
      hold.moved = true;
      hold.y = e.clientY;
      return;
    }
    hold.y = e.clientY;
    hold.position = Math.min(1, Math.max(0, hold.position + (dy / travel.clientHeight) * (e.shiftKey ? 0.1 : 1)));
    move(hold.position);
  });
  for (const end of ['pointerup', 'pointercancel', 'lostpointercapture']) el.addEventListener(end, (e) => e.pointerId === hold?.pointerId && letGo());
  keys.addEventListener('keydown', (e) => {
    if (e.key === 'End' || e.key.startsWith('Arrow')) e.preventDefault(); // the input's own steps, and its jump to the top
    const step = { ArrowUp: 0.0125, ArrowDown: -0.0125, PageUp: 0.05, PageDown: -0.05, Home: -1 }[e.key];
    if (step === undefined || e.ctrlKey || e.metaKey || e.altKey) return;
    e.preventDefault();
    if (enabled && level !== null && !hold) move(Math.min(1, Math.max(0, dbToPosition(level) + step * (e.shiftKey && step !== -1 ? 0.2 : 1))));
  });

  show(null);
  return {
    el,
    get held() {
      return hold !== null;
    },
    set: (db) => {
      if (!hold && db !== level) show(db);
    },
    enable(on) {
      if (on === enabled) return;
      enabled = on;
      keys.disabled = !on;
      el.classList.toggle('off', !on);
      if (!on) letGo();
    },
    release: letGo,
    meter(levels) {
      meters[0]?.set(levels?.in ?? null);
      meters[1]?.set(levels?.out ?? null);
    },
  };
}
