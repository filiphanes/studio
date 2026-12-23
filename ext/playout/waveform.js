/**
 * The waveform of every track as the engine measures it (ext/gst/engine/src/capture.rs): the loudest of each tenth of a second, a byte
 * per channel. Here it is kept as bars, no more of them than the picture has pixels, whatever the time shown.
 *
 * A frame is `epoch`, `first` and `step` (u32), channels and bars (u16), little-endian, then a byte per channel for each bar: how
 * far below full scale in half dB, 0 at full scale, 255 for silence. `first` is the column the first bar begins with, `step` how many are in one.
 */
export const COLUMNS_PER_SECOND = 10;
/** The most bars of a picture, each a pixel across: the browser stretches it to its place. */
export const BARS = 600;
/** How many a picture of the last `span` columns has: a short time has no more than one per column. */
const barsOf = (span) => Math.min(BARS, span ?? BARS);
const SILENT = 255;
/** The lowest level drawn, −60 dB. */
const FLOOR = 120;

export function parseFrame(bytes) {
  if (!(bytes?.byteLength >= 16)) return null;
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const [channels, count] = [view.getUint16(12, true), view.getUint16(14, true)];
  if (!channels || bytes.byteLength !== 16 + channels * count) return null;
  return { epoch: view.getUint32(0, true), first: view.getUint32(4, true), step: view.getUint32(8, true), channels, count, data: bytes.subarray(16) };
}

/**
 * The bars of the last `span` columns, or with null of everything since a beginning: when those are full, every two become one.
 * `load(frame)` takes the engine's answer for what was before, `add(frame)` a new part of the stream: → what of the picture is
 * another now, `{ shift, from }` (moved by so many bars, new from that one on) or `{ all: true }`; null when it does not
 * follow on what is here, so the past has to be asked for again.
 */
export function createWave({ span = null, bars = barsOf(span) } = {}) {
  let epoch = null;
  let channels = 0;
  let step = 1;
  let first = 0; // the column bar 0 begins with
  let end = 0; // the column after the last one known
  let count = 0;
  let data = new Uint8Array();

  const halve = () => {
    const pairs = Math.ceil(count / 2);
    for (let bar = 0; bar < pairs; bar++)
      for (let c = 0; c < channels; c++) {
        const [a, b] = [data[2 * bar * channels + c], 2 * bar + 1 < count ? data[(2 * bar + 1) * channels + c] : SILENT];
        data[bar * channels + c] = Math.min(a, b);
      }
    count = pairs;
    step *= 2;
  };
  return {
    get epoch() { return epoch; },
    get channels() { return channels; },
    get count() { return count; },
    /** The most it holds: the picture's width. */
    get bars() { return bars; },
    /** The columns of a bar. */
    get step() { return step; },
    columnOf: (bar) => first + bar * step,
    at: (bar, channel) => data[bar * channels + channel],
    clear() {
      epoch = null;
      count = 0;
    },
    load(frame) {
      ({ epoch, channels, step, first } = frame);
      count = Math.min(bars, frame.count);
      if (data.length !== bars * channels) data = new Uint8Array(bars * channels);
      const skip = frame.count - count; // the oldest, if it has more than fit
      data.set(frame.data.subarray(skip * channels));
      first += skip * step;
      end = first + count * step; // the last bar may still be growing: what comes next says from where
      return { all: true };
    },
    add(frame) {
      if (frame.epoch !== epoch || frame.channels !== channels || frame.step !== 1 || frame.first > end) return null;
      let shift = 0;
      let from = count;
      let all = false;
      for (let i = 0; i < frame.count; i++) {
        let bar = Math.floor((frame.first + i - first) / step);
        if (bar < 0) continue;
        if (bar >= bars && span === null) {
          halve();
          all = true;
          bar = Math.floor((frame.first + i - first) / step);
        }
        while (bar >= count) {
          if (count === bars) {
            data.copyWithin(0, channels);
            first += step;
            bar--;
            from--;
          } else count++;
          shift++;
          data.fill(SILENT, (count - 1) * channels, count * channels);
        }
        from = Math.min(from, bar);
        const at = bar * channels;
        for (let c = 0; c < channels; c++) data[at + c] = Math.min(data[at + c], frame.data[i * channels + c]);
      }
      end = Math.max(end, frame.first + frame.count);
      return all ? { all } : { shift, from: Math.max(0, from) };
    },
  };
}

/** How the past is asked for (`ask(query)`), so that its bars are the same as `createWave`'s of that span. */
export const historyQuery = (span) => ({ bars: barsOf(span), ...(span && { span }) });

/**
 * One track's picture: a pixel per bar. The left channel goes up from the middle and the right one down; a single one goes both ways.
 * `draw(wave, channels, change, { sliding, height, colourOf })`: `height` in pixels, `colourOf(column, clipped)` → a CSS colour. Another
 * size takes effect with `{ all: true }`.
 */
export function createTrackPicture(canvas) {
  const c = canvas.getContext('2d');
  return {
    draw(wave, channels, change, { sliding, height, colourOf }) {
      const { bars } = wave;
      if (change.all && (canvas.width !== bars || canvas.height !== height)) {
        canvas.width = bars;
        canvas.height = height;
        canvas.style.imageRendering = bars < BARS ? 'pixelated' : ''; // few bars stay bars, however wide they get
      }
      const middle = canvas.height / 2;
      const tall = (byte) => (byte >= FLOOR ? 0 : ((FLOOR - byte) / FLOOR) * middle);
      const x0 = sliding ? bars - wave.count : 0; // the newest at the right, or the beginning at the left
      let from = 0;
      if (change.all) c.clearRect(0, 0, bars, canvas.height);
      else {
        ({ from } = change);
        if (sliding && change.shift) {
          c.globalCompositeOperation = 'copy';
          c.drawImage(canvas, -change.shift, 0);
          c.globalCompositeOperation = 'source-over';
        }
        c.clearRect(x0 + from, 0, bars - x0 - from, canvas.height);
      }
      const [left, right = left] = channels.map((n) => n - 1);
      let colour = '';
      for (let bar = from; bar < wave.count; bar++) {
        const [up, down] = [wave.at(bar, left), wave.at(bar, right)];
        const next = colourOf(wave.columnOf(bar), up === 0 || down === 0);
        if (next !== colour) c.fillStyle = colour = next;
        const top = tall(up);
        c.fillRect(x0 + bar, middle - top - 0.5, 1, top + tall(down) + 1); // silence is a line, nothing is nothing
      }
    },
  };
}
