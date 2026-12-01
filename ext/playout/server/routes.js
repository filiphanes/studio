/**
 * Route producers (GSTREAMER.md §2.5, T32): the source a `route` reads and the cycle check over every configured
 * route. Pure: no I/O and no clock. `derive.js` uses `routeSourceName` to point an intersrc at the right
 * producer; `derive.js` and the backend's write check use `routeCycleProblem`.
 *
 * A route is a producer on a layer side that reads another part of playout instead of opening a source of its
 * own. Its source is:
 *
 * - `layer`: the routed layer's picture, `prod=ly=<c2>=<n>=<a|b>=v`. Playout knows which graph side carries a
 *   layer's picture (the layer machine's `front`, T24); when the caller does not know it, `a` is assumed.
 * - otherwise (`background: true`, or no layer): the whole routed channel, `ch=<c2>=v`, background included.
 *   A channel's background cannot be read on its own (one intersrc names one producer).
 *
 * A layer route reads a layer producer graph, not the routed channel's mixer output, so a route between layers of
 * the same channel is safe when it does not close a loop. A whole-channel route reads `ch=<c2>`, which depends on
 * every layer of that channel: routing a channel into itself is a direct cycle.
 *
 * The cycle graph has two kinds of node: `ly:<c>:<n>` (a layer's producer side) and `ch:<c>` (a channel's mixer).
 * Edges point from a consumer to what it depends on: a channel depends on its layers, and a layer route on the
 * layer or channel it names. A directed cycle is a graph the engine could never start, so it is refused at the
 * write and cut by derive.js if it reaches the store another way.
 */

import { layerProducerId } from './names.js';

const isObj = (v) => v != null && typeof v === 'object' && !Array.isArray(v);
const isChannel = (v) => typeof v === 'string' && v !== '';

/** Whether the route reads the whole routed channel (`ch=`), background included. */
export function routeWholeChannel(producer) {
  return isObj(producer) && producer.type === 'route' && (producer.background === true || !Number.isInteger(producer.layer));
}

/**
 * The intersrc producer name of a route's video, or null when the record is not a route to a named channel.
 * `routeSide(channel, layer)` names the routed layer's front graph side; it defaults to `a`.
 */
export function routeSourceName(producer, { routeSide = null } = {}) {
  if (!isObj(producer) || producer.type !== 'route' || !isChannel(producer.channel)) return null;
  const c2 = producer.channel;
  if (routeWholeChannel(producer)) return `ch=${c2}`;
  const side = typeof routeSide === 'function' ? routeSide(c2, producer.layer) : 'a';
  return `prod=${layerProducerId(c2, producer.layer, side === 'b' ? 'b' : 'a')}`;
}

/**
 * The first directed cycle among the configured routes, or null: `{ path, nodes, message }`. `path` lists the
 * nodes from the repeated one back to itself (`main/10` for a layer, `aux` for a channel); `nodes` is the path
 * without the closing repeat. `routes` is `[{ channel, layer, producer }]`; `opts.channels` lists the channel ids
 * and `opts.layers` maps a channel to its layer numbers (`Set` or array). A route to a channel that does not exist
 * has no graph to read, so it adds no edge (it is not a cycle, just black until the channel appears).
 */
export function routeCycleProblem(routes, { channels = [], layers = new Map() } = {}) {
  const ids = new Set((Array.isArray(channels) ? channels : [...channels]).filter(isChannel));
  const layerSet = (c) => {
    const v = layers instanceof Map ? layers.get(c) : layers?.[c];
    return new Set((v ? [...v] : []).filter((n) => Number.isInteger(n) && n >= 1));
  };
  const layerNodes = new Map([...ids].map((c) => [c, layerSet(c)]));
  const adj = new Map();
  const add = (from, to) => {
    if (!adj.has(from)) adj.set(from, new Set());
    adj.get(from).add(to);
  };
  for (const c of ids) {
    const from = `ch:${c}`;
    if (!adj.has(from)) adj.set(from, new Set());
    for (const n of layerNodes.get(c)) add(from, `ly:${c}:${n}`);
  }
  for (const r of Array.isArray(routes) ? routes : []) {
    if (!isObj(r) || !isChannel(r.channel) || !Number.isInteger(r.layer) || r.layer < 1) continue;
    if (!isObj(r.producer) || r.producer.type !== 'route') continue;
    const from = `ly:${r.channel}:${r.layer}`;
    if (!adj.has(from)) adj.set(from, new Set());
    const c2 = r.producer.channel;
    if (!isChannel(c2) || !ids.has(c2)) continue;
    if (routeWholeChannel(r.producer)) add(from, `ch:${c2}`);
    else if (Number.isInteger(r.producer.layer)) add(from, `ly:${c2}:${r.producer.layer}`);
  }

  const color = new Map(); // node → 1 (on the stack) | 2 (done)
  const stack = [];
  const visit = (v) => {
    color.set(v, 1);
    stack.push(v);
    for (const w of [...(adj.get(v) ?? [])].sort()) {
      const state = color.get(w);
      if (state === 1) return [...stack.slice(stack.indexOf(w)), w];
      if (state !== 2) {
        const found = visit(w);
        if (found) return found;
      }
    }
    stack.pop();
    color.set(v, 2);
    return null;
  };
  for (const v of [...adj.keys()].sort()) {
    if (color.has(v)) continue;
    const path = visit(v);
    if (!path) continue;
    const nodes = path.slice(0, -1);
    return { path, nodes, message: `a route closes a cycle (${path.map(labelOf).join(' → ')})` };
  }
  return null;
}

/** `ly:main:10` → `main/10`; `ch:aux` → `aux`. */
const labelOf = (node) => (node.startsWith('ly:') ? node.slice(3).replace(':', '/') : node.startsWith('ch:') ? node.slice(3) : node);

/** Tarjan's strongly connected components over `ids`: a Map of id → its component's root id. */
export function stronglyConnected(ids, edgesOf) {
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
