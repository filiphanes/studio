/**
 * The model of the Tree panel, without a DOM: the state keys as a tree of their chunks, and the rows that show of it. A
 * record goes on below its key with its fields, so a row is a chunk of a key (`lyrics` / `song` / `12`) or a place inside a
 * value (`title`, `verses` / `0`). Rows are made only of what is unfolded.
 */
import { bytesLine } from './bytes.js';

const { compare } = new Intl.Collator('en', { numeric: true }); // keys are no language's words: Slovak sorts "ch" after "h"

const newNode = (key, name) => ({ key, name, held: false, children: new Map(), sorted: null });

/** The keys by chunk. A node is `held` when its key has a value; one that is not is only on the way to others. */
export class KeyTree {
  root = newNode('', '');

  #child(node, name) {
    let child = node.children.get(name);
    if (!child) {
      node.children.set(name, (child = newNode(node.key ? `${node.key}/${name}` : name, name)));
      node.sorted = null;
    }
    return child;
  }

  /** A domain is there before it has keys. */
  addDomain(name) {
    this.#child(this.root, name);
  }

  add(key) {
    key.split('/').reduce((node, name) => this.#child(node, name), this.root).held = true;
  }

  /** Takes a key away, and the chunks that led only to it; the domain stays. */
  remove(key) {
    const way = [this.root];
    for (const name of key.split('/')) {
      const next = way.at(-1).children.get(name);
      if (!next) return;
      way.push(next);
    }
    way.at(-1).held = false;
    for (let i = way.length - 1; i > 1 && !way[i].held && !way[i].children.size; i--) {
      way[i - 1].children.delete(way[i].name);
      way[i - 1].sorted = null;
    }
  }
}

const childrenOf = (node) => (node.sorted ??= [...node.children.values()].sort((a, b) => compare(a.name, b.name)));

/** What a row is known by: its key, and the path inside the value. */
export const rowId = (key, path = []) => (path.length ? `${key}#${JSON.stringify(path)}` : key);

/** The ids of the rows above one: what has to be unfolded to see it. */
export function idsAbove(key, path = []) {
  const chunks = key.split('/');
  const ids = chunks.slice(1).map((_, i) => chunks.slice(0, i + 1).join('/'));
  return [...ids, ...path.map((_, i) => rowId(key, path.slice(0, i)))];
}

const fieldsOf = (value) => (value === null || typeof value !== 'object' || value instanceof Uint8Array ? [] : Array.isArray(value) ? value.map((v, i) => [i, v]) : Object.entries(value));

/**
 * The rows to show, top down: `{ id, key, path, label, depth, pos, size, held, value, foldable, open }`.
 *   valueOf(key)    the value of a held key
 *   isOpen(id)      whether a row is unfolded
 *   isRead(domain)  whether the keys of a domain are known; until then it may have some
 *   filter          only the keys that contain this text, unfolded down to them; what is below a match folds as always
 */
export function treeRows(tree, { valueOf, isOpen, isRead = () => true, filter = '' }) {
  const rows = [];
  const q = filter.trim().toLowerCase();

  const addFields = (key, at, value, depth, after) => {
    const fields = fieldsOf(value);
    fields.forEach(([name, v], i) => {
      const path = [...at, name];
      const id = rowId(key, path);
      const foldable = fieldsOf(v).length > 0;
      const open = foldable && isOpen(id);
      rows.push({ id, key, path, label: String(name), depth, pos: i + 1, size: fields.length + after, held: true, value: v, foldable, open });
      if (open) addFields(key, path, v, depth + 1, 0);
    });
    return fields.length;
  };

  const shows = (node) => node.key.toLowerCase().includes(q) || childrenOf(node).some(shows);

  const addKeys = (nodes, depth, before, all) => {
    const list = all ? nodes : nodes.filter(shows);
    list.forEach((node, i) => {
      const match = all || node.key.toLowerCase().includes(q);
      const value = node.held ? valueOf(node.key) : undefined;
      const foldable = node.children.size > 0 || fieldsOf(value).length > 0 || (depth === 0 && !isRead(node.key));
      const open = foldable && (!match || isOpen(node.key));
      rows.push({ id: node.key, key: node.key, path: [], label: node.name, depth, pos: before + i + 1, size: before + list.length, held: node.held, value, foldable, open });
      if (!open) return;
      const fields = match ? addFields(node.key, [], value, depth + 1, node.children.size) : 0;
      addKeys(childrenOf(node), depth + 1, fields, match);
    });
  };

  addKeys(childrenOf(tree.root), 0, 0, !q);
  return rows;
}

/** A value in one line, cut at `max` characters, without writing out all of a large record. */
export function previewOf(value, max = 160) {
  if (value instanceof Uint8Array) return bytesLine(value, 24);
  let out = '';
  const put = (v) => {
    if (v === null || typeof v !== 'object') out += JSON.stringify(typeof v === 'string' ? v.slice(0, max) : v) ?? '';
    else {
      const list = Array.isArray(v);
      out += list ? '[' : '{';
      let first = true;
      for (const name in v) {
        if (out.length > max) return;
        if (!first) out += ', ';
        first = false;
        if (!list) out += `${name}: `;
        put(v[name]);
      }
      out += list ? ']' : '}';
    }
  };
  put(value);
  return out.length > max ? `${out.slice(0, max)}…` : out;
}
