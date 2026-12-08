/**
 * The native session's local subscribers, queryables, and liveliness subscribers: entries ({ key, … }) by id, split
 * into an O(1) verbatim-key table and a wildcard list, backed by a 2-generation cache so hot keys survive bursts of
 * dynamic keys without cliff-edge cache wipes.
 */
import { intersects } from '../../../public/keyexpr.js';

const EMPTY = Object.freeze([]);
const isWild = (k) => k.includes('*') || k.includes('$');

export class KeyMatcher {
  constructor(cacheMax = 4096) {
    this._items = new Map();
    this._exact = new Map(); // verbatim key → entry[]
    this._wild = []; // entries whose key contains wildcards
    this._seq = new WeakMap();
    this._n = 0;
    this._genMax = Math.max(16, cacheMax >>> 1);
    this._hot = new Map();
    this._cold = new Map();
  }

  get size() {
    return this._items.size;
  }

  get(id) {
    return this._items.get(id);
  }

  set(id, entry) {
    if (this._items.has(id)) this.delete(id);
    this._items.set(id, entry);
    this._seq.set(entry, ++this._n);
    if (isWild(entry.key)) {
      this._wild.push(entry);
    } else {
      const list = this._exact.get(entry.key);
      if (list) list.push(entry);
      else this._exact.set(entry.key, [entry]);
    }
    this._clearCache();
  }

  delete(id) {
    const entry = this._items.get(id);
    if (!entry) return false;
    this._items.delete(id);
    if (isWild(entry.key)) {
      const i = this._wild.indexOf(entry);
      if (i >= 0) this._wild.splice(i, 1);
    } else {
      const list = this._exact.get(entry.key);
      if (list) {
        if (list.length <= 1) this._exact.delete(entry.key);
        else {
          const i = list.indexOf(entry);
          if (i >= 0) list.splice(i, 1);
        }
      }
    }
    this._clearCache();
    return true;
  }

  _clearCache() {
    if (this._hot.size > 0) this._hot.clear();
    if (this._cold.size > 0) this._cold.clear();
  }

  /** The entries whose key intersects `key` (a shared array: do not modify). */
  matching(key) {
    if (this._items.size === 0) return EMPTY;
    const wildLookup = isWild(key);

    // Fast path: no wildcard registrations and lookup key is verbatim → direct O(1) hash lookup, no cache needed.
    if (!wildLookup && this._wild.length === 0) {
      return this._exact.get(key) ?? EMPTY;
    }

    let m = this._hot.get(key);
    if (m !== undefined) return m;
    m = this._cold.get(key);
    if (m !== undefined) {
      this._promote(key, m);
      return m;
    }

    if (wildLookup) {
      const res = [];
      for (const e of this._items.values()) if (intersects(e.key, key)) res.push(e);
      m = res.length > 0 ? res : EMPTY;
    } else {
      const exact = this._exact.get(key);
      let res = null;
      const wild = this._wild;
      for (let i = 0; i < wild.length; i++) {
        const e = wild[i];
        if (intersects(e.key, key)) {
          if (res === null) res = exact ? exact.slice() : [];
          res.push(e);
        }
      }
      if (res !== null) {
        if (exact && res.length > 1) res.sort((a, b) => this._seq.get(a) - this._seq.get(b));
        m = res;
      } else {
        m = exact ?? EMPTY;
      }
    }

    this._promote(key, m);
    return m;
  }

  _promote(key, m) {
    if (this._hot.size >= this._genMax) {
      this._cold = this._hot;
      this._hot = new Map();
    }
    this._hot.set(key, m);
  }

  anyMatching(key) {
    if (this._items.size === 0) return false;
    return this.matching(key).length > 0;
  }
}