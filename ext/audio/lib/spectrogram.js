/**
 * What the spectrum was: a row of the picture for every tenth of a second, the newest at the top, a level as a shade of one colour.
 * It lives on the frames the Spectrum panel gets anyway. A row is drawn once, when it is complete, and the picture is moved
 * down by a copy within its own canvas, which has a pixel per band and row and is stretched to its place by the browser.
 */
import { EQ_MAX_HZ, EQ_MIN_HZ } from './eq.js';
import { bandHz } from './model.js';

export const ROW_MS = 100;
export const ROWS = 300;
/** The hub leaves out frames that repeat, but for one a second. A longer silence means that nobody was listening. */
const STALE_MS = 2500;
const [EMPTY, FRAME, FIRST] = [0, 1, 2];

/**
 * The rows, without a picture: `add(bytes, ms)` → how many are complete since the last call. A row holds the loudest of each band
 * in its time, so nothing short is lost. `ago(i)`: the bytes `i` rows back, null where nothing was heard, `starts(i)` whether
 * another source begins there. `end()`: no more frames for now, `begin()`: what comes next is of another source.
 */
export function createHistory({ rows = ROWS, rowMs = ROW_MS } = {}) {
  let bands = 0;
  let held = new Uint8Array(); // a ring of rows
  const kinds = new Uint8Array(rows);
  let head = 0; // where the next row goes
  let open = null; // the row being made
  let last = null; // the frame that holds until another comes
  let row = 0; // the number of the open one, or of the last
  let heard = -Infinity; // when `last` came
  let first = false;

  const push = (kind, bytes) => {
    kinds[head] = kind;
    if (bytes) held.set(bytes, head * bands);
    head = (head + 1) % rows;
  };
  const at = (i) => (head - 1 - i + 2 * rows) % rows;
  const close = () => {
    if (!open) return 0;
    push(first ? FIRST : FRAME, open);
    first = false;
    open = null;
    return 1;
  };
  return {
    add(bytes, ms) {
      if (bytes.length !== bands) {
        bands = bytes.length;
        held = new Uint8Array(rows * bands);
        kinds.fill(EMPTY);
        [open, last] = [null, null];
      }
      const now = Math.floor(ms / rowMs);
      let done = 0;
      if (open && now === row) for (let i = 0; i < bands; i++) open[i] = Math.min(open[i], bytes[i]);
      else {
        const known = last && ms - heard < STALE_MS;
        done = close();
        if (heard > -Infinity) for (let i = Math.min(rows, now - row - 1); i > 0; i--, done++) push(known ? FRAME : EMPTY, known ? last : null);
        row = now;
        open = bytes.slice();
      }
      last = bytes;
      heard = ms;
      return Math.min(done, rows);
    },
    end: () => void (last = null),
    begin: () => void (first = heard > -Infinity),
    ago: (i) => (i < rows && kinds[at(i)] !== EMPTY ? held.subarray(at(i) * bands, (at(i) + 1) * bands) : null),
    starts: (i) => kinds[at(i)] === FIRST,
  };
}

/** `{ el, draw(bytes | null), scale(top, bottom), begin(), ago(part) }` for the desk's `rta` from `about()`; `ago`: the frame at a part of its height, and how many seconds back. */
export function spectrogramCanvas(ctx, about) {
  const el = ctx.ui.h('canvas', { class: 'ws-history', 'aria-hidden': 'true', height: ROWS, width: 1 });
  const c = el.getContext('2d');
  const history = createHistory();
  let [top, bottom] = [0, -90];
  let colours = null; // a colour per byte
  let line = null; // a row of pixels

  /** From the ground through the accent to the text: one hue, lighter as it gets louder. The browser mixes it, once per range. */
  const mix = () => {
    const style = getComputedStyle(el);
    const ramp = new OffscreenCanvas(256, 1).getContext('2d');
    const gradient = ramp.createLinearGradient((-top / 127.5) * 256, 0, (-bottom / 127.5) * 256, 0);
    for (const [part, colour] of [[0, style.color], [0.45, style.outlineColor], [1, style.backgroundColor]]) gradient.addColorStop(part, colour);
    ramp.fillStyle = gradient;
    ramp.fillRect(0, 0, 256, 1);
    colours = new Uint32Array(ramp.getImageData(0, 0, 256, 1).data.buffer);
  };
  const paint = (i) => {
    const bytes = history.ago(i);
    if (!bytes) return c.clearRect(0, i, el.width, 1);
    const pixels = new Uint32Array(line.data.buffer);
    const starts = history.starts(i);
    for (let band = 0; band < pixels.length; band++) pixels[band] = colours[starts ? 0 : bytes[band]];
    c.putImageData(line, 0, i);
  };
  const all = () => {
    if (!line || !el.isConnected) return;
    mix();
    for (let i = 0; i < ROWS; i++) paint(i);
  };
  /** A pixel per band, laid so that each is under its bar in the spectrum. */
  const lay = (rta) => {
    el.width = rta.bands;
    line = c.createImageData(rta.bands, 1);
    const half = Math.log(rta.to / rta.from) / (rta.bands - 1) / 2;
    const place = (log) => (log - Math.log(EQ_MIN_HZ)) / Math.log(EQ_MAX_HZ / EQ_MIN_HZ);
    const [left, right] = [place(Math.log(bandHz(rta, 0)) - half), place(Math.log(bandHz(rta, rta.bands - 1)) + half)];
    el.style.left = `${left * 100}%`;
    el.style.width = `${(right - left) * 100}%`;
    mix();
  };
  return {
    el,
    /** A frame, now; null when they end. */
    draw(bytes) {
      const rta = about();
      if (!bytes || bytes.length !== rta?.bands) return history.end();
      if (el.width !== rta.bands || !line) lay(rta);
      const done = history.add(bytes, performance.now());
      if (!done) return;
      if (done < ROWS) {
        c.globalCompositeOperation = 'copy';
        c.drawImage(el, 0, done);
        c.globalCompositeOperation = 'source-over';
      }
      for (let i = 0; i < done; i++) paint(i);
    },
    scale(nextTop, nextBottom) {
      [top, bottom] = [nextTop, nextBottom];
      all();
    },
    begin: () => history.begin(),
    ago(part) {
      const i = Math.min(ROWS - 1, Math.max(0, Math.floor(part * ROWS)));
      return { bytes: history.ago(i), seconds: (i * ROW_MS) / 1000 };
    },
  };
}
