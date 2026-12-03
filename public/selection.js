/**
 * The selection of one layout (@studio/selection): what the operator picked last, so any panel can follow it —
 * the Inspector first of all. Panels reach it as `ctx.selection`, bound to the layout they are mounted in, so
 * two layouts (or a kiosk panel page) never share a pick, and returning to a layout finds its selection again.
 *
 * An item is a plain object `{ kind, channel?, id?, ids?, … }`. `kind` is namespaced by the owning extension
 * (`ograf.source`, `playout.layer`, `rundown.cue`, `dmx.fixture`); `channel` and `id` name the thing within it;
 * `ids` carries a multi-selection; any other field is the owner's own (a layer's `focus`). An item that names one
 * KV record may also carry `address` (the key), which lets generic tools edit it from its declared schema.
 *
 * The store keeps the current item and, per extension, the last item it selected: picking a graphic source
 * makes it current without dropping the lighting programmer's fixtures (`get('dmx')` still has them).
 *
 * View state only: never in KV, never shared between stations.
 */

const EMPTY = Object.freeze({ kind: null, channel: null, id: null });

/** The extension a kind belongs to (`ograf.source` → `ograf`). */
export const extOfKind = (kind) => (typeof kind === 'string' && kind ? kind.split('.')[0] : null);

const freeze = (item) => {
  if (!item || typeof item !== 'object' || typeof item.kind !== 'string' || !item.kind.includes('.')) return EMPTY;
  return Object.freeze({ channel: null, id: null, ...item, ...(Array.isArray(item.ids) ? { ids: Object.freeze([...item.ids]) } : {}) });
};

function createSelection() {
  let current = EMPTY;
  const byExt = new Map(); // ext → its last item
  const subs = new Set();
  const emit = (ext) => {
    for (const fn of [...subs]) {
      try {
        fn(current, { ext });
      } catch (err) {
        console.error('[selection] listener threw', err);
      }
    }
  };
  return {
    /** The current item, or (with an extension id) that extension's last item; an empty item when none. */
    get(ext) {
      if (ext == null) return current;
      return byExt.get(ext) ?? EMPTY;
    },
    /** Select one item: it becomes current and its extension's last item. A null/kind-less item clears. */
    set(item) {
      const next = freeze(item);
      if (next === EMPTY) return this.clear();
      const ext = extOfKind(next.kind);
      current = next;
      byExt.set(ext, next);
      emit(ext);
    },
    /**
     * Clear. With an extension id only that extension's item goes (and the current one, if it is that
     * extension's); without, the current item goes and its extension's memory with it.
     */
    clear(ext) {
      const target = ext ?? extOfKind(current.kind);
      if (!target) return;
      const had = byExt.delete(target);
      const wasCurrent = extOfKind(current.kind) === target;
      if (wasCurrent) current = EMPTY;
      if (had || wasCurrent) emit(target);
    },
    /** Whether the item matches a kind and, when given, a channel and id. */
    is(item, kind, channel, id) {
      return !!item && item.kind === kind && (channel === undefined || item.channel === (channel ?? null)) && (id === undefined || item.id === (id ?? null));
    },
    /** fn(current, { ext }) after every change; returns the release. */
    on(fn) {
      subs.add(fn);
      return () => subs.delete(fn);
    },
  };
}

const scopes = new Map(); // scope id (a layout id, or a panel page's own) → store

/** The selection store of one scope, created on first use and kept for the page's lifetime. */
export function selectionFor(scope = 'page') {
  const id = String(scope || 'page');
  let store = scopes.get(id);
  if (!store) scopes.set(id, (store = createSelection()));
  return store;
}

/**
 * A panel's view of a scope's store: the same API, with every `on()` released when the panel unmounts
 * (`addDisposer`). Built by the panel ctx (public/panel-ctx.js); panels use `ctx.selection`.
 */
export function scopedSelection(store, addDisposer) {
  return {
    get: (ext) => store.get(ext),
    set: (item) => store.set(item),
    clear: (ext) => store.clear(ext),
    is: (item, kind, channel, id) => store.is(item, kind, channel, id),
    on(fn) {
      const off = store.on(fn);
      addDisposer?.(off);
      return off;
    },
  };
}
