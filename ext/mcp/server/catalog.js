/**
 * What `studio_catalog` reads: the show's extensions, from the catalog domain and the enable state.
 *
 * Nothing is registered and nothing is cached. `catalog/<id>` is the resolved manifest an agent wrote
 * (`core/src/catalog.rs`), so an extension added, removed or edited is in the next answer, and
 * `config/ext/<id>.enabled` (absent: the manifest's own default) says whether the show has it on.
 * The index costs two storage reads (`catalog/*`, `config/ext/*`) and one extension two gets, however
 * many extensions the show has.
 *
 * Two shapes, to keep an agent's context small:
 * - the index: one compact entry per extension (id, name, version, enabled, counts, panels and outputs);
 * - the detail, for one `ext`: every command with the request key that runs it, every property address
 *   with its schema, events, outputs, panels and contributions.
 *
 * Pending nodes are not listed: nothing of a pending node reaches a station (docs/extensions.md).
 */

import { isValidKey } from '../../../public/keyexpr.js';

const isObj = (v) => v !== null && typeof v === 'object' && !Array.isArray(v);

/** The text `q` searches in an index entry: its words, not its JSON (field names and booleans match nothing). */
const haystack = (e) => [e.id, e.name, e.description, ...e.commands, ...e.keys, ...e.panels, ...e.outputs].filter((t) => typeof t === 'string').join('\n').toLowerCase();

/** A one-of-our-codes failure: the MCP layer reports its message and code to the agent. */
export const failure = (code, message) => Object.assign(new Error(message), { code });

/** Whether a catalog record is one a station may see: admitted, with a resolved manifest. */
const usable = (record) => record?.admitted === true && isObj(record.manifest);

export function createCatalog(ctx) {
  /** Every admitted extension's catalog record, by id: one storage read for all of them. */
  async function records() {
    const found = await ctx.kv.getAll('catalog/*');
    return [...found.values()].filter(usable).sort((a, b) => String(a.id).localeCompare(String(b.id)));
  }

  /** Every stored enable state, by id (config/ext/<id>): one read; a failed one leaves the manifests' defaults. */
  async function states() {
    const found = await ctx.kv.getAll('config/ext/*').catch(() => new Map());
    const out = new Map();
    for (const [key, value] of found) out.set(key.slice('config/ext/'.length), value);
    return out;
  }

  /** The effective enable state: config/ext/<id>.enabled, else the manifest's default (absent = on). */
  function enabled(record, stored) {
    if (typeof stored?.enabled === 'boolean') return stored.enabled;
    return record.manifest.enabled !== false;
  }

  /** One extension's record and stored state, read directly: two reads, whatever the size of the show. */
  async function one(ext) {
    if (ext.includes('/') || !isValidKey(`catalog/${ext}`)) return null;
    const [record, stored] = await Promise.all([
      ctx.kv.get(`catalog/${ext}`).catch(() => undefined),
      ctx.kv.get(`config/ext/${ext}`).catch(() => undefined),
    ]);
    return usable(record) ? { record, stored } : null;
  }

  /** The compact entry: what an agent needs to decide which extension to open. */
  function summary(record, on) {
    const m = record.manifest;
    return {
      id: record.id,
      name: m.name ?? record.id,
      version: record.version ?? m.version,
      description: m.description,
      enabled: on,
      backend: m.backend !== undefined,
      commands: Object.keys(m.commands ?? {}),
      keys: Object.keys(m.properties ?? {}),
      panels: (m.panels ?? []).map((p) => p.id),
      outputs: (m.outputs ?? []).map((o) => o.id),
    };
  }

  /** The full declaration: the summary plus every command, key, event and contribution. */
  function detail(record, on) {
    const m = record.manifest;
    const ext = record.id;
    return {
      ...summary(record, on),
      commands: Object.entries(m.commands ?? {}).map(([id, c]) => ({
        id,
        // The bus address a command answers on: what `studio_call` and `studio_request` use.
        key: `${ext}/@command/${id}`,
        titleKey: c.titleKey,
        descriptionKey: c.descriptionKey,
        input: c.input,
        output: c.output,
        keys: c.keys,
        scope: c.scope,
        safe: c.safe,
        idempotent: c.idempotent,
      })),
      keys: Object.entries(m.properties ?? {}).map(([address, s]) => ({
        address,
        type: s.type,
        readOnly: s.readOnly === true,
        titleKey: s.titleKey,
        descriptionKey: s.descriptionKey,
        persist: s.persist !== false,
      })),
      events: Object.entries(m.events ?? {}).map(([name, e]) => ({ name, key: e.key, data: e.data })),
      outputs: m.outputs ?? [],
      panels: m.panels ?? [],
      contributes: m.contributes ?? {},
    };
  }

  return {
    /**
     * `{ ext?, q?, limit? }` → the index, or one extension in full.
     * `q` filters the index by a case-insensitive substring of the entry's id, name, description,
     * commands, keys, panels or outputs;
     * `limit` caps the index entries and says when it did.
     */
    async read({ ext, q, limit } = {}, max = 100) {
      if (typeof ext === 'string' && ext) {
        const found = await one(ext);
        if (!found) throw failure('not-found', `no admitted extension "${ext}"`);
        return detail(found.record, enabled(found.record, found.stored));
      }
      const [all, stored] = await Promise.all([records(), states()]);
      const text = typeof q === 'string' && q ? q.toLowerCase() : null;
      const cap = Math.min(Math.max(Number.isInteger(limit) ? limit : max, 1), 200);
      const entries = [];
      for (const record of all) {
        const entry = summary(record, enabled(record, stored.get(record.id)));
        if (text && !haystack(entry).includes(text)) continue;
        entries.push(entry);
      }
      return { count: entries.length, truncated: entries.length > cap, extensions: entries.slice(0, cap) };
    },
  };
}
