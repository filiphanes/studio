/**
 * Rundown backend: the cue engine. A rundown is a cue list in KV (rundown/list/<id>, one key per cue); each cue is a
 * flat list of actions — parameter writes, command runs and, rarely, bus publishes. This process owns the playhead (KV
 * rundown/live, restored after a crash) and fires cues on GO and on a write of rundown/cue.
 *
 * The model is deliberately dumb: kinds and pickers live in the panels; the engine only knows actions. An action
 * has one **address** and a value, in the grammar every extension shares (address.js):
 *   <key>                 a parameter write (KV: a set its owner applies), e.g. lyrics/song "…", lyrics/index 0 —
 *                         awaited in order
 *   <ext>/@command/<id>   run an operator command (a query; the value is its argument; awaited)
 *   <key with an @ chunk> publish a message (a stream; any bus key, keyexpr.js keyKind)
 * A new parameter of any extension is cue-able the moment it exists — no change here.
 *
 * Parameters (KV; any client sets them, this backend writes them)
 *   rundown/active   "list id"   the rundown GO drives (the Rundown panel's picker)
 *   rundown/cue      "cue id"    fire that cue now — even a disabled one — and move the playhead there (a write is
 *                                a take: writing the same id again fires it again)
 * Output (KV, read-only)
 *   rundown/live     { list, cue, index, followAt, followDuration } — the playhead; restored after a restart,
 *                    chains are not resumed. followAt is the hub time (ms) when a pending auto-continue fires
 *                    (0 when none), followDuration its wait (ms), so every station can show the countdown.
 * Records (KV; any client sets them, a merge for an edit of some fields, store.js)
 *   rundown/list/<list>             { name, loop?, transition?, transitionDuration? }
 *   rundown/list/<list>/cues/<cue>  { order, title?, actions: [{ op, key, value }], continue: manual|follow|end,
 *                                   postWait, duration?, transition?, transitionDuration?, enabled }
 *   A list's cues are its cue keys by `order`, so a move writes one cue's `order` and two operators who edit
 *   different cues never write the same key. A cue of a list that does not exist is refused (`not-found`); a list
 *   deleted takes its cues along. `continue: "end"` goes on when the cue's own `duration` (seconds) has run; `loop`
 *   makes GO and auto-continue go from the last cue to the first. Transitions are for a graphic playing the rundown
 *   file (the OGraf Playlist).
 * Files are the truth: every list is files/rundown/<id>.rundown.json (public/rundown-format.js: the list and its
 *   cues in order, with a format header), loaded into KV at start (a list only in KV is written out) and written
 *   back on every change; a file written by someone else (an upload) is loaded. KV keeps persisting them too (a
 *   copy: at start the file wins).
 * Commands  rundown/@command/go (fire the next enabled cue and advance) | back (playhead back, no fire) | reset
 * Requests  rundown/@create { name, cues: [cue payload], loop?, transition?, transitionDuration? } → { id, name, url, n }
 *           — a new rundown of those cues (its file written before the reply, so `url` plays at once); it does not
 *           become the active one. The Media panel makes its playlists this way.
 *           rundown/@add { item, value?, title?, actions?, channel?, list?, at? } → { id, list, rundown, title } — append
 *           (or insert at `at`) the cue a contributed cue item builds (ui-kit's cue payload, see cues.js) to the
 *           active rundown (or `list`). The shell sends a panel's "add to the rundown" here when no Rundown panel is
 *           open (`shell.cueTarget` in the manifest). The items are the enabled extensions' manifest contributions.
 *           A payload may carry the cue's own fields too: continue, postWait, duration, transition,
 *           transitionDuration, enabled.
 *           rundown/@suggest { q, limit? } → { items: [{ value, label, hint }] } — rundown files by name (the value is the
 *           file's URL), for fields that take a rundown (the OGraf Playlist graphic's file, `x-ui.suggest`)
 *           rundown/@continue { address, value? } → { advanced } — a presenter at the end of what a cue gave it (the
 *           last page of a Bible passage, then NEXT) asks the show to go on: GO, but only when the cue on air is
 *           the one that wrote it (an action with that address, and that value when given)
 * Events    event/rundown/error — an action failed (address: the action's address); firing continues, the show is
 *           never stuck
 */
