/**
 * Samplers: the colors of parts of a channel's or an input's picture, for another extension (the lights of ext/dmx). The
 * gst engine reads them (ext/gst/engine/src/sampler.rs) and sends them straight to the extension, a few bytes a cell; this
 * module says which ones run.
 *
 * An extension asks for them with the contribution point `playout.sampler`:
 *
 *   "<entry>": { "address": "dmx/effect/{id}", "field": "colors", "on": "dmx/effect/{id}/live", "frames": "dmx/effect/{id}/@rgb" }
 *
 *   address  the records that hold what to read; `{id}` stands for one key chunk
 *   field    the field of the record with it (without one, the record itself):
 *            { source, frameRate?, fade?, tones?, areas: [{ x, y, width, height, columns, rows }] }
 *            `source` is `<channel>` or `input/<input>`, as in a WHEP address (of any other it is not the playout's); areas
 *            are in fractions of the picture
 *            `tones` above 0 asks for so many of the most common color tones of each area instead of its cells; `fade` is
 *            how many seconds a color takes to become another one
 *            0 columns or rows leave the number of cells to the extension, which says it in the record `on`
 *   on       the key that says whether it is wanted now: true, a number above 0, or a record with `running: true` (and
 *            `cells`, how many each area has, where some leave it open). Without one, always
 *   frames   the key the colors go to: RGB bytes, a cell of every area after another, row by row; of a tone RGB and its share
 *
 * Nothing runs for a record that is not on. An input it reads runs meanwhile, also when no layer shows it.
 */
import { isObj, num } from '../../../public/util.js';
import { canon } from './canon.js';
import { inputProducerId, samplerId } from './names.js';
import { OWNER } from './templates.js';
import { parseTarget } from './whep.js';

export const POINT = 'playout.sampler';
const FRAME_RATE = 30;
/** The most tones of a palette (ext/gst/engine/src/sampler/palette.rs COLORS_MAX) and the longest fade. */
const TONES_MAX = 16;
const FADE_MAX = 60;

const patternOf = (address) => address.replaceAll('{id}', '*');
const keyOf = (address, id) => address.replaceAll('{id}', id);
/** The `{id}` of a key of `address`, or null. */
const idIn = (address, key) => {
  const at = address.split('/').indexOf('{id}');
  const id = at < 0 ? null : key.split('/')[at];
  return id && keyOf(address, id) === key ? id : null;
};
const isAddress = (v) => typeof v === 'string' && v.split('/').filter((chunk) => chunk === '{id}').length === 1;

/** The entries of a manifest that can be followed. */
export function entriesOf(extension, manifest) {
  const point = manifest?.contributes?.[POINT];
  if (!isObj(point)) return [];
  return Object.entries(point).flatMap(([entry, e]) => (isObj(e) && isAddress(e.address) && isAddress(e.frames) && (e.on === undefined || isAddress(e.on)) ? [{ extension, entry, address: e.address, field: e.field ?? null, on: e.on ?? null, frames: e.frames }] : []));
}

const isOn = (v) => v === true || v > 0 || v?.running === true;
const fraction = (v) => Math.min(1, Math.max(0, num(v, 0)));
const count = (v) => Math.max(0, Math.round(num(v, 1)));
/** The columns and rows of an area that has `cells` where it leaves them open. */
function cutOf(area, cells) {
  const [columns, rows] = [count(area?.columns), count(area?.rows)];
  if (columns && rows) return { columns, rows };
  const n = Math.max(1, Math.round(count(cells) / (columns || rows || 1)));
  return columns ? { columns, rows: n } : { columns: n, rows: rows || 1 };
}

/** What a record asks for as `{ id, target, spec }`, or null. Every area is kept: its reader counts the cells too. */
export function samplerOf({ extension, entry, frames }, id, wants, cells = []) {
  const target = parseTarget(wants?.source);
  if ((target?.kind !== 'channel' && target?.kind !== 'input') || !Array.isArray(wants.areas) || !wants.areas.length) return null;
  const name = samplerId(extension, entry, id);
  const tones = Math.min(TONES_MAX, count(wants.tones ?? 0));
  const fade = Math.min(FADE_MAX, Math.max(0, num(wants.fade, 0)));
  return {
    id: name,
    target,
    spec: {
      id: name,
      owner: OWNER,
      source: target.kind === 'input' ? `prod=${inputProducerId(target.input)}` : `ch=${target.channel}`,
      frames: keyOf(frames, id),
      rate: Math.min(60, Math.max(1, num(wants.frameRate, FRAME_RATE))),
      ...(fade ? { fade } : {}),
      areas: wants.areas.map((a, i) => ({ x: fraction(a?.x), y: fraction(a?.y), width: fraction(a?.width), height: fraction(a?.height), ...(tones ? { colors: tones } : cutOf(a, cells[i])) })),
    },
  };
}

/**
 * Follows the entries of the admitted extensions and their records. `running()` are the samplers wanted now, `inputs()` the
 * inputs they read; `onChange()` is called when `running()` has changed.
 */
export function createSamplers({ kv, onChange }) {
  const followed = new Map(); // extension → { text, entries, offs, values: Map(key → value) }
  let list = [];
  let text = '[]';

  function refresh() {
    const next = [];
    for (const { entries, values } of followed.values()) {
      for (const e of entries) {
        for (const [key, record] of values) {
          const id = idIn(e.address, key);
          if (!id || !isObj(record)) continue;
          const on = e.on ? values.get(keyOf(e.on, id)) : true;
          const made = isOn(on) ? samplerOf(e, id, e.field ? record[e.field] : record, Array.isArray(on.cells) ? on.cells : []) : null;
          if (made) next.push(made);
        }
      }
    }
    const now = canon(next);
    if (now === text) return;
    list = next;
    text = now;
    onChange();
  }

  function drop(extension) {
    for (const off of followed.get(extension)?.offs ?? []) off();
    followed.delete(extension);
  }

  /** The entries of an extension as its catalog record has them now; its records are watched while there are any. */
  function follow(extension, record) {
    const entries = record?.admitted === true ? entriesOf(extension, record.manifest) : [];
    const now = canon(entries);
    if (now === (followed.get(extension)?.text ?? '[]')) return Promise.resolve();
    drop(extension);
    const values = new Map();
    const patterns = new Set(entries.flatMap((e) => [e.address, e.on].filter(Boolean).map(patternOf)));
    const offs = [...patterns].map((pattern) =>
      kv.watch(pattern, (key, value) => {
        if (value === undefined) values.delete(key);
        else values.set(key, value);
        refresh();
      }),
    );
    if (entries.length) followed.set(extension, { text: now, entries, offs, values });
    refresh();
    return Promise.all(offs.map((off) => off.ready));
  }

  return {
    running: () => list,
    inputs: () => list.flatMap(({ target }) => (target.kind === 'input' ? [target.input] : [])),
    /** Starts following; the result stops it (and has `ready`, like a watch). */
    watch() {
      const pending = [];
      const watched = kv.watch('catalog/*', (key, value) => pending.push(follow(key.slice('catalog/'.length), value)));
      const off = () => {
        watched();
        for (const extension of [...followed.keys()]) drop(extension);
      };
      off.ready = Promise.resolve(watched.ready).then(() => Promise.all(pending));
      return off;
    },
  };
}
