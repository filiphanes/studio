/**
 * The native session's local subscribers and queryables: entries ({ key, … }) by id, and the entries whose key
 * intersects a given key (public/keyexpr.js) cached per key, since a session sees the same keys over and over. The
 * cache is dropped whenever an entry comes or goes.
 */
import { intersects } from '../../../public/keyexpr.js';

export class KeyMatcher {
  constructor(cacheMax = 4096) {
    this._items = new Map();
    this._cache = new Map();
    this._cacheMax = cacheMax;
  }

  get size() {
    return this._items.size;
  }

  set(id, entry) {
    this._items.set(id, entry);
    this._cache.clear();
  }

  delete(id) {
    const had = this._items.delete(id);
    if (had) this._cache.clear();
    return had;
  }

  /** The entries whose key intersects `key` (a shared array: do not modify). */
  matching(key) {
    let m = this._cache.get(key);
    if (m) return m;
    m = [];
    for (const e of this._items.values()) if (intersects(e.key, key)) m.push(e);
    if (this._cache.size >= this._cacheMax) this._cache.clear();
    this._cache.set(key, m);
    return m;
  }

  anyMatching(key) {
    return this.matching(key).length > 0;
  }
}