import fs from 'node:fs/promises';
import { renamedUrl } from '../../public/files.js';
import { mediaKindOfFile } from '../../public/media-channel.js';
import { parseRundown, serializeRundown } from '../../public/rundown-format.js';
import { addressKind, isValidAddress, normalizeAction, normalizeAddress, normalizeList, opOf } from './address.js';
import { cueFromDrop, cueItemsFrom, firstChannel, mediaOfCue as mediaOf } from './cues.js';
import { assemble, CUES, cueKey, cueOf, cuePrefix, cueValue, LIST, listKey, listOf, newCueId, orderAt, renumber, same, split } from './store.js';
import { idFrom, isStateKey } from '../../public/keyexpr.js';
import { isObj } from '../../public/util.js';
import { followAgents, isLive } from '../../public/agent-records.js';

/** How long a cue waits for a command action's reply before reporting it failed (and moving on). */
const COMMAND_TIMEOUT = 4000;

export async function activate({ bus, session, kv, log, warn, commands, params, events, extension, createPresenter, files }) {
  // A file names the media each cue shows (`media`, see the format): it comes from the cue items' declarations, which
  // are read below; until then lists are written without it, and refreshed once they are known.
  let mediaItems = null;
  const store = await syncFiles({ kv, params, files, log, warn, withMedia: async (rec) => (mediaItems ? withMedia(rec, await mediaItems()) : rec) });
  let chain = null; // pending auto-continue timer (one at a time)
  let p; // the presenter (created below; no chain code runs before it exists)

  /** Clear the published follow schedule, only when it was set (no churn when nothing is pending). */
  const clearFollow = () => {
    if (!p) return;
    if ((Number(p.live.followAt) || 0) !== 0 || (Number(p.live.followDuration) || 0) !== 0) p.update({ followAt: 0, followDuration: 0 });
  };
  /**
   * Stop the pending timer. The schedule lives in the live record, so it is cleared by the caller's single
   * update (never as a second write in the same tick: that intermediate record would look like a foreign
   * write to the SDK). A command that fails before it writes clears it explicitly (cancelThen).
   */
  const cancelChain = () => {
    if (chain) clearTimeout(chain);
    chain = null;
  };
  /** Run a command body with the pending chain cancelled; a body that throws must not leave a dead schedule. */
  const cancelThen = async (fn) => {
    cancelChain();
    try {
      return await fn();
    } catch (err) {
      clearFollow();
      throw err;
    }
  };

  // Commands serialize: two rapid GOs advance two cues, and a chain step never interleaves with a manual
  // command. (Each command re-reads the list and the playhead, so this is the only mutual exclusion needed.)
  let queue = Promise.resolve();
  const serialized = (fn) => {
    const next = queue.then(fn);
    queue = next.catch(() => {}); // one failed command never poisons the queue
    return next;
  };

  // The parameters and records are in ctx.params' cache (it keeps every key under rundown/), so a GO reads
  // them without a KV round trip.
  const readList = (id) => {
    if (!id || typeof id !== 'string') return null;
    const list = params.get(listKey(id));
    if (!isObj(list)) return null;
    const prefix = cuePrefix(id);
    return normalizeList(assemble(id, list, params.entries(prefix).map(([key, value]) => [key.slice(prefix.length), value])));
  };
  /** The ids of every list. */
  const listIds = () => params.entries(LIST).map(([key]) => listOf(key)).filter(Boolean);
  /**
   * The `order` for a new cue at index `at` of a list's cues (in order): between its neighbours', after the list
   * is numbered 1, 2, 3… again when no number fits there any more.
   */
  const placeAt = async (listId, items, at) => {
    const order = orderAt(items, at);
    if (order != null) return order;
    const numbered = renumber(items);
    for (const cue of numbered) if (cue.order !== items.find((x) => x.id === cue.id)?.order) await params.set(cueKey(listId, cue.id), cueValue(cue));
    return orderAt(numbered, at);
  };
  const activeList = (live) => {
    const id = params.get('rundown/active') ?? live.list ?? null;
    if (typeof id !== 'string' || !id) throw new Error('no rundown is selected (pick one in the Rundown panel)');
    return id;
  };

  const OWN = `${extension.id}/`; // a cue action on one of these keys is this extension's own write
  /** Fire one cue's actions in order. A failed action is an event; the next action still fires. */
  const fire = async (list, item) => {
    for (const raw of Array.isArray(item?.actions) ? item.actions : []) {
      const action = normalizeAction(raw);
      const key = typeof action?.key === 'string' ? action.key.trim() : '';
      if (!key) continue; // an action still being written in the cue editor
      const op = action.op ?? opOf(key);
      const value = Object.hasOwn(action, 'value') ? action.value : undefined;
      try {
        if (!isValidAddress(key)) throw new Error(`invalid address "${key}"`);
        if (op === 'get') {
          if (key.startsWith(`${extension.id}/@command/`)) {
            // The engine's own commands (a cue that GOes on) queue behind this one: awaiting them would deadlock.
            bus.request(key, value ?? null, { timeout: COMMAND_TIMEOUT }).catch((err) => report(item, list, key, err));
          } else await bus.request(key, value ?? null, { timeout: COMMAND_TIMEOUT });
        } else if (op === 'delete') {
          if (!isStateKey(key)) await session().delete(key); // a delete sample on a stream key
          else if (key.startsWith(OWN)) await params.delete(key); // a rundown key: this extension's own write
          else await kv.delete(key); // another owner's key: a request it answers
        } else if (isStateKey(key)) {
          const next = value === undefined ? null : value; // set (or a put of state)
          await (key.startsWith(OWN) ? params.set(key, next) : kv.put(key, next));
        }
        else if (bus.publish(key, value) === false) throw new Error(`could not publish "${key}"`);
      } catch (err) {
        report(item, list, key, err);
      }
    }
  };
  function report(item, list, address, err) {
    warn(`cue "${item?.title || item?.id || '?'}" ${address}: ${err.message}`);
    events.error('error', `${item?.title || item?.id || '?'}: ${address}: ${err.message}`, { code: 'action', address, data: { list: list?.id, cue: item?.id } });
  }

  /** Playhead position in `items`, or −1. Falls back to the stored index if the cue was deleted mid-show. */
  const at = (items, live) => {
    const i = items.findIndex((x) => x?.id === live.cue);
    if (i >= 0 || !live.cue) return i;
    const fallback = Number(live.index);
    return Number.isInteger(fallback) && fallback >= 0 && fallback < items.length ? fallback : -1;
  };
  /** The next enabled item index strictly after `from`, stepping by delta, or −1. */
  const seek = (items, from, delta) => {
    for (let i = from + delta; i >= 0 && i < items.length; i += delta) if (items[i]?.enabled !== false) return i;
    return -1;
  };

  /** The next enabled cue after `cur`; past the end, the first one when the list loops. −1 when there is none. */
  const nextOf = (list, cur) => {
    const next = seek(list.items, cur, 1);
    return next >= 0 || list.loop !== true ? next : seek(list.items, -1, 1);
  };
  /** How long a cue waits before the next one fires (ms): `follow` its postWait, `end` its own length; else null. */
  const waitOf = (item) => {
    if (item?.continue === 'follow') return Math.max(0, Number(item.postWait) || 0);
    if (item?.continue === 'end' && Number(item.duration) > 0) return Math.round(Number(item.duration) * 1000);
    return null;
  };

  /**
   * Land the playhead on a fired cue; a cue that continues arms its successor and publishes when it will fire.
   * `from` is when the cue was due (a chain step's schedule), so a chain keeps time instead of adding each step's
   * firing delay; a GO or a take starts from now.
   */
  const land = (listId, item, index, from = null) => {
    const waitMs = waitOf(item);
    const follow = waitMs != null;
    // One clock read for the record and the timer, so every station's sweep offsets from the same instant.
    const now = bus.now();
    const followAt = follow ? (from ?? now) + waitMs : 0;
    cancelChain(); // a new position ends any previous wait; this one update carries the new schedule
    p.update({ list: listId, cue: item.id, index, followAt, followDuration: follow ? waitMs : 0 });
    if (follow) {
      chain = setTimeout(() => {
        chain = null;
        serialized(() => chainStep(listId, item.id, index, followAt));
      }, Math.max(0, followAt - now));
    }
  };

  /** Auto-continue: when the cue's wait is over, fire the next enabled cue of the same list. A manual command cancels. */
  async function chainStep(listId, cueId, index, due) {
    const active = params.get('rundown/active');
    if (active != null && active !== listId) return clearFollow(); // switched rundowns mid-chain: stop
    const list = readList(listId);
    if (!list) return clearFollow(); // deleted mid-chain
    const items = list.items;
    let cur = items.findIndex((x) => x?.id === cueId);
    if (cur < 0) cur = Math.min(items.length - 1, Math.max(-1, index)); // the cue was deleted while waiting
    const next = nextOf(list, cur);
    if (next < 0) return clearFollow(); // the chain ended: nothing is pending any more
    await fire(list, items[next]);
    land(listId, items[next], next, due);
  }

  const goOnce = () =>
    cancelThen(async () => {
      const listId = activeList(p.live);
      const list = readList(listId);
      if (!list) throw new Error(`rundown "${listId}" not found`);
      const items = list.items;
      const cur = p.live.list === listId ? at(items, p.live) : -1; // a switched list starts from the top
      const next = nextOf(list, cur);
      if (next < 0) return clearFollow(); // at the end: GO does nothing (a looping list starts again)
      await fire(list, items[next]);
      land(listId, items[next], next);
    });

  const backOnce = () =>
    cancelThen(async () => {
      const listId = activeList(p.live);
      const list = readList(listId);
      if (!list) throw new Error(`rundown "${listId}" not found`);
      const items = list.items;
      const cur = p.live.list === listId ? at(items, p.live) : -1;
      const prev = seek(items, cur, -1);
      p.update({ list: listId, cue: prev >= 0 ? items[prev].id : null, index: prev, followAt: 0, followDuration: 0 });
    });

  const takeCue = (id) =>
    cancelThen(async () => {
      const listId = activeList(p.live);
      const list = readList(listId);
      if (!list) throw new Error(`rundown "${listId}" not found`);
      const i = list.items.findIndex((x) => x?.id === id);
      if (i < 0 || !list.items[i]) throw new Error(`unknown cue "${id}"`);
      await fire(list, list.items[i]); // an explicit take fires even a disabled cue
      land(listId, list.items[i], i);
    });

  function resetOnce() {
    cancelChain();
    p.update({ cue: null, index: -1, followAt: 0, followDuration: 0 });
  }

  // The playhead is the only output; there is nothing to blank.
  p = await createPresenter({ id: 'rundown', idle: { cue: null, index: -1, followAt: 0, followDuration: 0 }, blank: false });
  clearFollow(); // chains are not resumed after a restart: a restored schedule is stale history

  // rundown/cue: a write fires that cue. The value replayed at start is history, not a request.
  params.on('rundown/cue', async (id, { initial }) => {
    if (initial || id == null || id === '') return;
    await serialized(() => takeCue(String(id)));
  });

  // A list deleted takes its cues along; a client's cue for a list that does not exist is refused.
  params.on(`${LIST}*`, (_value, { key, deleted, initial }) => {
    if (!deleted || initial) return;
    for (const [cue] of params.entries(cuePrefix(listOf(key)))) params.delete(cue).catch((err) => warn(`${cue}: ${err.message}`));
  });
  params.on(CUES, (_value, { key, deleted, initial, own }) => {
    if (deleted || initial || own) return;
    const { list } = cueOf(key) ?? {};
    if (!list || !isObj(params.get(listKey(list)))) throw Object.assign(new Error(`no rundown "${list}"`), { code: 'not-found' });
  });

  const run = { go: () => serialized(goOnce), back: () => serialized(backOnce), reset: () => serialized(resetOnce) };
  await commands.registerAll(run); // keys: the manifest's "commands"

  // rundown/@continue: the content a cue put on air has run out (a Bible passage's last page, and NEXT). The show
  // goes on only from the cue that wrote it, so a passage the operator took by hand never moves the playhead.
  const sameText = (a, b) => String(a ?? '').trim() === String(b ?? '').trim();
  bus.serve('rundown/@continue', async ({ address: asked, value } = {}) => {
    const address = normalizeAddress(asked); // a dotted address from before the slash keys
    const list = readList(p.live.list);
    const listId = activeList(p.live);
    if (!list || !address || p.live.list !== listId) return { advanced: false };
    const item = list.items[at(list.items, p.live)];
    const wrote = item?.actions?.some((a) => {
      const n = normalizeAction(a);
      return sameText(n?.key, address) && (value === undefined || sameText(n?.value, value));
    });
    if (!wrote) return { advanced: false };
    const before = p.live.cue;
    await serialized(goOnce);
    return { advanced: p.live.cue !== before }; // the last cue of the list has nothing to go on to
  });

  // rundown/@add: a cue offered by another panel, added with no Rundown panel open. Cue items come from the enabled
  // extensions' manifests (the catalog, as stations read them) and their channels (for `{channel}`).
  const statuses = new Map(); // ext/<id>/<agent> → that agent's status record (enabled)
  const agents = followAgents((pattern, fn) => bus.alive(pattern, fn)); // only the live agents' records count
  const records = new Map(); // ext id → catalog/<id> (admitted)
  const channels = new Map(); // channel/<ext>/<id> → record
  const watched = [
    kv.watch('ext/*/*', (key, value) => (value === undefined ? statuses.delete(key) : statuses.set(key, value))),
    kv.watch('catalog/*', (key, value) => (value?.admitted === true ? records.set(key.slice('catalog/'.length), value) : records.delete(key.slice('catalog/'.length)))),
    kv.watch('channel/**', (key, value) => (value === undefined ? channels.delete(key) : channels.set(key, value))),
    agents,
  ];
  // Disabled when the live agents that run it all say so (config/ext/<id> is the show's, so they agree).
  const disabled = (extension) => {
    const recs = [...statuses].filter(([key, rec]) => key.startsWith(`ext/${extension}/`) && isLive(rec, agents.zids)).map(([, rec]) => rec);
    return recs.length > 0 && recs.every((rec) => rec?.enabled === false);
  };
  const cueItems = async () => {
    await Promise.all(watched.map((w) => w.ready));
    const entries = [];
    for (const [extension, rec] of records) {
      if (disabled(extension)) continue;
      const point = rec.manifest?.contributes?.['rundown.cue'];
      if (isObj(point)) for (const [id, entry] of Object.entries(point)) if (isObj(entry)) entries.push({ ...entry, extension, id });
    }
    return cueItemsFrom(entries, { channelOf: (ext) => firstChannel(channels, ext) });
  };
  mediaItems = cueItems;
  store.refresh(); // the lists written before the declarations were known get their media now
  // A payload's own cue fields (a playlist item's length and "at its end"), checked like the manifest declares them.
  const TRANSITIONS = new Set(['', 'cut', 'fade', 'dip', 'slide', 'zoom']);
  const extrasOf = (payload) => {
    const out = {};
    if (['manual', 'follow', 'end'].includes(payload?.continue)) out.continue = payload.continue;
    for (const k of ['postWait', 'transitionDuration']) if (Number.isFinite(Number(payload?.[k])) && payload[k] !== '' && payload[k] != null) out[k] = Math.max(0, Math.round(Number(payload[k])));
    if (Number(payload?.duration) > 0) out.duration = Math.round(Number(payload.duration) * 1000) / 1000;
    if (typeof payload?.transition === 'string' && TRANSITIONS.has(payload.transition) && payload.transition) out.transition = payload.transition;
    if (payload?.enabled === false) out.enabled = false;
    return out;
  };
  const buildCue = (payload, items, taken) => {
    const built = cueFromDrop(payload, { items, channelOf: (ext) => firstChannel(channels, ext) });
    return built ? { id: newCueId(taken), ...built, ...extrasOf(payload) } : null;
  };
  // List edits from here queue among themselves (not behind a firing cue's commands).
  let edits = Promise.resolve();
  const queued = (fn) => {
    const next = edits.then(fn);
    edits = next.catch(() => {});
    return next;
  };
  bus.serve('rundown/@create', async ({ name, cues = [], loop, transition, transitionDuration } = {}) => {
    const items = await cueItems();
    return queued(async () => {
      const title = String(name ?? '').replace(/\s+/g, ' ').trim().slice(0, 80) || 'Rundown';
      const id = idFrom(title, listIds(), { max: 64, fallback: 'rundown' });
      const list = [];
      for (const payload of Array.isArray(cues) ? cues : []) {
        const cue = buildCue(payload, items, list);
        if (cue) list.push(cue);
      }
      const rec = { id, name: title, items: list };
      if (typeof loop === 'boolean') rec.loop = loop;
      if (typeof transition === 'string' && TRANSITIONS.has(transition) && transition) rec.transition = transition;
      if (Number.isFinite(Number(transitionDuration)) && transitionDuration !== '' && transitionDuration != null) rec.transitionDuration = Math.max(0, Math.round(Number(transitionDuration)));
      await store.save(rec); // the file now, not after the debounce: the caller may play it at once
      return { id, name: title, url: files.url(`${id}.rundown.json`), n: list.length };
    });
  });
  bus.serve('rundown/@add', async (payload = {}) => {
    const cueItemList = await cueItems();
    const built = cueFromDrop(payload, { items: cueItemList, channelOf: (ext) => firstChannel(channels, ext) });
    if (!built) throw new Error(`nothing to add: "${payload?.item ?? ''}" is no cue item (is its extension running?)`);
    const add = async () => {
      const listId = typeof payload.list === 'string' && payload.list ? payload.list : activeList(p.live);
      const rec = readList(listId);
      if (!rec) throw Object.assign(new Error(`no rundown "${listId}" (create one in the Rundown panel)`), { code: 'not-found' });
      const cue = { id: newCueId(rec.items), ...built, ...extrasOf(payload) };
      const at = Number.isInteger(payload.at) && payload.at >= 0 ? Math.min(payload.at, rec.items.length) : rec.items.length;
      await params.set(cueKey(listId, cue.id), { ...cueValue(cue), order: await placeAt(listId, rec.items, at) });
      return { id: cue.id, list: listId, rundown: rec.name ?? listId, title: built.title ?? '' };
    };
    return queued(add);
  });

  // A stored file renamed anywhere (the Media panel's Rename…, a rundown file renamed through the hub): every cue
  // value that names it, or something in a renamed folder, follows it, so cues and playlists keep playing.
  bus.subscribe('event/*/file', (e, key) => {
    const d = e?.data ?? {};
    const ns = String(key ?? '').split('/')[1];
    if (d.op !== 'rename' || !ns || !d.from || !d.path) return;
    queued(() => retarget((v) => renamedUrl(v, ns, d.from, d.path), d.from, d.path)).catch((err) => warn(`following the rename of ${ns}/${d.from}: ${err.message}`));
  });
  // A library item renamed by its owner (`event/<ext>/renamed { address, from, to, folder? }`, e.g. a song): the
  // value of every action on that address that names it (or something in a renamed folder) follows it.
  bus.subscribe('event/*/renamed', (e) => {
    const { address: owned, from, to, folder } = e?.data ?? {};
    const address = normalizeAddress(owned); // a dotted address from before the slash keys
    if (typeof address !== 'string' || typeof from !== 'string' || typeof to !== 'string' || !from || !to) return;
    const follow = (v, action) => (normalizeAction(action)?.key === address && typeof v === 'string' && (v === from || (folder && v.startsWith(`${from}/`))) ? to + v.slice(from.length) : null);
    queued(() => retarget(follow, from, to)).catch((err) => warn(`following the rename of ${from}: ${err.message}`));
  });
  /** Rewrite every cue value `renamed(value, action)` maps (null keeps it) in every list: only the cues it changes. */
  const retarget = async (renamed, from, to) => {
    const bare = (s) => s.split('/').pop();
    const noExt = (s) => bare(s).replace(/\.[^.]+$/, '');
    // A cue (or a playlist) named after what was renamed, with or without the extension, takes the new name.
    const newTitle = (title) => (title === bare(from) ? bare(to) : title === noExt(from) && noExt(from) !== bare(from) ? noExt(to) : null);
    let n = 0;
    for (const listId of listIds()) {
      const rec = readList(listId);
      if (!rec) continue;
      let changed = 0;
      const walk = (v, action) => {
        if (typeof v === 'string') {
          const next = renamed(v, action);
          return next == null ? v : (changed++, next);
        }
        if (Array.isArray(v)) return v.map((x) => walk(x, action));
        if (v && typeof v === 'object') return Object.fromEntries(Object.entries(v).map(([k, x]) => [k, walk(x, action)]));
        return v;
      };
      const before = changed;
      for (const cue of rec.items) {
        const was = changed;
        const next = { ...cue, actions: Array.isArray(cue.actions) ? cue.actions.map((a) => (a && 'value' in a ? { ...a, value: walk(a.value, a) } : a)) : cue.actions };
        if (changed === was) continue;
        await params.set(cueKey(listId, cue.id), cueValue(newTitle(next.title) != null ? { ...next, title: newTitle(next.title) } : next));
      }
      // A playlist made of a folder is named after it.
      if (changed > before && newTitle(rec.name) != null) await params.set(listKey(listId), { ...params.get(listKey(listId)), name: newTitle(rec.name) });
      n += changed - before;
    }
    if (n) log(`${from} renamed to ${to}: ${n} cue value(s) follow it`);
  };

  // rundown/@delete: remove a list (and its file). The show's active rundown is refused: pick another one first.
  bus.serve('rundown/@delete', ({ id } = {}) =>
    queued(async () => {
      if (typeof id !== 'string' || !ID_RE.test(id)) throw new Error('not a rundown id');
      if ((params.get('rundown/active') ?? p.live.list) === id) throw Object.assign(new Error(`"${id}" is the show's rundown; pick another one first`), { code: 'busy' });
      if (!params.get(listKey(id))) throw Object.assign(new Error(`no rundown "${id}"`), { code: 'not-found' });
      await params.delete(listKey(id)); // its cues go with it (the handler below)
      return { id };
    }),
  );
  // rundown/@lists: the lists with their file, for a panel that offers them; `media: true` keeps the ones that are
  // playlists (every enabled cue shows an image or video, as the cue items declare). Changes: event/rundown/lists.
  bus.serve('rundown/@lists', async ({ media = false } = {}) => {
    const items = media ? await cueItems() : null;
    const out = [];
    for (const id of listIds()) {
      const rec = readList(id);
      if (!rec) continue;
      if (media) {
        const on = rec.items.filter((c) => c && c.enabled !== false);
        if (!on.length || !on.every((c) => ['image', 'video'].includes(mediaKindOfFile(mediaOf(c, items))))) continue;
      }
      out.push({ id, name: rec.name || id, url: files.url(`${id}${SUFFIX}`), cues: rec.items.length, loop: rec.loop === true });
    }
    return { items: out.sort((a, b) => a.name.localeCompare(b.name, undefined, { numeric: true }) || a.id.localeCompare(b.id)) };
  });
  let listsTimer = null;
  const listsChanged = (_key, _value, meta) => {
    if (meta?.initial) return;
    clearTimeout(listsTimer);
    listsTimer = setTimeout(() => events.emit('lists'), 100);
  };
  kv.watch(`${LIST}**`, listsChanged); // the lists and their cues

  // rundown/@suggest: rundown files by name, for a field that plays one (the OGraf Playlist graphic).
  const fold = (s) => String(s ?? '').normalize('NFD').replace(/[\u0300-\u036f]/g, '').toLowerCase();
  bus.serve('rundown/@suggest', async ({ q = '', limit = 12 } = {}) => {
    const words = fold(q).split(/\s+/).filter(Boolean);
    const items = [];
    for (const id of listIds()) {
      const rec = readList(id);
      if (!rec) continue;
      const name = typeof rec.name === 'string' && rec.name ? rec.name : id;
      const hay = fold(`${name} ${id}`);
      if (words.every((w) => hay.includes(w))) items.push({ value: files.url(`${id}.rundown.json`), label: name, hint: String(rec.items.length) });
    }
    items.sort((a, b) => a.label.localeCompare(b.label, undefined, { numeric: true }));
    return { items: items.slice(0, Math.max(1, Math.min(50, Number(limit) || 12))) };
  });

  log('rundown engine ready');
}

