// ===============================================================
// results_bars.mjs — RESULTS BARS (broadcast pack)
//
// Poll / election results: a title and a horizontal bar per row. Rows
// are "Label | value | colour" per line, or a JSON list of
// { label, value, color }. Percent, or absolute against a maximum
// (0 = the largest value); optionally sorted.
//
// The bars and their numbers are a pure function of time: each row grows
// from where it was to its value over GROW_MS, starting at the take's
// moment (+ the panel's entrance, + a stagger per row) or at an
// update's moment — so every renderer paints the same frame, whenever
// the command reached it. paintBars(now) is that function.
// ===============================================================
import BroadcastGraphic, { easeOutCubic } from '../_broadcast.mjs';

const PALETTE = ['#3d9be9', '#e8a317', '#35c98a', '#e57ba0', '#a78bfa', '#4cc3d9', '#e58a5a', '#8fa8c9'];
const GROW_MS = 1200;
const STAGGER = 120;
const AFTER_ENTRANCE = 400;

const CSS = `
  .rb-frame { align-items: center; justify-content: center; }
  .rb { width: var(--rb-w, 60vw); box-sizing: border-box; padding: 1.6vw 2vw 1.2vw; background: var(--ograf-bg-color, #111); }
  .rb.bc-in { animation: rbIn 500ms var(--bc-ease) both; }
  .rb.bc-out { animation: rbOut 400ms var(--bc-ease-in) both; }
  .rb-title { font-size: 2.3vw; font-weight: 800; line-height: 1.1; color: var(--ograf-h1-color, #fff); margin-bottom: 1.2vw; }
  .rb-title:empty { display: none; }
  .rb-row { display: grid; grid-template-columns: minmax(8vw, 22%) 1fr 8vw; align-items: center; gap: 1vw;
            margin-bottom: .8vw; font-size: 1.6vw; line-height: 1.2; }
  .rb-row.bc-in { animation: rbRow 400ms var(--bc-ease) both; }
  .rb-label { color: var(--ograf-h2-color, #ccc); white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
  .rb-track { height: 2.2vw; background: rgba(255, 255, 255, .08); position: relative; overflow: hidden; }
  .rb-bar { position: absolute; left: 0; top: 0; bottom: 0; width: 0; }
  .rb-val { text-align: right; font-weight: 800; color: var(--ograf-h1-color, #fff); font-variant-numeric: tabular-nums; }
  @keyframes rbIn { from { opacity: 0; transform: translateY(1.5vw); } to { opacity: 1; transform: none; } }
  @keyframes rbOut { from { opacity: 1; } to { opacity: 0; } }
  @keyframes rbRow { from { opacity: 0; transform: translateX(-1vw); } to { opacity: 1; transform: none; } }
`;

const HTML = `
  <div class="bc-frame rb-frame">
    <div class="rb bc-font" data-in="0" data-out="0">
      <div class="rb-title" data-in="150"></div>
      <div class="rb-rows"></div>
    </div>
  </div>`;

function parseRows(raw) {
  const s = String(raw == null ? '' : raw).trim();
  if (!s) return [];
  if (s.startsWith('[')) {
    try {
      const list = JSON.parse(s);
      if (Array.isArray(list)) {
        return list.filter((r) => r && typeof r === 'object').map((r) => ({
          label: String(r.label ?? r.name ?? ''), value: parseFloat(String(r.value ?? '').replace(',', '.')), color: String(r.color || ''),
        }));
      }
    } catch (e) { /* not JSON: lines */ }
  }
  return s.split(/\r?\n/).map((line) => line.trim()).filter(Boolean).map((line) => {
    const [label, value, color] = line.split('|').map((x) => x.trim());
    return { label: label || '', value: parseFloat(String(value || '').replace(',', '.')), color: color || '' };
  });
}

class Graphic extends BroadcastGraphic {
  constructor() {
    super('results_bars', CSS, HTML);
    this.inMs = 900;
    this.outMs = 400;
    this.__rows = [];
    this.__grow = null;   // { start, stagger, from: Map, to: Map }
    this.__update = null;
  }

