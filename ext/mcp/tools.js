/**
 * The six MCP tools and their handlers.
 *
 * Each description is one sentence: what the tool does, nothing about what the show contains. The
 * discovery document is `studio_catalog`, which reads the manifests this hub already has. The other
 * five are the four primitives of the Studio contract (KV read, KV write, request, watch) plus a
 * convenience for commands, so an extension added to the show is usable the moment its manifest is in
 * the catalog.
 *
 *   studio_catalog  what exists: extensions, commands, keywords, events, outputs, panels
 *   studio_get      KV: one key, or every key matching a pattern
 *   studio_put      KV write (or delete): a set request the owner validates and may refuse
 *   studio_watch    KV pattern for a moment: what changed while it watched
 *   studio_request  one request to a bus endpoint, and its reply
 *   studio_call     one command by its `<extension>.<id>`, and its reply
 *
 * Keys are checked with `public/keyexpr.js`, the one JavaScript implementation of the key rules.
 */
import { fail } from '@studio/codes';
import { isValidKey, ownerOf } from '@studio/keyexpr';
import { createCatalog } from './catalog.js';

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

const TOOLS = [
  {
    name: 'studio_catalog',
    description: 'Lists what this Studio offers: extensions, their commands, KV keys, events, outputs and panels; pass ext for one extension in full.',
    inputSchema: {
      type: 'object',
      properties: {
        ext: { type: 'string', description: 'One extension id for its full declaration.' },
        q: { type: 'string', description: 'Only entries whose id, name, description, commands or keys contain this text.' },
        limit: { type: 'integer', minimum: 1, maximum: 200, description: 'Most extensions to list.' },
      },
      additionalProperties: false,
    },
  },
  {
    name: 'studio_get',
    description: 'Reads a KV key, or every key matching a pattern, and returns the values.',
    inputSchema: {
      type: 'object',
      properties: {
        key: { type: 'string', description: 'A key, or a key expression with * or **.' },
        limit: { type: 'integer', minimum: 1, maximum: 500, description: 'Most values to read from a pattern.' },
      },
      required: ['key'],
      additionalProperties: false,
    },
  },
  {
    name: 'studio_put',
    description: 'Writes a KV key, or deletes it, and returns the owner\'s reply.',
    inputSchema: {
      type: 'object',
      properties: {
        key: { type: 'string', description: 'The key to write.' },
        value: { description: 'The JSON value; a parameter is merged, coerced and validated by its owner.' },
        merge: { type: 'boolean', description: 'Merge the object into the current value instead of replacing it.' },
        delete: { type: 'boolean', description: 'Delete the key instead of writing a value.' },
      },
      required: ['key'],
      additionalProperties: false,
    },
  },
  {
    name: 'studio_watch',
    description: 'Watches a KV pattern for a moment and returns the values it saw.',
    inputSchema: {
      type: 'object',
      properties: {
        pattern: { type: 'string', description: 'The key expression to watch, such as lyrics/**.' },
        ms: { type: 'integer', minimum: 0, maximum: 5000, description: 'How long to watch, in milliseconds.' },
        limit: { type: 'integer', minimum: 1, maximum: 500, description: 'Most keys to keep.' },
      },
      required: ['pattern'],
      additionalProperties: false,
    },
  },
  {
    name: 'studio_request',
    description: 'Sends a request to a Studio endpoint or command key and returns its reply.',
    inputSchema: {
      type: 'object',
      properties: {
        key: { type: 'string', description: 'The bus key, such as lyrics/@search or playout/main/@command/play.' },
        data: { description: 'The JSON payload the endpoint expects.' },
        timeout: { type: 'integer', minimum: 1, maximum: 60000, description: 'How long to wait, in milliseconds.' },
      },
      required: ['key'],
      additionalProperties: false,
    },
  },
  {
    name: 'studio_call',
    description: 'Runs one command by its <extension>.<id> and returns its reply.',
    inputSchema: {
      type: 'object',
      properties: {
        command: { type: 'string', description: 'The command id the catalog lists, such as lyrics.next.' },
        arg: { description: 'The JSON argument the command\'s input schema describes.' },
      },
      required: ['command'],
      additionalProperties: false,
    },
  },
];

