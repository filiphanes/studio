/**
 * The tally and the channel live (GSTREAMER.md §2.5 `playout.<c>.live` and `playout.input.<i>.tally`, T27). Pure: no
 * I/O and no clock. `tallyOutputs` turns the playout state, as plain JSON, into the KV values; `diffOutputs` compares
 * them with the values last written, so the backend writes and deletes only what changed.
 *
 *   node --test test/playout-tally.test.mjs
 *
 * The state is `{ channels, layers }`:
 * - `channels`: `{ <c>: <channel record> }` (`channel.playout.<c>`). Only `tally` (feeds the input tally when `=== true`)
 *   and `order` (the order of the channels in the output lists) are read.
 * - `layers`: `{ <c>: { <n>: { on, visibility, live } } }`. `live` is the layer's LayerLive (`…layer.<n>.live`); only its
 *   `producer`, `next` and `transition` are read. `on` is the `…layer.<n>.on` key (absent means on, as in layers.js).
 *   `visibility` is the layer's current visibility, 0..1 (absent: 1 when on, else 0). The backend computes it from `on`
 *   and `fade`, so this module never needs a clock.
 *
 * A layer is shown when `on` is not false and `visibility` > 0. A transition is running when `live.transition` is set
 * (automatic or manual): its foreground is still on program at a position < 1. On air, a layer gives the inputs of its
 * `producer` while it is shown or a transition runs, and, while a transition runs, the inputs of its `next` too (both
 * sides of a take are on program, so there is no preview then). Otherwise its `next` is the preview.
 *
 * A route (`{ type: 'route', channel, layer?, layers?, background? }`) shows the on-air inputs of the layers it names:
 * one layer, a `layers: [min, max]` range, both (the intersection), or every layer of the channel. `background` carries
 * no input. A route that closes a cycle is cut and reported in `errors`. The cut is static and per edge: every edge
 * between two layers of one strongly connected component of the route graph is cut, whatever the on-air state, so a
 * whole-channel route keeps the layers outside the loop and the resolution walks an acyclic graph and terminates. A
 * route through a channel with `tally: false` still counts for the tally channel that shows it: only the tally flag
 * decides which channels feed the input tally.
 */
import { canon } from './derive.js';
import { LAYER_RE } from './interface.js';

/** The KV keys this module writes. */
export const liveKey = (channel) => `playout.${channel}.live`;
export const tallyKey = (input) => `playout.input.${input}.tally`;

const isObj = (v) => v != null && typeof v === 'object' && !Array.isArray(v);
const num = (v, fallback) => (typeof v === 'number' && Number.isFinite(v) ? v : fallback);
const byText = (a, b) => (a < b ? -1 : a > b ? 1 : 0);
const EMPTY = new Set();

/**
 * The outputs of a state: `{ outputs, errors }`. `outputs` is a Map of KV key → value: `playout.<c>.live`
 * (`{ layers, onAir, next }`) for every channel, and `playout.input.<i>.tally` (`{ program, preview }`, the channels in
 * their order) for every input that is on program or preview on a tally channel. An input that is on neither has no
 * key. `errors` holds one `{ code: 'cycle', channel, layer, path, message }` per layer whose route is cut; `path` is the
 * cycle as `<channel>/<layer>` ids, from the layer back to itself.
 */
