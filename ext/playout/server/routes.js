/**
 * Route producers (GSTREAMER.md §2.5, T32): the source a `route` reads and the cycle check over every configured
 * route. Pure: no I/O and no clock. `derive.js` uses `routeSourceName`/`directRouteCycle` to point an intersrc at
 * the right producer; `derive.js` and the backend's write check use `routeRange` and `routeCycleProblem`.
 *
 * A route is a producer on a layer side that reads another part of playout instead of opening a source of its
 * own. Its source, in this order:
 *
 * - `background: true` (or neither `layer` nor `layers`): the whole routed channel, `ch=<c2>=v`. A channel's
 *   background cannot be read on its own (one intersrc names one producer), so `background` means the composed
 *   channel, background included; a `layer` or `layers` beside it is ignored.
 * - `layers: [min, max]`: a sub-mix graph, `sub=<c2>=<min>=<max>=v`. When `layer` is set too, the two intersect
 *   (`[max(min, layer), min(max, layer)]`), the same rule the tally applies; an empty intersection shows nothing.
 * - `layer`: the routed layer's picture, `ly=<c2>=<n>=<a|b>=v`. Playout knows which graph side carries a layer's
 *   picture (the layer machine's `front`, T24); when the caller does not know it, `a` is assumed.
 *
 * A layer route reads a layer producer graph, not the routed channel's mixer output, so a route between layers of
 * the same channel is safe when it does not close a loop. A whole-channel route reads `ch=<c2>`, which depends on
 * every layer of that channel: routing a channel into itself is a direct cycle.
 *
 * The cycle graph has two kinds of node: `ly:<c>:<n>` (a layer's producer side) and `ch:<c>` (a channel's mixer).
 * Edges point from a consumer to what it depends on: a channel depends on its layers, a layer route on the layer or
 * channel it names, and a range on each layer in its range. A directed cycle is a graph the engine could never
 * start, so it is refused at the write and cut by derive.js if it reaches the store another way.
 */

import { layerProducerId, subChannelId } from './names.js';

const isObj = (v) => v != null && typeof v === 'object' && !Array.isArray(v);
const isChannel = (v) => typeof v === 'string' && v !== '';

/**
 * The effective range of a route's `layers`, intersected with its `layer` when both are set: `[min, max]`,
 * `[]` for an empty intersection, or null when the producer names no well-formed range. A range of one layer is
 * still a range (the caller may use the sub-mix); the graph builder decides that.
 */
export function routeRange(producer) {
  if (!isObj(producer) || producer.type !== 'route') return null;
  const r = producer.layers;
  if (!Array.isArray(r) || r.length !== 2 || !r.every((v) => Number.isInteger(v))) return null;
  let [min, max] = r;
  if (Number.isInteger(producer.layer)) {
    min = Math.max(min, producer.layer);
    max = Math.min(max, producer.layer);
  }
  return min <= max ? [min, max] : [];
}

/** Whether the route reads the whole routed channel (`ch=`), background included. */
export function routeWholeChannel(producer) {
  if (!isObj(producer) || producer.type !== 'route') return false;
  return producer.background === true || (!Number.isInteger(producer.layer) && routeRange(producer) === null);
}

/**
 * Why a route on layer `n` of channel `c` closes a cycle with its own channel's output or its own layer, or null.
 * The full check (`routeCycleProblem`) covers cycles through other channels; this one is what a graph builder can
 * decide alone (a channel graph must never read its own `ch=` output).
 */
export function directRouteCycle(c, n, producer) {
  if (!isObj(producer) || producer.type !== 'route' || producer.channel !== c) return null;
  if (routeWholeChannel(producer)) {
    return `route on layer ${c}/${n} reads its own channel "${c}" (the whole channel includes that layer)`;
  }
  const range = routeRange(producer);
  if (range) {
    return range.length === 2 && n >= range[0] && n <= range[1] ? `route on layer ${c}/${n} reads its own layer (range ${range[0]}–${range[1]} of channel "${c}")` : null;
  }
  return Number.isInteger(producer.layer) && Number(n) === producer.layer ? `route on layer ${c}/${n} reads its own layer` : null;
}

/**
 * The intersrc producer name of a route's video, and the graph the route needs beside its channel graph:
 * `{ name, sub }`, where `sub` is `{ channel, min, max }` when the source is a sub-mix, else null; `name` is null
 * when the route shows nothing (an empty range intersection). `routeSide(channel, layer)` names the routed layer's
 * front graph side; it defaults to `a`.
 *
 * Throws nothing: a graph builder wraps the malformed cases it can name, and `name` being null means "no picture".
 */
export function routeSourceName(producer, { routeSide = null } = {}) {
  if (!isObj(producer) || producer.type !== 'route' || !isChannel(producer.channel)) return { name: null, sub: null };
  const c2 = producer.channel;
  if (routeWholeChannel(producer)) return { name: `ch=${c2}`, sub: null };
  const range = routeRange(producer);
  if (range) {
    if (range.length !== 2) return { name: null, sub: null };
    return { name: `ch=${subChannelId(c2, range[0], range[1])}`, sub: { channel: c2, min: range[0], max: range[1] } };
  }
  if (Number.isInteger(producer.layer)) {
    const side = typeof routeSide === 'function' ? routeSide(c2, producer.layer) : 'a';
    return { name: `prod=${layerProducerId(c2, producer.layer, side === 'b' ? 'b' : 'a')}`, sub: null };
  }
  return { name: `ch=${c2}`, sub: null };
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
    if (routeWholeChannel(r.producer)) {
      add(from, `ch:${c2}`);
      continue;
    }
    const range = routeRange(r.producer);
    if (range) {
      if (range.length !== 2) continue;
      for (const n of layerNodes.get(c2)) if (n >= range[0] && n <= range[1]) add(from, `ly:${c2}:${n}`);
      continue;
    }
    if (Number.isInteger(r.producer.layer)) add(from, `ly:${c2}:${r.producer.layer}`);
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
