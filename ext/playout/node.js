/**
 * The gst node playout drives (docs/MESH.md "Several instances"). Each engine instance has a node name and its keys
 * are `gst/<node>/…` on the wire. Playout's own code names them node-relative (`gst/producer/<id>`, `gst/status`,
 * `gst/@webrtc/offer`) and they are mapped here, at its edge, so derive, transport and WHEP never see the node.
 *
 * The node is the document `config/playout/node` (a string), `main` unless set. The backend reads it when it
 * starts; the panels follow it.
 */

export const DEFAULT_NODE = 'main';
export const CONFIG_KEY = 'config/playout/node';

/** The node a `config/playout/node` value names: one key chunk, not a verbatim (`@`) or wildcard one. */
export function nodeOf(name) {
  return typeof name === 'string' && /^[^/*$?#@\s][^/*$?#\s]*$/.test(name) ? name : DEFAULT_NODE;
}

/** `gst/<rest>` as it is on the wire: `gst/<node>/<rest>`. Any other key is unchanged. */
export const wireKey = (node, key) => (typeof key === 'string' && key.startsWith('gst/') ? `gst/${node}/${key.slice(4)}` : key);

/** A wire key as playout names it: `gst/<node>/<rest>` → `gst/<rest>`. */
export const localKey = (node, key) => (typeof key === 'string' && key.startsWith(`gst/${node}/`) ? `gst/${key.slice(node.length + 5)}` : key);

/** A backend's KV client that speaks node-relative gst keys. */
export function nodeKv(kv, node) {
  const wire = (key) => wireKey(node, key);
  const local = (key) => localKey(node, key);
  const localMap = (found) => new Map([...found].map(([key, value]) => [local(key), value]));
  return {
    ...kv,
    fetch: (key) => kv.fetch(wire(key)),
    fetchEntry: (key) => kv.fetchEntry(wire(key)),
    fetchAll: async (pattern) => localMap(await kv.fetchAll(wire(pattern))),
    fetchEntries: async (pattern) => localMap(await kv.fetchEntries(wire(pattern))),
    put: (key, ...rest) => kv.put(wire(key), ...rest),
    delete: (key, ...rest) => kv.delete(wire(key), ...rest),
    keys: async (pattern) => (await kv.keys(wire(pattern))).map(local),
    watch: (pattern, fn, ...rest) => kv.watch(wire(pattern), (key, ...args) => fn(local(key), ...args), ...rest),
    map: (pattern, fn) => kv.map(wire(pattern), fn),
  };
}

/**
 * Follows the node in `config/playout/node` and watches `gst/<node>/<suffix>` on a panel's `ctx.kv`, again when the node
 * changes. `fn(value)` gets the current value (undefined while there is none). Returns the unwatch function.
 */
export function watchNode(kv, suffix, fn) {
  let node = null;
  let off = null;
  const follow = (config) => {
    const next = nodeOf(config);
    if (next === node) return;
    node = next;
    off?.();
    fn(kv.get(`gst/${node}/${suffix}`));
    off = kv.watch(`gst/${node}/${suffix}`, (_key, value) => fn(value));
  };
  const offConfig = kv.watch(CONFIG_KEY, (_key, value) => follow(value));
  follow(kv.get(CONFIG_KEY));
  return () => {
    offConfig?.();
    off?.();
  };
}