/** Check a key or key expression with the one key grammar. */
function checkKey(key, wildcards = false) {
  if (typeof key !== 'string' || !key) throw fail('invalid', 'key is required');
  if (!isValidKey(key, wildcards)) throw fail('invalid', `"${key}" is not a valid ${wildcards ? 'key expression' : 'key'}`);
  return key;
}

const cap = (n, min, max, fallback) => Math.min(Math.max(Number.isInteger(n) ? n : fallback, min), max);

export function createTools(ctx) {
  const catalog = createCatalog(ctx);
  const defaultLimit = () => cap(ctx.config?.limit, 1, 500, 100);
  const defaultWatch = () => cap(ctx.config?.watchMs, 0, 5000, 1000);

  const handlers = {
    studio_catalog: (args) => catalog.read(args, defaultLimit()),

    async studio_get({ key, limit } = {}) {
      const pattern = typeof key === 'string' && key.includes('*');
      checkKey(key, pattern);
      if (!pattern) {
        const value = await ctx.kv.fetch(key);
        return { key, found: value !== undefined, value: value === undefined ? null : value };
      }
      // One storage read brings every match with its value; only the first `limit` are answered.
      const found = await ctx.kv.fetchAll(key);
      const max = cap(limit, 1, 500, defaultLimit());
      const values = {};
      let n = 0;
      for (const [k, v] of found) {
        if (n++ >= max) break;
        values[k] = v ?? null;
      }
      return { pattern: key, count: found.size, truncated: found.size > max, values };
    },

    async studio_put({ key, value, merge, delete: remove } = {}) {
      checkKey(key);
      if (remove === true) return { key, reply: await ctx.kv.delete(key) };
      if (value === undefined) throw fail('invalid', 'value is required unless delete is true');
      if (merge !== true) return { key, reply: await ctx.kv.put(key, value) };
      return { key, reply: await (ownerOf(key) == null ? ctx.kv.edit(key, value) : ctx.kv.put(key, value, { merge: true })) }; // a document has no owner to merge it
    },

    async studio_watch({ pattern, ms, limit } = {}) {
      checkKey(pattern, true);
      const window = cap(ms, 0, 5000, defaultWatch());
      const max = cap(limit, 1, 500, defaultLimit());
      const entries = new Map();
      let truncated = false;
      const off = ctx.kv.watch(pattern, (key, value, meta) => {
        if (!entries.has(key) && entries.size >= max) {
          truncated = true;
          return;
        }
        entries.set(key, { value: value === undefined ? null : value, updated: meta?.updated ?? null, initial: meta?.initial === true });
      });
      const started = Date.now();
      // The initial replay first, then the rest of the window: a slow link still reports what exists.
      await Promise.race([off?.ready ?? Promise.resolve(), sleep(window)]);
      const left = window - (Date.now() - started);
      if (left > 0) await sleep(left);
      off?.();
      return { pattern, ms: window, count: entries.size, truncated, entries: [...entries].map(([key, e]) => ({ key, ...e })) };
    },

    async studio_request({ key, data = null, timeout } = {}) {
      checkKey(key);
      const opts = Number.isInteger(timeout) ? { timeout: cap(timeout, 1, 60000, 5000) } : undefined;
      return { key, reply: await ctx.bus.request(key, data, opts) };
    },

    async studio_call({ command, arg = null } = {}) {
      if (typeof command !== 'string' || !command.includes('.')) throw fail('invalid', 'command is <extension>.<id>, as the catalog lists it');
      const at = command.indexOf('.');
      const key = checkKey(`${command.slice(0, at)}/@command/${command.slice(at + 1)}`);
      return { command, key, reply: await ctx.bus.request(key, arg) };
    },
  };

  return { definitions: TOOLS, handlers };
}
