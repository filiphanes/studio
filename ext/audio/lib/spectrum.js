/**
 * The desk's spectrum on a canvas: in the Spectrum panel and behind the curves of the equalisers. The desk calculates it and says
 * a byte per band (lib/model.js), so a frame costs one path of rectangles. Nothing runs between frames, and nobody asks the desk
 * for them, or receives them, while no visible panel shows them.
 */
import { EQ_MAX_HZ, EQ_MIN_HZ } from './eq.js';
import { PREFIX, RTA, bandHz, parseStrip } from './model.js';
import { holdToken, remembered, stripTitle, viewId } from './ui.js';

export const SPECTRUM_CSS = `
.ws-canvas { position:absolute; left:0; top:0; width:100%; height:100%; color:var(--accent-fill); outline-color:var(--text-dim); pointer-events:none; }
.wc-eq .ws-canvas, .wz-bands .ws-canvas { opacity:.5; }
.wc-eq:has(.ws-canvas) small, .wz-bands:has(.ws-canvas) small { color:var(--text-dim); }
.wz-bands:has(.ws-canvas) .wz-band.is-sel { background:color-mix(in srgb, var(--header-2) 50%, transparent); }
.ws-history { position:absolute; top:0; height:100%; color:var(--text); outline-color:var(--accent-fill); background-color:var(--bg-deep); pointer-events:none; }
.ws-show { max-width:180px; height:28px; overflow:hidden; text-overflow:ellipsis; white-space:nowrap; letter-spacing:0; text-transform:none; }
.ws-show.on { background:var(--accent-fill); }
.ws-show.else { box-shadow:inset 0 0 0 1px var(--accent); }
`;

const SOURCE = `${PREFIX}${RTA}/source`;
const NOW = `${PREFIX}${RTA}/now`;
/** The strip (or `Monitor`, `OFF`) the desk's analyser listens to: what it says in truth, where it does, else what is set. */
export const heardNow = (ctx) => ctx.kv.get(NOW) ?? ctx.kv.get(SOURCE);
export const sourceTitle = (ctx, id) => (parseStrip(id) ? stripTitle(ctx, ...parseStrip(id)) : (id ?? '—'));
/** Asks the desk to listen to a strip; one it listens to already is not asked for again. */
export const listenTo = (ctx, writer, id) => (ctx.kv.get(SOURCE) !== id || heardNow(ctx) !== id) && writer.send(SOURCE, id);

/** The frames, for as long as the panel is visible and `wanted()`: `onFrame(bytes)`, and null when they end. Call the result when `wanted` may differ. */
export function watchSpectrum(ctx, desk, wanted, onFrame) {
  const token = `audio/@watchrta/${viewId(ctx)}`;
  let off = null;
  const draw = ctx.ui.rafThrottle((bytes) => off && onFrame(bytes));
  const want = () => desk.online && !!desk.about?.rta && wanted();
  const hold = holdToken(ctx, () => (want() ? token : null));
  const update = () => {
    hold();
    const on = !ctx.suspended && want();
    if (on === !!off) return;
    if (on) off = ctx.bus.subscribe('audio/@rta', (bytes) => bytes?.byteLength && draw(bytes));
    else {
      off();
      off = null;
      onFrame(null);
    }
  };
  ctx.onSuspend(update);
  update();
  return update;
}

/**
 * `{ el, draw(bytes | null), scale(top, bottom), hold(on), dispose() }`: the bands between `low` and `high` Hz, over the octaves, from `top` to `bottom` dB.
 * `hold`: a line at the highest each band has reached since. `about()` is the desk's `rta`.
 */