// ── files: the lists' storage ─────────────────────────────────────────────────────────────────────────────────────
const SUFFIX = '.rundown.json';
const ID_RE = /^[A-Za-z0-9_-]{1,64}$/;

/**
 * Keep files/rundown/<id>.rundown.json and the list's keys in KV (store.js) the same list. At start the files win (a
 * list only in KV is written out once); afterwards a KV change is written to its file (debounced per list) and a file
 * changed by someone else is loaded. Our own writes come back as file events and KV echoes: equal content is skipped.
 */
async function syncFiles({ kv, params, files, log, warn, withMedia = async (rec) => rec }) {
  // What KV holds, from a watch of the lists and their cues: list id → record, list id → Map(cue id → value).
  const lists = new Map();
  const cues = new Map();
  const cuesOf = (id) => cues.get(id) ?? cues.set(id, new Map()).get(id);
  const assembled = (id) => (lists.has(id) ? assemble(id, lists.get(id), cuesOf(id)) : null);
  // `media` is the file's, computed on every write; `order` is the file's place of each cue.
  const bare = (rec) => ({ ...rec, items: rec.items.map((c) => (c && typeof c === 'object' ? (({ order, media, ...rest }) => rest)(c) : c)) });
  const written = new Map(); // id → the text last written or read, so an echo is not a change
  const readFile = async (id) => {
    const text = await fs.readFile(files.path(`${id}${SUFFIX}`), 'utf8').catch(() => null);
    if (text == null) return null;
    const rec = normalizeList(parseRundown(text));
    if (!rec) {
      warn(`${id}${SUFFIX} is not a rundown file; left alone`);
      return null;
    }
    written.set(id, text);
    return { ...bare(rec), id };
  };
  const writeFile = async (id, rec) => {
    const text = serializeRundown({ ...(await withMedia(bare(rec))), id });
    if (written.get(id) === text) return;
    written.set(id, text);
    await files.put(`${id}${SUFFIX}`, text, { type: 'application/json' }).catch((err) => warn(`writing ${id}${SUFFIX}: ${err.message}`));
  };
  /** A list record into KV as its keys: the list, each cue in its order, and no other cue of that list. Resolves with the list as KV now holds it. */
  const store = async (rec) => {
    const entries = split(rec);
    const [[key, list]] = entries;
    if (!same(lists.get(rec.id), list)) await params.set(key, list); // the list first: its cues are refused without it
    const kept = new Set();
    for (const [key, value] of entries.slice(1)) {
      const { cue } = cueOf(key);
      kept.add(cue);
      if (!same(cuesOf(rec.id).get(cue), value)) await params.set(key, value);
    }
    for (const cue of [...cuesOf(rec.id).keys()]) if (!kept.has(cue)) await params.delete(cueKey(rec.id, cue));
    return assemble(rec.id, list, entries.slice(1).map(([key, value]) => [cueOf(key).cue, value]));
  };

  // KV → file, debounced per list (a drag writes several cues in a row).
  const pending = new Map(); // id → timer
  const schedule = (id) => {
    if (!ID_RE.test(id)) return;
    clearTimeout(pending.get(id));
    pending.set(
      id,
      setTimeout(() => {
        pending.delete(id);
        const rec = assembled(id);
        if (rec) writeFile(id, rec);
        else if (written.has(id)) {
          written.delete(id);
          files.remove(`${id}${SUFFIX}`).catch(() => {});
        }
      }, 250),
    );
  };
  const onKey = (key, value, meta) => {
    const list = listOf(key);
    const cue = list ? null : cueOf(key);
    const id = list ?? cue?.list;
    if (!id) return;
    if (list) value == null ? lists.delete(id) : lists.set(id, value);
    else if (value == null) cuesOf(id).delete(cue.cue);
    else cuesOf(id).set(cue.cue, value);
    if (!meta?.initial) schedule(id); // the start-up sync covers what was there
  };
  await kv.watch(`${LIST}**`, onKey).ready; // the lists and their cues

  await fs.mkdir(files.path(''), { recursive: true }).catch(() => {});
  const names = await fs.readdir(files.path('')).catch(() => []);
  const fromFiles = new Set();
  for (const name of names) {
    if (!name.endsWith(SUFFIX)) continue;
    const id = name.slice(0, -SUFFIX.length);
    if (!ID_RE.test(id)) continue;
    const rec = await readFile(id);
    if (!rec) continue;
    fromFiles.add(id);
    await store(rec);
  }
  let migrated = 0;
  for (const id of [...lists.keys()]) {
    if (fromFiles.has(id) || !ID_RE.test(id)) continue;
    await writeFile(id, assembled(id));
    migrated++;
  }
  log(`rundowns: ${fromFiles.size} from files${migrated ? `, ${migrated} written out from KV` : ''}`);

  // File → KV: an upload, or a file written by another tool through the hub.
  files.onChange(async ({ op, path: rel, from } = {}) => {
    const name = String(rel ?? '').split('/').pop();
    if (!name.endsWith(SUFFIX) || String(rel).includes('/')) return;
    const id = name.slice(0, -SUFFIX.length);
    if (!ID_RE.test(id) || pending.has(id)) return;
    if (op === 'rename') {
      // The list now lives under its new name: the old id's keys go (its cues move with the file).
      const old = String(from ?? '');
      const oldId = old.endsWith(SUFFIX) && !old.includes('/') ? old.slice(0, -SUFFIX.length) : '';
      if (oldId && oldId !== id && written.has(oldId)) {
        written.delete(oldId);
        if (params.get('rundown/active') === oldId) await params.set('rundown/active', id);
        params.delete(listKey(oldId)).catch((err) => warn(`${listKey(oldId)}: ${err.message}`));
      }
    }
    if (op === 'delete' || op === 'remove') {
      if (written.has(id)) {
        written.delete(id);
        params.delete(listKey(id)).catch((err) => warn(`${listKey(id)}: ${err.message}`));
      }
      return;
    }
    const before = written.get(id);
    const rec = await readFile(id);
    if (!rec || written.get(id) === before) return; // our own write echoing back
    await store(rec);
  });
  // Every list written again (only those whose text changes): after the media declarations became known.
  const refresh = async () => {
    for (const id of [...lists.keys()]) if (ID_RE.test(id) && !pending.has(id)) await writeFile(id, assembled(id));
  };
  return {
    /** A new list: its keys, and its file at once (not after the debounce). */
    save: async (rec) => writeFile(rec.id, await store(rec)),
    refresh: () => refresh().catch((err) => warn(`rewriting rundown files: ${err.message}`)),
  };
}

/** The record with each cue's `media` (the file it shows, as the cue items declare it), for its file. */
function withMedia(rec, items) {
  return { ...rec, items: rec.items.map((c) => (c && typeof c === 'object' && mediaOf(c, items) ? { ...c, media: mediaOf(c, items) } : c)) };
}
