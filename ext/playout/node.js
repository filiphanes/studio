/**
 * The gst node playout drives (docs/MESH.md "Several instances"). Each engine instance has a node name and its keys
 * are `gst/<node>/…` on the wire. Playout's own code names them node-relative (`gst/producer/<id>`, `gst/status`,
 * `gst/@webrtc/offer`) and they are mapped here, at its edge, so derive, transport and WHEP never see the node.
 *
 * The node is the `node` field of the `config/playout` document, `main` unless set. The backend reads it when it
 * starts; the panels follow it.
 */

export const DEFAULT_NODE = 'main';
export const CONFIG_KEY = 'config/playout';

/** The node a `config/playout` value names: one key chunk, not a verbatim (`@`) or wildcard one. */
export function nodeOf(config) {
  const name = config?.node;
  return typeof name === 'string' && /^[^/*$?#@\s][^/*$?#\s]*$/.test(name) ? name : DEFAULT_NODE;
}

/** `gst/<rest>` as it is on the wire: `gst/<node>/<rest>`. Any other key is unchanged. */
export const wireKey = (node, key) => (typeof key === 'string' && key.startsWith('gst/') ? `gst/${node}/${key.slice(4)}` : key);

/** A wire key as playout names it: `gst/<node>/<rest>` → `gst/<rest>`. */
export const localKey = (node, key) => (typeof key === 'string' && key.startsWith(`gst/${node}/`) ? `gst/${key.slice(node.length + 5)}` : key);

/** A KV client (`get`, `put`, `set`, `delete`, `keys`, `watch`) that speaks node-relative gst keys. */
export function nodeKv(kv, node) {
  const wire = (key) => wireKey(node, key);
  const local = (key) => localKey(node, key);
  return {
    ...kv,
    get: (key, ...rest) => kv.get(wire(key), ...rest),
    put: (key, ...rest) => kv.put(wire(key), ...rest),
    set: (key, ...rest) => kv.set(wire(key), ...rest),
    delete: (key, ...rest) => kv.delete(wire(key), ...rest),
    keys: async (pattern) => (await kv.keys(wire(pattern))).map(local),
    watch: (pattern, fn, ...rest) => kv.watch(wire(pattern), (key, ...args) => fn(local(key), ...args), ...rest),
  };
}

/**
 * Follows the node in `config/playout` and watches `gst/<node>/<suffix>` on a panel's `ctx.kv`, again when the node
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