export function tallyOutputs(state) {
  const chans = isObj(state?.channels) ? state.channels : {};
  const layersOf = isObj(state?.layers) ? state.layers : {};
  const channels = Object.keys(chans)
    .filter((c) => isObj(chans[c]))
    .sort((a, b) => num(chans[a].order, 0) - num(chans[b].order, 0) || byText(a, b));

  // One node per layer record, id `<channel>/<layer>`; each channel's nodes stay in layer order.
  const nodes = new Map();
  const byChannel = new Map();
  for (const c of channels) {
    const recs = isObj(layersOf[c]) ? layersOf[c] : {};
    const ids = [];
    for (const n of Object.keys(recs).filter((k) => LAYER_RE.test(k))) {
      const rec = recs[n];
      if (!isObj(rec)) continue;
      const live = isObj(rec.live) ? rec.live : {};
      const on = rec.on !== false;
      const id = `${c}/${n}`;
      nodes.set(id, {
        id,
        channel: c,
        layer: Number(n),
        shown: on && num(rec.visibility, on ? 1 : 0) > 0,
        running: isObj(live.transition),
        producer: isObj(live.producer) ? live.producer : null,
        next: isObj(live.next) ? live.next : null,
      });
      ids.push(id);
    }
    byChannel.set(c, ids);
  }

  /** The layer nodes a producer routes to (the header's rules). Empty for anything that is not a route to a known channel. */
  const targetsOf = (producer) => {
    if (producer?.type !== 'route' || !byChannel.has(producer.channel)) return [];
    const single = Number.isInteger(producer.layer) ? producer.layer : null;
    const [min, max] = Array.isArray(producer.layers) && producer.layers.length === 2 ? producer.layers : [-Infinity, Infinity];
    return byChannel.get(producer.channel).filter((id) => {
      const { layer } = nodes.get(id);
      return (single === null || layer === single) && layer >= min && layer <= max;
    });
  };

  /** The layers a node routes to, through its producer or its next. The cycle cut is decided over these edges. */
  const edgesOf = (id) => {
    const { producer, next } = nodes.get(id);
    return [...new Set([...targetsOf(producer), ...targetsOf(next)])];
  };
  const comp = components([...nodes.keys()], edgesOf);
  const cut = (from, to) => comp.get(from) === comp.get(to);

  /** `[from, to, …, from]`: the cycle through the cut edge `from → to`, found by a breadth-first walk back to `from`. */
  const cycleOf = (from, to) => {
    const prev = new Map([[to, undefined]]);
    const queue = [to];
    for (let k = 0; k < queue.length && !prev.has(from); k += 1) {
      for (const y of edgesOf(queue[k])) {
        if (!prev.has(y) && cut(y, from)) {
          prev.set(y, queue[k]);
          queue.push(y);
        }
      }
    }
    const back = [];
    for (let x = from; x !== to && prev.has(x); x = prev.get(x)) back.push(x);
    return [from, to, ...back.reverse()];
  };

  const errors = [];
  for (const id of nodes.keys()) {
    const to = edgesOf(id).find((t) => cut(id, t));
    if (to === undefined) continue;
    const { channel, layer } = nodes.get(id);
    const path = cycleOf(id, to);
    errors.push({ code: 'cycle', channel, layer, path, message: `playout.${channel}.layer.${layer}: a route closes a cycle (${path.join(' → ')})` });
  }

  // Inputs on air: memoized per layer. Cut edges leave a DAG, so the recursion ends.
  const memo = new Map();
  const inputsOf = (id, producer) => {
    if (producer?.type === 'input') return typeof producer.input === 'string' && producer.input ? new Set([producer.input]) : EMPTY;
    const out = new Set();
    if (producer?.type === 'route') {
      for (const to of targetsOf(producer)) if (!cut(id, to)) for (const i of onAir(to)) out.add(i);
    }
    return out;
  };
  function onAir(id) {
    if (!memo.has(id)) {
      const n = nodes.get(id);
      const out = new Set();
      if (n.shown || n.running) for (const i of inputsOf(id, n.producer)) out.add(i);
      if (n.running) for (const i of inputsOf(id, n.next)) out.add(i);
      memo.set(id, out);
    }
    return memo.get(id);
  }
  const previewOf = (id) => {
    const n = nodes.get(id);
    return n.running ? EMPTY : inputsOf(id, n.next);
  };
  const listed = (n) => ((n.shown || n.running) && n.producer !== null) || (n.running && n.next !== null);

  const outputs = new Map();
  const tally = new Map(); // input → { program, preview }, over the tally channels in order
  const entryOf = (input) => {
    if (!tally.has(input)) tally.set(input, { program: [], preview: [] });
    return tally.get(input);
  };
  for (const c of channels) {
    const layers = [];
    const air = new Set();
    const next = new Set();
    for (const id of byChannel.get(c)) {
      if (listed(nodes.get(id))) layers.push(nodes.get(id).layer);
      for (const i of onAir(id)) air.add(i);
      for (const i of previewOf(id)) next.add(i);
    }
    const onAirIds = [...air].sort(byText);
    const nextIds = [...next].sort(byText);
    outputs.set(liveKey(c), { layers: layers.sort((a, b) => a - b), onAir: onAirIds, next: nextIds });
    if (chans[c].tally === true) {
      for (const i of onAirIds) entryOf(i).program.push(c);
      for (const i of nextIds) entryOf(i).preview.push(c);
    }
  }
  for (const i of [...tally.keys()].sort(byText)) outputs.set(tallyKey(i), tally.get(i));
  return { outputs, errors };
}

/**
 * What to write and delete to bring `previous` (a Map of key → value: what was last written) to `next` (the same
 * shape, from `tallyOutputs`). `writes` are the keys that are new or whose value differs; `deletes` are the keys that
 * are no longer produced. Values compare as canonical JSON, so the key order of a stored value does not matter.
 */
export function diffOutputs(previous, next) {
  const writes = [];
  for (const [key, value] of next) {
    if (!previous.has(key) || canon(previous.get(key)) !== canon(value)) writes.push({ key, value });
  }
  const deletes = [...previous.keys()].filter((key) => !next.has(key));
  return { writes, deletes };
}

/** Tarjan's strongly connected components over `ids` (edges from `edgesOf`): a Map id → the root id of its component. */
function components(ids, edgesOf) {
  const index = new Map();
  const low = new Map();
  const stack = [];
  const onStack = new Set();
  const comp = new Map();
  let counter = 0;
  const visit = (v) => {
    index.set(v, counter);
    low.set(v, counter);
    counter += 1;
    stack.push(v);
    onStack.add(v);
    for (const w of edgesOf(v)) {
      if (!index.has(w)) {
        visit(w);
        low.set(v, Math.min(low.get(v), low.get(w)));
      } else if (onStack.has(w)) {
        low.set(v, Math.min(low.get(v), index.get(w)));
      }
    }
    if (low.get(v) === index.get(v)) {
      let w;
      do {
        w = stack.pop();
        onStack.delete(w);
        comp.set(w, v);
      } while (w !== v);
    }
  };
  for (const v of ids) if (!index.has(v)) visit(v);
  return comp;
}