export function spectrumCanvas(ctx, about, { low = EQ_MIN_HZ, high = EQ_MAX_HZ, top = 0, bottom = -90 } = {}) {
  const el = ctx.ui.h('canvas', { class: 'ws-canvas', 'aria-hidden': 'true' });
  const c = el.getContext('2d');
  let [width, height] = [0, 0];
  let rta = null; // whose bands `edges` are
  let edges = [];
  let colours = [];
  let shown = null;
  let peaks = null; // the highest of each band, as bytes: the smallest

  /** Where each band begins, in pixels of the canvas: calculated once for a size and a desk. */
  const lay = () => {
    rta = about();
    const half = (rta.to / rta.from) ** (0.5 / (rta.bands - 1));
    edges = Array.from({ length: rta.bands + 1 }, (_, i) => Math.round((Math.log(bandHz(rta, i) / half / low) / Math.log(high / low)) * width));
  };
  const y = (byte) => Math.min(height, Math.max(0, Math.round(((byte / 2 + top) / (top - bottom)) * height)));
  const paint = () => {
    if (!width || !height) return;
    c.clearRect(0, 0, width, height);
    if (!shown || !about()) return;
    if (rta !== about()) lay();
    if (shown.length !== rta.bands) return;
    const gap = edges[1] - edges[0] > 4 ? 1 : 0;
    c.beginPath();
    for (let i = 0; i < rta.bands; i++) c.rect(edges[i], y(shown[i]), edges[i + 1] - edges[i] - gap, height);
    c.fillStyle = colours[0];
    c.fill();
    if (peaks?.length !== rta.bands) return;
    c.beginPath();
    for (let i = 0; i < rta.bands; i++) c.rect(edges[i], y(peaks[i]) - 1, edges[i + 1] - edges[i] - gap, 2);
    c.fillStyle = colours[1];
    c.fill();
  };
  const sizes = new ResizeObserver(([{ contentRect }]) => {
    const style = getComputedStyle(el);
    colours = [style.color, style.outlineColor];
    width = el.width = Math.round(contentRect.width * devicePixelRatio);
    height = el.height = Math.round(contentRect.height * devicePixelRatio);
    rta = null;
    paint();
  });
  sizes.observe(el);

  return {
    el,
    draw(bytes) {
      if (!bytes && !shown) return;
      shown = bytes;
      if (bytes && peaks) {
        if (peaks.length !== bytes.length) peaks = bytes.slice();
        else for (let i = 0; i < bytes.length; i++) if (bytes[i] < peaks[i]) peaks[i] = bytes[i];
      }
      paint();
    },
    scale(nextTop, nextBottom) {
      [top, bottom] = [nextTop, nextBottom];
      paint();
    },
    hold(on) {
      peaks = on ? (shown?.slice() ?? new Uint8Array()) : null;
      paint();
    },
    dispose: () => sizes.disconnect(),
  };
}

/**
 * The spectrum behind a panel's equalisers. `layer({ strip, low, high })` makes one: `strip()` is what its equaliser is heard on, `el`
 * its canvas and `button` what shows it. There is one analyser in the desk for everybody, so a layer is drawn only while that
 * listens to its strip, and the button names the one it listens to instead. A press asks for this strip; so does `follow(id)`, when
 * the operator opens another strip with the spectrum on. Nothing else does: not a reload, nor another station's choice.
 */
export function spectrumBehind(ctx, desk, writer) {
  const { h } = ctx.ui;
  const { t } = ctx;
  const choice = remembered(ctx, 'spectrum');
  const isOn = () => choice.get() === 'on';
  const layers = new Set();
  const shows = (layer) => isOn() && !!layer.strip() && layer.strip() === heardNow(ctx);
  const watch = watchSpectrum(ctx, desk, () => [...layers].some(shows), (bytes) => layers.forEach((l) => l.canvas.draw(shows(l) ? bytes : null)));
  const listen = (id) => desk.usable && listenTo(ctx, writer(), id);
  const update = () => {
    watch();
    for (const l of layers) l.update();
  };
  return {
    update,
    follow: (id) => isOn() && !ctx.suspended && desk.about?.rta?.kinds.includes(id.split('/')[0]) && listen(id),
    layer({ strip, low, high }) {
      const canvas = spectrumCanvas(ctx, () => desk.about?.rta, { low, high });
      const button = h('button', { type: 'button', class: 'sc-btn ws-show', 'data-spectrum': '' });
      button.addEventListener('click', (e) => {
        e.preventDefault(); // in a summary, a press does not fold
        if (shows(layer)) choice.set('off');
        else {
          choice.set('on');
          listen(strip());
        }
        update();
      });
      const layer = {
        strip,
        canvas,
        el: canvas.el,
        button,
        update() {
          const on = shows(layer);
          const other = isOn() && !on;
          button.hidden = !desk.about?.rta?.kinds.includes(strip()?.split('/')[0]);
          button.classList.toggle('on', on);
          button.classList.toggle('else', other);
          button.setAttribute('aria-pressed', String(on));
          button.disabled = !desk.usable && !on;
          const title = other ? t('spectrum.other', { source: sourceTitle(ctx, heardNow(ctx)) }) : t('spectrum.behind');
          const text = other ? `${t('spectrum')}: ${sourceTitle(ctx, heardNow(ctx))}` : t('spectrum');
          if (button.title !== title) button.title = title;
          if (button.textContent !== text) button.textContent = text;
          if (!on) canvas.draw(null);
        },
        dispose() {
          canvas.dispose();
          layers.delete(layer);
        },
      };
      layers.add(layer);
      layer.update();
      return layer;
    },
  };
}