  // rows → [{ key, label, value, color }] in display order
  rows() {
    const seen = {};
    const out = parseRows(this.val('rows', '')).map((r, i) => {
      seen[r.label] = (seen[r.label] || 0) + 1;
      return {
        key: r.label + '#' + seen[r.label],
        label: r.label,
        value: Number.isFinite(r.value) ? Math.max(0, r.value) : 0,
        color: r.color || this.str('barColor', '') || PALETTE[i % PALETTE.length],
      };
    });
    if (this.flag('sort', false)) out.sort((a, b) => b.value - a.value);
    return out;
  }

  scale() {
    if (this.str('mode', 'percent') !== 'absolute') return 100;
    const max = this.num('max', 0, 0);
    return max > 0 ? max : Math.max(1e-9, ...this.__rows.map((r) => r.value));
  }

  label(v) {
    const text = v.toFixed(this.num('decimals', 0, 0, 3));
    if (this.str('mode', 'percent') !== 'absolute') return text + '%';
    const unit = this.str('suffix', '');
    return unit ? text + ' ' + unit : text;
  }

  // a row's value at `now` in the current growth (0 before any)
  valueAt(row, i, now) {
    const g = this.__grow;
    if (!g) return 0;
    const from = g.from.get(row.key) || 0;
    const to = g.to.has(row.key) ? g.to.get(row.key) : 0;
    return from + (to - from) * easeOutCubic((now - (g.start + i * g.stagger)) / GROW_MS);
  }

  // paint the frame of `now`; true once every bar has landed
  paintBars(now) {
    const els = this.all('.rb-row');
    const max = this.scale();
    this.__rows.forEach((row, i) => {
      const el = els[i];
      if (!el) return;
      const v = this.valueAt(row, i, now);
      el.querySelector('.rb-bar').style.width = Math.min(100, (v / max) * 100).toFixed(3) + '%';
      el.querySelector('.rb-val').textContent = this.label(v);
    });
    const g = this.__grow;
    return !g || now >= g.start + Math.max(0, this.__rows.length - 1) * g.stagger + GROW_MS;
  }

  grow(start, stagger, fromNow) {
    const prev = this.__grow ? this.__rowsBefore || this.__rows : [];
    const from = new Map();
    if (fromNow !== undefined) prev.forEach((row, i) => from.set(row.key, this.valueAt(row, i, fromNow)));
    this.__grow = { start, stagger, from, to: new Map(this.__rows.map((r) => [r.key, r.value])) };
    if (this.__playing) this.frames((now) => this.paintBars(now));
    else this.paintBars(this.clock());
  }

  async updateAction(params) {
    this.__update = params || {};
    return super.updateAction(params);
  }

  render() {
    if (!this.q('.rb')) return;
    this.safeArea('safeArea', 5);
    this.q('.rb').style.setProperty('--rb-w', this.num('width', 60, 30, 90) + 'vw');
    this.q('.rb-title').textContent = this.str('title', '');
    this.__rowsBefore = this.__rows;
    this.__rows = this.rows();
    this.inMs = 900 + Math.max(0, this.__rows.length - 1) * 100;
    // rows built while on air show at once (no entrance replay); before the
    // take they carry their entrance offsets
    this.q('.rb-rows').replaceChildren(...this.__rows.map((row, i) => {
      const el = document.createElement('div');
      el.className = 'rb-row';
      if (!this.__playing) el.setAttribute('data-in', String(300 + i * 100));
      const label = document.createElement('div');
      label.className = 'rb-label';
      label.textContent = row.label;
      const track = document.createElement('div');
      track.className = 'rb-track';
      const bar = document.createElement('div');
      bar.className = 'rb-bar';
      bar.style.background = row.color;
      track.appendChild(bar);
      const val = document.createElement('div');
      val.className = 'rb-val';
      el.append(label, track, val);
      return el;
    }));
    const upd = this.__update;
    this.__update = null;
    if (this.__playing) {
      const at = upd ? this.momentOf(upd) : this.clock();
      this.grow(at, 0, at);
    } else {
      this.__grow = null;
      this.paintBars(this.clock());
    }
    this.__rowsBefore = null;
  }

  onEnter(delay, opts) {
    this.__rowsBefore = null;
    if (opts.skip) {
      this.__grow = { start: -Infinity, stagger: 0, from: new Map(), to: new Map(this.__rows.map((r) => [r.key, r.value])) };
      this.paintBars(this.clock());
      return;
    }
    this.grow(this.__startAt + AFTER_ENTRANCE, STAGGER);
  }
}

export default Graphic;
