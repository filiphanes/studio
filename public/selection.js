/**
 * The selection of one layout (@studio/selection): what the operator picked last, so any panel can follow it —
 * the Inspector first of all. Panels reach it as `ctx.selection`, bound to the layout they are mounted in, so
 * two layouts (or a kiosk panel page) never share a pick, and returning to a layout finds its selection again.
 *
 * An item is a plain object `{ kind, channel?, id?, ids?, … }`. `kind` is namespaced by the owning extension
 * (`ograf.source`, `playout.layer`, `rundown.cue`, `media.channel`); `channel` and `id` name the thing within it;
 * `ids` carries a multi-selection; any other field is the owner's own (a layer's `focus`). An item that names one
 * KV record may also carry `address` (the key) and `path` (the names down to a field inside the value), which lets generic
 * tools edit it from its declared schema.
 *
 * The store keeps the current item, the last one of every extension and the last one of every kind: picking a graphic
 * source makes it current without dropping the rundown's cue (`get('rundown')` still has it), and a lighting cue leaves
 * the fixtures picked (`get('dmx.fixture')`).
 *
 * View state only: never in KV, never shared between stations. It is kept in the browser tab (sessionStorage), so a reload
 * of the page finds it again. Panels start with it before the show has arrived: an item that is not there yet is no reason
 * to clear it.
 */

const STORAGE = 'studio.selection.';
const storage = () => {
  try {
    return globalThis.sessionStorage ?? null;
  } catch {
    return null; // blocked by the browser: kept while the page is open
  }
};

const EMPTY = Object.freeze({ kind: null, channel: null, id: null });

/** The extension a kind belongs to (`ograf.source` → `ograf`). */
export const extOfKind = (kind) => (typeof kind === 'string' && kind ? kind.split('.')[0] : null);

const freeze = (item) => {
  if (!item || typeof item !== 'object' || typeof item.kind !== 'string' || !item.kind.includes('.')) return EMPTY;
  return Object.freeze({ channel: null, id: null, ...item, ...(Array.isArray(item.ids) ? { ids: Object.freeze([...item.ids]) } : {}) });
};

/** Whether a remembered name (an extension or a kind) belongs to `target`, one of the two. */
const within = (name, target) => name === target || name.startsWith(`${target}.`);

function createSelection(scope) {
  let current = EMPTY;
  const last = new Map(); // an extension or a kind → its last item
  const subs = new Set();
  try {
    const kept = JSON.parse(storage()?.getItem(STORAGE + scope) ?? '{}');
    current = freeze(kept.current);
    for (const [name, item] of kept.last ?? []) if (freeze(item) !== EMPTY) last.set(name, freeze(item));
  } catch {
    /* unreadable: nothing is selected */
  }
  const emit = (ext) => {
    try {
      storage()?.setItem(STORAGE + scope, JSON.stringify({ current, last: [...last] }));
    } catch {
      /* storage full or blocked */
    }
    for (const fn of [...subs]) {
      try {
        fn(current, { ext });
      } catch (err) {
        console.error('[selection] listener threw', err);
      }
    }
  };
  const remember = (item) => {
    last.set(extOfKind(item.kind), item);
    last.set(item.kind, item);
  };
  return {
    /** The current item, or the last one of an extension (`dmx`) or of a kind (`dmx.fixture`); an empty item when none. */
    get(of) {
      return of == null ? current : (last.get(of) ?? EMPTY);
    },
    /**
     * Select one item: it becomes current and the last one of its extension and kind. `beside` is an item of another kind that
     * comes with it (the fixtures of a picked area): remembered, not current. A null/kind-less item clears.
     */
    set(item, beside = null) {
      const next = freeze(item);
      if (next === EMPTY) return this.clear();
      if (beside) remember(freeze(beside));
      remember(next);
      current = next;
      emit(extOfKind(next.kind));
    },
    /** Remember an item of its kind without selecting it: what a panel shows, for the panels beside it (the channel of a player). */
    note(item) {
      const next = freeze(item);
      if (next === EMPTY) return;
      last.set(next.kind, next);
      emit(extOfKind(next.kind));
    },
    /**
     * Clear. With an extension or a kind only what was selected of it goes (and the current item, if it is one of them);
     * without, the current item goes and its extension's memory with it.
     */
    clear(of) {
      const target = of ?? extOfKind(current.kind);
      if (!target) return;
      const ext = extOfKind(target);
      let had = false;
      for (const [name, item] of [...last]) if (within(name, target) || within(item.kind, target)) had = last.delete(name) || had;
      const wasCurrent = current !== EMPTY && within(current.kind, target);
      if (wasCurrent) current = EMPTY;
      if (had || wasCurrent) emit(ext);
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

/** The selection store of one scope, created on first use with what the tab kept of it. */
export function selectionFor(scope = 'page') {
  const id = String(scope || 'page');
  let store = scopes.get(id);
  if (!store) scopes.set(id, (store = createSelection(id)));
  return store;
}

/**
 * A panel's view of a scope's store: the same API, with every `on()` released when the panel unmounts
 * (`addDisposer`). Built by the panel ctx (public/panel-ctx.js); panels use `ctx.selection`.
 */
export function scopedSelection(store, addDisposer) {
  return {
    get: (of) => store.get(of),
    set: (item, beside) => store.set(item, beside),
    note: (item) => store.note(item),
    clear: (of) => store.clear(of),
    is: (item, kind, channel, id) => store.is(item, kind, channel, id),
    on(fn) {
      const off = store.on(fn);
      addDisposer?.(off);
      return off;
    },
  };
}
