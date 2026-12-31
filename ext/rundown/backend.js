/**
 * Rundown backend: the cue engine. A rundown is a cue list in KV (rundown/list/<id>, one key per cue); each cue is a
 * flat list of actions — parameter writes, command runs and, rarely, bus publishes. This process owns the playhead (KV
 * rundown/live, restored after a crash) and fires cues on GO and on a write of rundown/cue.
 *
 * The model is deliberately dumb: kinds and pickers live in the panels; the engine only knows actions. An action
 * has one **address** and a value, in the grammar every extension shares (address.js):
 *   <key>                 a parameter write (KV: a set its owner applies), e.g. lyrics/song "…", lyrics/index 1 —
 *                         awaited
 *   <ext>/@command/<id>   run an operator command (a query; the value is its argument; awaited)
 *   <key with an @ chunk> publish a message (a stream; any bus key, keyexpr.js keyKind)
 * GO is one moment: each extension's actions run in order, each awaited, and different extensions' run at once, from
 * one instant of the show clock: a cue for several is sent `leadMs` (the manifest's config) ahead, each first request
 * with `startAt` (docs/MESH.md "Rule 1"). A slow or silent extension holds up nothing but its own actions, also those
 * of the next cues: the playhead moves as a cue fires, and a GO never waits for the cue before it.
 * A new parameter of any extension is cue-able the moment it exists — no change here.
 *
 * Parameters (KV; any client sets them, this backend writes them)
 *   rundown/active   "list id"   the rundown GO drives (the Rundown panel's picker)
 *   rundown/cue      "cue id"    fire that cue now — even a disabled one — and move the playhead there (a write is
 *                                a take: writing the same id again fires it again)
 *   rundown/hold     boolean     planned cues wait: none fires at its time until this is off again
 * Output (KV, read-only)
 *   rundown/live     { list, cue, index, followAt, followDuration } — the playhead; restored after a restart,
 *                    chains are not resumed. followAt is the hub time (ms) when a pending auto-continue fires
 *                    (0 when none), followDuration its wait (ms), so every station can show the countdown.
 *   rundown/running  [{ list, cue, since, of, on: { "<address>": <content> }, clock? }] — the cues whose content is still
 *                    on air, in the order they were fired (running.js): any number of them, while the playhead only says
 *                    what GO fires next. `since` is when it began (hub ms), `of` how many things the cue puts on air and
 *                    `on` those that are, `clock` the transport of its clip (public/media-channel.js); `held`: since when it
 *                    holds values.
 *   playback/rundown/<list>.<cue>   the values a cue holds while it runs (its actions with `op: "hold"`; docs/MESH.md "Held
 *                    values"), from GO until it is stopped or all it put on air is gone
 *   rundown/planned  { list, cue, at } — the active rundown's next planned cue and when it fires (show ms), null when
 *                    none is ahead. A planned cue (`plannedTime`, planned.js) fires by itself at its time and takes the
 *                    playhead there, past the cues before it. One the playhead has passed does not fire again; one
 *                    whose time went by on hold or while the engine was down does not fire late.
 *   rundown/groups   [{ list, group, cue, followAt, followDuration, paused?, left? }] — the groups that play by themselves (a
 *                    `playlist`, groups.js), in the order they were started: the subcue each is at, when its next one fires
 *                    (show ms, 0 when it is paused or a clip's length is not known) and, paused, the time left (ms). A group
 *                    plays beside the playhead: GO goes on with the cues after it. It is over after its last subcue, when it
 *                    is stopped, and when something else takes the place of what its subcue put on air. After a restart it
 *                    goes on, unless it was paused or its subcue is no longer on air.
 * Records (KV; any client sets them, a merge for an edit of some fields, store.js)
 *   rundown/list/<list>             { name, loop?, date?, transition?, transitionDuration? }
 *   rundown/list/<list>/cues/<cue>  { order, title?, plannedTime?, actions: [{ op, key, value }], continue: manual|follow|end,
 *                                   postWait, duration?, transition?, transitionDuration?, fadeIn?, fadeOut?, enabled,
 *                                   group?: step|playlist|together, loop?, hold?, parent? }
 *   A cue with `group` holds those whose `parent` it is (groups.js); a group deleted takes them along.
 *   A list's cues are its cue keys by `order`, so a move writes one cue's `order` and two operators who edit
 *   different cues never write the same key. A cue of a list that does not exist is refused (`not-found`); a list
 *   deleted takes its cues along. `continue: "end"` goes on when the cue's own `duration` (seconds) has run; `loop`
 *   makes GO and auto-continue go from the last cue to the first. The wait of `end` stands still while the cue's clip is
 *   paused. A transition is the way into a cue, a group's cues or the list's (wayInto), told to the owner of what it takes.
 * KV is the show's copy, shared by every station and standby. Every list is also files/rundown/<id>.rundown.json
 *   (public/rundown-format.js: the list and its cues in order, with a format header), written on every change; a
 *   file written by someone else while this runs (an upload) is loaded. At start only a file KV has no list for is
 *   loaded; one that differs from KV's list is kept as <id>.rundown.json.bak and written again (syncFiles).
 *   rundown/deleted/<list> remembers a deleted list, so no older file of it brings it back.
 * Commands  rundown/@command/go (fire the next enabled cue and advance) | back (playhead back, no fire) | reset |
 *           hold (planned cues: true, false, or the other way round) | stop (a running cue by its id, or every one:
 *           what it put on air goes off, and an automatic continue that waits is cancelled; a group's id stops the group) |
 *           next (the next step of what came on last: a verse, a bullet point of a graphic, the next subcue of a group that
 *           plays by itself; or of the cue or group with that id) | prev (a playing group's previous subcue) | playPause (a cue's clip by the cue's id,
 *           or a playing group by its id or that of its subcue, else the one started last; what is not playing is started,
 *           unless { cue, paused } says which of the two is meant)
 * Requests  rundown/@create { name, cues: [cue payload], loop?, transition?, transitionDuration? } → { id, name, url, n }
 *           — a new rundown of those cues (its file written before the reply, so `url` plays at once); it does not
 *           become the active one. The Library's media playlists are made this way.
 *           rundown/@add { item, value?, title?, actions?, channel?, list?, parent?, at? } → { id, key, list, rundown, title } — append
 *           (or insert at `at`) the cue a contributed cue item builds (ui-kit's cue payload, see cues.js) to the
 *           active rundown (or `list`). The shell sends a panel's "add to the rundown" here when no Rundown panel is
 *           open (`shell.cueTarget` in the manifest). The items are the enabled extensions' manifest contributions.
 *           `parent` puts it in that group, `at` its place there, `before` puts it before that cue.
 *           A payload may carry the cue's own fields too: plannedTime, continue, postWait, duration, transition,
 *           transitionDuration, fadeIn, fadeOut, enabled.
 *           rundown/@cue-add { list?, cue, parent?, before? } → { id, key, list, title } — add a cue object (a note, a group…)
 *           to the active or named list, at the end, into a group or before a cue.
 *           rundown/@cue-move { list?, cue, parent?, before? } | { list?, cue, delta } → { id, list, moved, n?, total? } — place
 *           a cue (a group with its subcues) before another or one place up/down (`delta`: ±1, leaving a group at its end).
 *           rundown/@cue-remove { list?, cue } → { id, list } — remove a cue, a group with its subcues.
 *           rundown/@cue-duplicate { list?, cue, title? } → { id, list } — duplicate a cue (a plain cue its actions, a group
 *           or subcue its fields), inserting it after the original and its title as the copy title.
 *           rundown/@delete { id } → { id } — delete a list (not the show's active one) and its file.
 *           rundown/@cue-restore, @cue-place, @restore: what the `undo` of the replies above asks for (docs/extensions.md "Undo").
 *           rundown/@continue { address, value? } → { advanced } — a presenter at the end of what a cue gave it (the
 *           last page of a Bible passage, then NEXT) asks the show to go on: GO, but only when the last cue fired, or
 *           one still running, wrote it (an action with that address, and that value when given)
 *           rundown/@check { list? } → { list, checked, cues: [{ cue, address, code, … }], show: [{ extension, code, … }] }
 *           — what would go wrong if the active rundown (or `list`) ran now; nothing is applied (check.js). `show` is what
 *           is wrong whatever the cues say: an extension that is not running, and what the extensions' own checks found
 *           (`"contributes": { "rundown.check": { "<id>": { "request": "<key>" } } }`: a display unplugged, a disk full).
 * Events    event/rundown/error — an action failed (address: the action's address); firing continues, the show is
 *           never stuck
 */
import fs from 'node:fs/promises';
import { fail } from '@studio/codes';
import { renamedUrl } from '@studio/files';
import { mediaKindOfFile } from '@studio/media-channel';
import { CONTINUES, DEFAULT_TRANSITION_SECONDS, TRANSITIONS, parseRundown, serializeRundown, wayInto } from '@studio/rundown-format';
import { actionOwner, addressKind, isUnchosen, isValidAddress, normalizeAction, normalizeAddress, normalizeList, opOf } from './address.js';
import { checkCues } from './check.js';
import { addressOfAction, cueFromDrop, cueItemsFrom, firstChannel, mediaOfCue as mediaOf, onAirOf, withTransition } from './cues.js';
import { groupOf, isGroup, isOn, lengthIn, nextIndex, seek, subcueFrom, subcuesOf } from './groups.js';
import { isPlannedTime, nextPlanned } from './planned.js';
import { createRunning } from './running.js';
import { assemble, CUES, cueKey, cueOf, cuePrefix, cueValue, isCueId, LIST, deletedKey, DELETED, listKey, listOf, newCueId, placeIn, split } from './store.js';
import { idFrom, isStateKey, ownerOf } from '@studio/keyexpr';
import { formatTimeOfDay, isObj, same } from '@studio/util';
import { resolveLink, splitLink } from '@studio/link';
import { heldKey, holdOfKey, playbackKey } from '@studio/playback';
import { schemaEntries } from '@studio/schema-registry';
import { followAgents, isLive } from '@studio/agent-records';

/** How long a cue waits for a command action's reply before reporting it failed (and moving on). */
const COMMAND_TIMEOUT = 4000;
/** How long the GO command's own reply waits for the cue's actions: a caller reads what they wrote, but never waits out a silent extension. */
const REPLY_WAIT = 1000;
/** How late a planned cue may still fire (ms): later than that, the machine slept or the clock jumped. */
const PLANNED_LATE = 5000;
/** How often a planned cue that is far off is looked at again (ms): the show clock may have moved. */
const PLANNED_RECHECK = 60_000;
/** How long an extension's own show check may take (a machine asks its system for its displays). */
const CHECK_TIMEOUT = 10_000;

export async function activate({ bus, session, kv, config, log, warn, commands, params, playbacks, events, extension, createPresenter, files }) {
  // A file names the media each cue shows (`media`, see the format): it comes from the cue items' declarations, which
  // are read below; until then lists are written without it, and refreshed once they are known.
  let mediaItems = null;
  const store = await syncFiles({ kv, params, files, log, warn, withMedia: async (rec) => (mediaItems ? withMedia(rec, await mediaItems()) : rec) });
  // The pending auto-continue (one at a time): { list, cue, index, ms, followAt, done, clips, left, timer }. `clips`: the cues
  // whose length it waits for; `left`: what was left of the wait when one of them was paused, else null.
  let chain = null;
  const LEAD = Math.max(0, Math.min(1000, Number(config?.leadMs ?? 30) || 0));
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
    clearTimeout(chain?.timer);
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
  /** The `order` for a new cue at index `at` of a list's cues (in order), after its neighbours are numbered again when none fits. */
  const placeAt = async (listId, items, cue, at) => {
    const { order, moved } = placeIn(items, cue, at);
    for (const { id, order: n } of moved) await params.set(cueKey(listId, id), { ...cueValue(items.find((x) => x.id === id)), order: n });
    return order;
  };
  /** The index in `items` (a list's arranged cues) of a place `{ parent, before }`: a group's id or null, and the cue it is before (null: the end). */
  const spotIndex = (items, { parent = null, before = null } = {}) => {
    const i = before ? items.findIndex((x) => x.id === before) : -1;
    if (i >= 0) return i;
    if (parent) {
      const group = items.find((x) => x.id === parent);
      if (!group || !isGroup(group)) throw fail('not-found', `no group "${parent}"`);
      return items.indexOf(group) + 1 + subcuesOf(items, group).length;
    }
    return items.length;
  };
  /** The cue after `cue` among the cues it is with (its group's subcues, or the cues of the list). */
  const siblingAfter = (items, cue) => {
    const peers = items.filter((x) => (x.parent ?? null) === (cue.parent ?? null));
    const at = peers.findIndex((x) => x.id === cue.id);
    return at < 0 ? null : (peers[at + 1] ?? null);
  };
  const activeList = (live) => {
    const id = params.get('rundown/active') ?? live.list ?? null;
    if (typeof id !== 'string' || !id) throw fail('not-found', 'no rundown is selected (pick one in the Rundown panel)');
    return id;
  };

  const OWN = `${extension.id}/`; // a cue action on one of these keys is this extension's own write
  /** Whether changing a key is a request its owner answers: state of another extension, not a document or a message. */
  const requested = (key) => isStateKey(key) && !key.startsWith(OWN) && ownerOf(key) != null;
  /** How a cue comes in: by its own transition, its group's or its rundown's ({ style, duration } in seconds), or null: it cuts. */
  const wayOf = (list, item) => {
    const { transition, transitionDuration } = wayInto(item, groupOf(list.items ?? [], item), list);
    const duration = transitionDuration ?? DEFAULT_TRANSITION_SECONDS;
    return transition && transition !== 'cut' && duration > 0 ? { style: transition, duration } : null;
  };
  /**
   * Fire one cue: the actions of one owner in order (a song is loaded before its verse is taken), the owners at once,
   * at `due` (show ms) or as soon as they can all have it. An owner still busy with an earlier cue takes these after
   * it. A failed action is an event; the next action still fires. Returns { at, done }: when the cue starts, and a
   * promise, once every action is done or failed, of the addresses that failed (a Set).
   */
  const fire = (list, item, due = null) => {
    const lanes = new Map(); // owner → its actions, in the cue's order
    const holds = []; // the values it holds while it runs: one playback
    const way = wayOf(list, item);
    for (const raw of Array.isArray(item?.actions) ? item.actions : []) {
      const own = normalizeAction(raw);
      const address = typeof own?.key === 'string' ? own.key.trim() : '';
      if (!address) continue; // an action still being written in the cue editor
      if (own.op === 'hold') {
        holds.push({ action: own, address });
        continue;
      }
      const action = withTransition(own, way, itemsNow());
      const key = action.key.trim();
      const owner = actionOwner(key);
      if (!lanes.has(owner)) lanes.set(owner, []);
      lanes.get(owner).push({ action, key, address }); // `address`: the action as the cue has it, for what failed
    }
    const now = bus.now();
    // One owner needs no lead: its actions start when they arrive.
    const at = Math.max(due ?? now, now + (new Set([...lanes.keys(), ...holds.map((x) => actionOwner(x.address))]).size > 1 ? LEAD : 0));
    const failed = new Set();
    const playback = holds.length ? holdValues(list, item, holds, at, failed) : null;
    const done = [...lanes].map(([owner, actions]) => {
      const tail = Promise.resolve(busy.get(owner)).then(() => runLane(list, item, actions, at, failed));
      busy.set(owner, tail);
      return tail.then(() => {
        if (busy.get(owner) === tail) busy.delete(owner);
      });
    });
    return { at, playback, done: Promise.all([...done, playback?.written]).then(() => failed) };
  };
  /** A cue's playback: its name is one chunk, and neither id has a dot in it. */
  const playbackOf = (list, cue) => `${list}.${cue}`;
  /**
   * The values a cue holds, from `at` on; their owners fade to them. Returns `{ name, key, startedAt, written }`, or null when there
   * is none that can be held.
   */
  const holdValues = (list, item, holds, at, failed) => {
    const schemas = schemasNow();
    const then = [];
    for (const { action, address } of holds) {
      try {
        if (isUnchosen(address)) throw new Error(`nothing chosen for ${address.match(/\{[^/]*\}/)[0]}`);
        if (!holdOfKey(schemas, address)) throw new Error('its value cannot be held');
        then.push(typeof action.formula === 'string' ? { to: address, formula: action.formula } : { to: address, value: action.value ?? null });
      } catch (err) {
        failed.add(address);
        report(item, list, address, err);
      }
    }
    if (!then.length) return null;
    const name = playbackOf(list.id, item.id);
    const fadeIn = Math.max(0, Number(item.fadeIn) || 0);
    const startedAt = Math.round(at);
    const record = { ...(item.title && { name: item.title.slice(0, 120) }), band: 'cue', startedAt, fadeIn, fadeOut: Math.max(0, Number(item.fadeOut ?? fadeIn) || 0), then };
    const written = playbacks.start(name, record).catch((err) => {
      for (const { to } of then) failed.add(to);
      report(item, list, playbackKey(extension.id, name), err);
    });
    return { name, key: playbackKey(extension.id, name), startedAt, written };
  };
  const release = (name) => playbacks.release(name).catch((err) => warn(`${name}: ${err.message}`));
  const busy = new Map(); // owner → the end of its actions fired so far
  /** Until `at` on the show clock (a timer may fire early). */
  const reached = async (at) => {
    for (let ahead; (ahead = at - bus.now()) > 0; ) await new Promise((resolve) => setTimeout(resolve, ahead));
  };
  /**
   * One owner's actions of a cue, one after the other, from `at` on. A request goes out at once and its owner holds
   * it until then (`startAt`); what nobody answers (a message, a document, a key of our own) is held here. Never rejects: what fails goes to `failed`.
   */
  const runLane = async (list, item, actions, at, failed) => {
    for (const { action, key, address } of actions) {
      const ahead = at - bus.now();
      const startAt = ahead > 0 ? at : undefined;
      const when = () => (requested(key) ? { startAt } : undefined); // a document has no owner to hold it: `reached` did
      const op = action.op ?? opOf(key);
      const value = Object.hasOwn(action, 'value') ? action.value : undefined;
      try {
        if (isUnchosen(key)) throw new Error(`nothing chosen for ${key.match(/\{[^/]*\}/)[0]}`);
        if (!isValidAddress(key)) throw new Error(`invalid address "${key}"`);
        if (op === 'get') {
          if (key.startsWith(`${extension.id}/@command/`)) {
            await reached(at);
            // The engine's own commands (a cue that GOes on) queue behind this one: awaiting them would deadlock.
            bus.request(key, value ?? null, { timeout: COMMAND_TIMEOUT }).catch((err) => report(item, list, key, err));
          } else if (addressKind(key) !== 'command') {
            await reached(at); // only commands and set requests take a startAt
            await bus.request(key, value ?? null, { timeout: COMMAND_TIMEOUT });
          } else await bus.request(key, value ?? null, startAt ? { timeout: COMMAND_TIMEOUT + ahead, parameters: `startAt=${startAt}` } : { timeout: COMMAND_TIMEOUT });
        } else if (op === 'delete') {
          if (!requested(key)) await reached(at);
          if (!isStateKey(key)) await session().delete(key); // a delete sample on a stream key
          else if (key.startsWith(OWN)) await params.delete(key); // a rundown key: this extension's own write
          else await kv.delete(key, when()); // another owner's key: a request it answers
        } else if (isStateKey(key)) {
          const next = value === undefined ? null : value; // set (or a put of state)
          if (!requested(key)) await reached(at);
          await (key.startsWith(OWN) ? params.set(key, next) : kv.put(key, next, when()));
          // A set is for good: something that holds the key would otherwise take it along when it goes.
          if (heldValues.get(key)?.by) await kv.put(heldKey(key), { under: next }, { merge: true }).catch((err) => err.code !== 'not-found' && Promise.reject(err));
        } else {
          await reached(at);
          if (bus.publish(key, value) === false) throw new Error(`could not publish "${key}"`);
        }
      } catch (err) {
        failed.add(address);
        report(item, list, address, err);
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
  /** How long a cue waits before the next one fires (ms): `follow` its postWait, `end` its own length; else null. */
  const waitOf = (list, item) => {
    if (item?.continue === 'follow') return Math.round(Math.max(0, Number(item.postWait) || 0) * 1000);
    if (item?.continue !== 'end' || item.group === 'playlist') return null; // a playlist goes on when it is over (stepOn)
    const seconds = isGroup(item) ? Math.max(0, ...subcuesOf(list.items, item).map((x) => (x.enabled === false ? 0 : Number(x.duration) || 0))) : Number(item.duration);
    return seconds > 0 ? Math.round(seconds * 1000) : null;
  };

  /** Fire a cue and follow what it puts on air. `tracked` resolves once its places are known. */
  const fireCue = (list, item, due = null) => {
    const fired = fire(list, item, due);
    const tracked = cueItems()
      .then((items) => running.fired(list.id, item, items, fired.at, fired.done, fired.playback))
      .catch((err) => warn(`running cues: ${err.message}`));
    return { ...fired, tracked };
  };

  /**
   * Fire the cue at `index` and land the playhead on it at once; a cue that continues arms its successor and publishes when
   * it will fire. `due` is when the cue was due (a chain step's schedule), so a chain keeps time instead of adding each
   * step's firing delay; a GO or a take starts from now. A group starts as its mode says, with the playhead on the group,
   * or on its first subcue when GO steps through them. A subcue of a playlist is played there: the group goes on from it,
   * and the playhead stays where it is when the group was playing already. Returns what was fired ({ at, done }).
   */
  const take = (list, index, due = null) => {
    const item = list.items[index];
    const group = groupOf(list.items, item);
    if (group?.group === 'playlist') {
      const playing = groups.has(`${list.id}/${group.id}`);
      const fired = playSubcue(list, group, item, { due });
      if (!playing) land(list, group, fired, due);
      return fired;
    }
    const first = isGroup(item) ? subcueFrom(list.items, item, -1, 1, false) : null;
    if (first && item.group === 'step') return take(list, list.items.indexOf(first), due);
    const fired = first && item.group === 'playlist' ? playSubcue(list, item, first, { due }) : first ? fireAll(list, item, due) : fireCue(list, item, due);
    land(list, item, fired, due);
    return fired;
  };
  /** Every subcue of a group that is on, at once. */
  const fireAll = (list, group, due) => {
    const fired = subcuesOf(list.items, group).filter((x) => x.enabled !== false).map((x) => fireCue(list, x, due));
    return { at: Math.min(...fired.map((x) => x.at)), done: Promise.all(fired.map((x) => x.done)).then((sets) => new Set(sets.flatMap((x) => [...x]))) };
  };
  const land = (list, item, fired, due) => {
    const waitMs = waitOf(list, item);
    const index = list.items.indexOf(item);
    const follow = waitMs != null;
    // One instant for the record and the timer, so every station's sweep offsets from the same one.
    const followAt = follow ? (due ?? fired.at) + waitMs : 0;
    cancelChain(); // a new position ends any previous wait; this one update carries the new schedule
    p.update({ list: list.id, cue: item.id, index, followAt, followDuration: follow ? waitMs : 0 });
    if (!follow) return;
    const clips = item.continue === 'end' ? [item, ...subcuesOf(list.items, item)].map((x) => x.id) : [];
    chain = { list: list.id, cue: item.id, index, ms: waitMs, followAt, done: fired.done, clips, left: null, timer: null };
    armChain(chain);
  };
  const armChain = (mine) => {
    const { followAt } = mine;
    // The lead ahead, so the next cue's requests are with their owners when it is due.
    mine.timer = setTimeout(async () => {
      await mine.done; // an automatic continue waits for its cue to finish; only a GO goes past it
      serialized(() => chain === mine && mine.followAt === followAt && chainStep(mine.list, mine.cue, mine.index, followAt));
    }, Math.max(0, followAt - LEAD - bus.now()));
  };
  /** A cue that continues at its end does not end while its clip is paused, whoever paused it: the wait stands still too. */
  const checkChain = () => {
    if (!chain) return;
    const paused = chain.clips.some((id) => running.paused(chain.list, id));
    if (paused === (chain.left != null)) return;
    if (paused) {
      clearTimeout(chain.timer);
      Object.assign(chain, { left: Math.max(0, chain.followAt - bus.now()), followAt: 0 });
      return clearFollow();
    }
    Object.assign(chain, { left: null, followAt: bus.now() + chain.left });
    armChain(chain);
    p.update({ followAt: chain.followAt, followDuration: chain.ms });
  };

  // ── groups that play by themselves ──
  // "<list>/<group>" → { list, group, cue, index, at, ms, paused, pausedAt, had, done, timer }: the subcue it is at and its
  // place in the group, since when (moved on by every pause), its length (null: a clip nobody knows the length of yet) and
  // whether what it put on air was seen there. `restored`, after a restart: how it was, until it is decided how it goes on.
  const groups = new Map();
  const publishGroups = () => {
    const record = [...groups.values()].map(({ list, group, cue, at, ms, paused, pausedAt }) => ({
      list,
      group,
      cue,
      followAt: paused || ms == null ? 0 : at + ms,
      followDuration: ms ?? 0,
      ...(paused ? { paused, left: ms == null ? 0 : Math.max(0, at + ms - pausedAt) } : {}),
    }));
    if (!same(params.get('rundown/groups') ?? [], record)) params.set('rundown/groups', record).catch((err) => warn(`rundown/groups: ${err.message}`));
  };
  /** Set the time its next subcue is due, and tell the stations. */
  const arm = (g) => {
    clearTimeout(g.timer);
    if (!g.paused && g.ms != null) {
      g.timer = setTimeout(async () => {
        await g.done;
        serialized(() => groups.get(`${g.list}/${g.group}`) === g && !g.paused && stepOn(g));
      }, Math.min(2 ** 31 - 1, Math.max(0, g.at + g.ms - LEAD - bus.now())));
    }
    publishGroups();
  };
  const endGroup = (g) => {
    clearTimeout(g.timer);
    if (groups.get(`${g.list}/${g.group}`) === g) groups.delete(`${g.list}/${g.group}`);
    publishGroups();
  };
  /** Play a subcue in its group, `paused` when the group is: what the one before it still has on air goes off. */
  const playSubcue = (list, group, cue, { due = null, paused = false } = {}) => {
    const key = `${list.id}/${group.id}`;
    const before = groups.get(key);
    clearTimeout(before?.timer);
    const fired = fireCue(list, cue, due);
    const seconds = lengthIn(group, cue, mediaKindOfFile(mediaOf(cue, itemsNow())));
    const at = due ?? fired.at;
    const index = subcuesOf(list.items, group).indexOf(cue);
    const g = { list: list.id, group: group.id, cue: cue.id, index, at, ms: seconds == null ? null : Math.round(seconds * 1000), paused, pausedAt: at, had: false, done: fired.done, timer: null };
    groups.delete(key); // the group started last is the last in the record
    groups.set(key, g);
    arm(g);
    if (before && before.cue !== cue.id) fired.tracked.then(() => fireStops([before.cue], list.id));
    if (paused) fired.done.then(() => g.paused && groups.get(key) === g && pauseClips(g, true));
    return fired;
  };
  const pauseClips = ({ list, cue }, on) => {
    const actions = running.pauses(list, cue, on);
    return actions.length ? fire({ id: list }, { id: cue, actions }) : null;
  };
  /** The list and the group as they are now, and the subcue's place: edits of a playing group count from its next step on. */
  const whereIs = (g) => {
    const list = readList(g.list);
    const group = list?.items.find((x) => x.id === g.group && x.group === 'playlist') ?? null;
    return { list, group, index: group ? subcuesOf(list.items, group).findIndex((x) => x.id === g.cue) : -1 };
  };
  /** Its time is over: the next subcue, or, after the last one, the end of the group, and the cue after it if it goes on. */
  const stepOn = (g) => {
    const { list, group, index } = whereIs(g);
    if (!group) return endGroup(g);
    const late = bus.now() - (g.at + g.ms) > PLANNED_LATE; // the machine slept: go on from now, do not catch up
    const due = late ? null : g.at + g.ms;
    const next = subcueFrom(list.items, group, index >= 0 ? index : g.index - 1, 1);
    if (next?.id === g.cue && !running.clipOf(g.list, g.cue)) {
      g.at = due ?? bus.now(); // the only one, and it stands still: it stays
      return arm(g);
    }
    if (next) return playSubcue(list, group, next, { due });
    endGroup(g);
    if (group.continue !== 'end' || p.live.list !== g.list || p.live.cue !== g.group || (params.get('rundown/active') ?? g.list) !== g.list) return;
    const after = nextIndex(list, list.items.indexOf(group));
    if (after >= 0) take(list, after, due);
  };
  /**
   * A group from before a restart, once those who show its subcue answer again: it goes on when that is still on air (at
   * once when its time is over), stays paused when it was, and is over when something else is there.
   */
  const goOn = (g) => {
    const cue = readList(g.list)?.items.find((x) => x.id === g.cue);
    const owners = (cue?.actions ?? []).map((action) => actionOwner(addressOfAction(action))).filter((owner) => records.has(owner));
    if (!owners.every((owner) => [...services].some((token) => token.startsWith(`svc/${owner}/`)))) return;
    const holds = onAirOf(cue, itemsNow()).length ? running.holds(g.list, g.cue) : true; // what shows nothing cannot be gone
    if (holds == null) return;
    const { paused, followAt } = g.restored;
    g.restored = null;
    if (!holds) return endGroup(g);
    if (paused) return;
    g.paused = false;
    g.at = Math.max(followAt, bus.now()) - (g.ms ?? 0);
    arm(g);
  };
  /** What the subcues have on air changed: a clip's length is known now, or something else took a subcue's place. */
  const checkGroups = () => {
    for (const g of [...groups.values()]) {
      if (g.restored) {
        goOn(g);
        continue;
      }
      const clip = g.ms == null ? running.clipOf(g.list, g.cue) : 0;
      if (clip) {
        g.ms = Math.round(clip * 1000);
        arm(g);
      }
      const holds = running.holds(g.list, g.cue);
      if (holds) g.had = true;
      else if (holds === false && g.had) endGroup(g);
    }
  };
  /** The playing group a command is for: by its id or its subcue's, else the one started last. */
  const playingGroup = (id) => {
    const all = [...groups.values()];
    return (id ? all.find((g) => g.group === id || g.cue === id) : all.at(-1)) ?? null;
  };
  const stepBy = (delta) => (id) => {
    const g = playingGroup(id);
    if (!g) throw fail('not-found', 'no group is playing');
    const { list, group, index } = whereIs(g);
    if (!group) return endGroup(g);
    const next = subcueFrom(list.items, group, index >= 0 ? index : g.index - (delta > 0 ? 1 : 0), delta);
    return next ? playSubcue(list, group, next, { paused: g.paused }) : null;
  };
  /** NEXT: what came on last goes one step on. Content on its last step is passed over, so NEXT never takes anything off air. */
  const nextOnce = (id) => {
    const g = playingGroup(id);
    const content = running.steps(id ?? null);
    if (g && (id ? g.group === id || !content : !content || (content.cue !== g.cue && content.since < g.at))) return stepBy(1)(id);
    if (content) return fire({ id: content.list }, { id: content.cue, actions: [content.action] });
    if (!g) throw fail('not-found', 'nothing that runs has another step');
  };
  /**
   * Hold a playing group or a cue's clip, or let it go on. Told which (`paused`), it does only that; else it does the other
   * of the two, and starts a cue that has nothing to hold.
   */
  const playPauseOnce = (asked) => {
    const { cue: id, paused } = isObj(asked) ? asked : { cue: asked };
    const g = playingGroup(id);
    if (!g && id) {
      const list = activeList(p.live);
      const now = running.paused(list, id);
      if (now == null) return paused == null ? takeCue(id) : null; // over meanwhile: a pause never puts it on air again
      return paused === now ? null : pauseClips({ list, cue: id }, !now);
    }
    if (!g) throw fail('not-found', 'no group is playing');
    g.restored = null; // the operator decides
    if (paused === g.paused) return null;
    const now = bus.now();
    if (g.paused) g.at += now - g.pausedAt;
    g.paused = !g.paused;
    g.pausedAt = now;
    arm(g);
    return pauseClips(g, g.paused);
  };

  /** Auto-continue: when the cue's wait is over, fire the next enabled cue of the same list. A manual command cancels. */
  async function chainStep(listId, cueId, index, due) {
    chain = null;
    const active = params.get('rundown/active');
    if (active != null && active !== listId) return clearFollow(); // switched rundowns mid-chain: stop
    const list = readList(listId);
    if (!list) return clearFollow(); // deleted mid-chain
    const items = list.items;
    let cur = items.findIndex((x) => x?.id === cueId);
    if (cur < 0) cur = Math.min(items.length - 1, Math.max(-1, index)); // the cue was deleted while waiting
    const next = nextIndex(list, cur);
    if (next < 0) return clearFollow(); // the chain ended: nothing is pending any more
    take(list, next, due);
  }

  // ── planned cues ──
  let plan = null; // the planned cue the timer is set for: { list, cue, at }
  let planTimer = null;
  const NEVER = { at: -Infinity, ids: new Set() };
  let lastDue = NEVER; // the last planned instant and its cues: several may share it
  /** Point the timer at the next planned cue: after every change of the playhead, the list, its cues or the hold. */
  const replan = () => {
    clearTimeout(planTimer);
    planTimer = plan = null;
    if (!p) return;
    const now = bus.now();
    if (params.get('rundown/hold') === true) lastDue = NEVER;
    const list = params.get('rundown/hold') === true ? null : readList(params.get('rundown/active') ?? p.live.list);
    if (list) {
      const cur = p.live.list === list.id ? at(list.items, p.live) : -1;
      const { at: moment, ids } = lastDue;
      // The other cues of the moment that has just fired, then what is still to come.
      const together = now - moment < PLANNED_LATE ? nextPlanned(list, { cur, from: moment, done: (cue) => cue.at !== moment || ids.has(cue.id) }) : null;
      const next = together ?? nextPlanned(list, { cur, from: now, done: (cue) => cue.at === moment });
      if (next) plan = { list: list.id, cue: next.id, at: next.at };
    }
    if (!same(params.get('rundown/planned') ?? null, plan)) params.set('rundown/planned', plan).catch((err) => warn(`rundown/planned: ${err.message}`));
    if (plan) planTimer = setTimeout(plannedDue, Math.min(PLANNED_RECHECK, Math.max(0, plan.at - LEAD - bus.now())), plan);
  };
  const plannedDue = (due) => {
    if (bus.now() < due.at - LEAD) return replan();
    serialized(() => {
      if (!same(plan, due)) return; // edited, held or passed while it waited its turn
      const list = readList(due.list);
      const index = list?.items.findIndex((x) => x?.id === due.cue) ?? -1;
      if (index < 0) return replan();
      const cue = list.items[index];
      if (due.at > lastDue.at) lastDue = { at: due.at, ids: new Set() };
      lastDue.ids.add(due.cue);
      if (bus.now() - due.at > PLANNED_LATE) {
        events.warn('error', `${cue.title || cue.id}: its planned time ${formatTimeOfDay(cue.plannedTime)} went by`, { code: 'planned-missed', data: { list: due.list, cue: due.cue } });
        return replan();
      }
      take(list, index, due.at); // moves the playhead, and so plans the next one
    }).catch((err) => warn(`planned cue: ${err.message}`));
  };

  const goOnce = () =>
    cancelThen(async () => {
      const listId = activeList(p.live);
      const list = readList(listId);
      if (!list) throw fail('not-found', `rundown "${listId}" not found`);
      const items = list.items;
      const cur = p.live.list === listId ? at(items, p.live) : -1; // a switched list starts from the top
      const next = nextIndex(list, cur);
      if (next < 0) return clearFollow(); // at the end: GO does nothing (a looping list starts again)
      return take(list, next);
    });

  const backOnce = () =>
    cancelThen(async () => {
      const listId = activeList(p.live);
      const list = readList(listId);
      if (!list) throw fail('not-found', `rundown "${listId}" not found`);
      const items = list.items;
      const cur = p.live.list === listId ? at(items, p.live) : -1;
      const prev = seek(items, cur, -1);
      p.update({ list: listId, cue: prev >= 0 ? items[prev].id : null, index: prev, followAt: 0, followDuration: 0 });
    });

  const takeCue = (id) => {
    const listId = activeList(p.live);
    const list = readList(listId);
    const cue = list?.items.find((x) => x?.id === id);
    const fireIt = async () => {
      if (!list) throw fail('not-found', `rundown "${listId}" not found`);
      if (!cue) throw fail('not-found', `unknown cue "${id}"`);
      return take(list, list.items.indexOf(cue)); // an explicit take fires even a disabled cue
    };
    // Another picture in a group that plays beside the show is no step of the show.
    return cue?.parent && groups.has(`${listId}/${cue.parent}`) ? fireIt() : cancelThen(fireIt);
  };

  /** Fire what takes running cues (every one without `ids`) off air. */
  const fireStops = (ids, inList = null) =>
    running
      .stops(ids)
      .filter(({ list }) => !inList || list === inList)
      .map(({ list, cue, actions, playback }) => (playback && release(playback), { list, cue, actions }))
      .map(({ list, cue, actions }) => fire({ id: list }, { ...readList(list)?.items.find((x) => x.id === cue), id: cue, actions }).done);
  /**
   * Take a running cue off air (every one without an id), and with it the automatic continue it was waiting for. A group
   * goes with everything in it, and ends when the subcue it is at is stopped.
   */
  const stopOnce = (id) => {
    const ids = id == null ? null : [id, ...listIds().flatMap((list) => (readList(list)?.items ?? []).filter((x) => x.parent === id).map((x) => x.id))];
    if (!ids || ids.includes(p.live.cue)) {
      cancelChain();
      clearFollow();
    }
    for (const g of [...groups.values()]) {
      if (ids && g.group !== id && g.cue !== id) continue;
      ids?.push(g.cue); // also one removed from the list since
      endGroup(g);
    }
    return { done: Promise.all(fireStops(ids)) };
  };

  function resetOnce() {
    cancelChain();
    p.update({ cue: null, index: -1, followAt: 0, followDuration: 0 });
  }

  const running = createRunning({
    watch: (key, fn) => kv.watch(key, fn),
    now: () => bus.now(),
    publish: (record) => params.set('rundown/running', record).catch((err) => warn(`rundown/running: ${err.message}`)),
    changed() {
      checkGroups();
      checkChain();
    },
    lost(list, cue) {
      for (const g of groups.values()) if (g.list === list && g.cue === cue) g.had = true; // it had its place, however shortly
    },
    release,
  });
  // The playhead is the only output of its own; there is nothing to blank.
  p = await createPresenter({ id: 'rundown', idle: { cue: null, index: -1, followAt: 0, followDuration: 0 }, blank: false, onUpdate: () => replan() });
  clearFollow(); // chains are not resumed after a restart: a restored schedule is stale history

  // rundown/cue: a write fires that cue. The value replayed at start is history, not a request.
  const onCue = async (id, { initial }) => {
    if (initial || id == null || id === '') return;
    await serialized(() => takeCue(String(id)));
  };
  params.on('rundown/cue', onCue, {
    check(id) {
      if (id == null || id === '' || readList(activeList(p.live))?.items.some((x) => x?.id === String(id))) return;
      throw fail('invalid', `unknown cue "${id}"`);
    },
  });

  let replayed = null; // the startup replay brings every cue: one look at the end of it
  const replanOn = (_value, { initial }) => {
    if (!initial) return replan();
    clearTimeout(replayed);
    replayed = setTimeout(replan, 50);
  };
  for (const pattern of ['rundown/active', 'rundown/hold', `${LIST}*`, CUES]) params.on(pattern, replanOn);

  // A list deleted takes its cues along; a client's cue for a list that does not exist is refused.
  // The deletion is remembered (a list made again under that id forgets it), so an older file of the list, on this
  // machine or a standby's, does not bring it back.
  params.on(`${LIST}*`, async (_value, { key, deleted, initial, updated }) => {
    if (initial) return;
    const gone = deletedKey(listOf(key));
    if (deleted) await params.set(gone, updated);
    else if (params.get(gone) !== undefined) await params.delete(gone);
    if (!deleted) return;
    for (const [cue] of params.entries(cuePrefix(listOf(key)))) params.delete(cue).catch((err) => warn(`${cue}: ${err.message}`));
  });
  // A group deleted takes its subcues along; groups are one level deep.
  params.on(CUES, (value, { key, deleted, initial, own }) => {
    if (initial || own) return;
    const { list, cue } = cueOf(key) ?? {};
    if (deleted) {
      for (const [sub, { parent } = {}] of params.entries(cuePrefix(list))) if (parent === cue) params.delete(sub).catch((err) => warn(`${sub}: ${err.message}`));
      return;
    }
    if (!list || !isObj(params.get(listKey(list)))) throw fail('not-found', `no rundown "${list}"`);
    if (value?.parent && (value.group || value.parent === cue || params.get(cueKey(list, value.parent))?.parent)) throw fail('invalid', 'a group cannot be in another group');
  });

  const answered = async (fn) => {
    const fired = await serialized(fn);
    let timer;
    await Promise.race([fired?.done, new Promise((resolve) => (timer = setTimeout(resolve, REPLY_WAIT)))]);
    clearTimeout(timer);
  };
  const run = { go: () => answered(goOnce), stop: (id) => answered(() => stopOnce(typeof id === 'string' && id ? id : null)), back: () => serialized(backOnce), next: (id) => answered(() => nextOnce(id)), prev: (id) => answered(() => stepBy(-1)(id)), playPause: (id) => answered(() => playPauseOnce(id)), reset: () => serialized(resetOnce), hold: (value) => params.set('rundown/hold', typeof value === 'boolean' ? value : params.get('rundown/hold') !== true) };
  await commands.registerAll(run); // keys: the manifest's "commands"

  // rundown/@continue: the content a cue put on air has run out (a Bible passage's last page, and NEXT). The show
  // goes on only when the last cue fired, or one still running, wrote it: a passage the operator took by hand never
  // moves the playhead.
  const sameText = (a, b) => String(a ?? '').trim() === String(b ?? '').trim();
  bus.serve('rundown/@continue', async ({ address: asked, value } = {}) => {
    const address = normalizeAddress(asked); // a dotted address from before the slash keys
    const list = readList(p.live.list);
    const listId = activeList(p.live);
    if (!list || !address || p.live.list !== listId) return { advanced: false };
    const wrote = (item) =>
      item?.actions?.some((a) => {
        const n = normalizeAction(a);
        return sameText(n?.key, address) && (value === undefined || sameText(n?.value, value));
      });
    // Content of a group that plays by itself: the group goes on, not the show.
    const g = [...groups.values()].findLast((x) => x.list === listId && wrote(list.items.find((item) => item.id === x.cue)));
    if (g) {
      await serialized(() => stepBy(1)(g.group));
      return { advanced: playingGroup(g.group) !== g };
    }
    const on = running.of(listId);
    if (!wrote(list.items[at(list.items, p.live)]) && !list.items.some((item) => on.includes(item.id) && wrote(item))) return { advanced: false };
    const before = p.live.cue;
    await serialized(goOnce);
    return { advanced: p.live.cue !== before }; // the last cue of the list has nothing to go on to
  });

  // rundown/@add: a cue offered by another panel, added with no Rundown panel open. Cue items come from the enabled
  // extensions' manifests (the catalog, as stations read them) and their channels (for `{channel}`).
  const statuses = kv.map('ext/*/*'); // <id>/<agent> → that agent's status record (enabled)
  const agents = followAgents((pattern, fn) => bus.alive(pattern, fn)); // only the live agents' records count
  const records = kv.map('catalog/*'); // ext id → catalog/<id>
  const channels = kv.map('channel/**'); // <ext>/<id> → record
  const services = new Set(); // svc/<ext>/<zid>: the backends that answer
  const heldValues = kv.map('held/**'); // the keys whose value is held now
  const watched = [
    heldValues,
    statuses,
    records,
    channels,
    bus.alive('svc/*/*', (token, up) => {
      if (up) services.add(token);
      else services.delete(token);
      if ([...groups.values()].some((g) => g.restored)) checkGroups();
    }),
    agents,
  ];
  // Disabled when the live agents that run it all say so (config/ext/<id> is the show's, so they agree).
  const disabled = (extension) => {
    const recs = [...statuses].filter(([key, rec]) => key.startsWith(`${extension}/`) && isLive(rec, agents.zids)).map(([, rec]) => rec);
    return recs.length > 0 && recs.every((rec) => rec?.enabled === false);
  };
  /** What the running extensions declare of their keys. */
  let declared = { manifests: [], entries: [] };
  const schemasNow = () => {
    const manifests = [...records].filter(([id]) => !disabled(id)).map(([id, rec]) => [id, rec.manifest]);
    if (manifests.length !== declared.manifests.length || manifests.some(([, m], i) => m !== declared.manifests[i][1])) declared = { manifests, entries: schemaEntries(manifests.map(([id, m]) => ({ ...m, id }))) };
    return declared.entries;
  };
  const itemsNow = () => {
    const entries = [];
    for (const [extension, rec] of records) {
      if (disabled(extension)) continue;
      const point = rec.manifest?.contributes?.['rundown.cue'];
      if (isObj(point)) for (const [id, entry] of Object.entries(point)) if (isObj(entry)) entries.push({ ...entry, extension, id });
    }
    return cueItemsFrom(entries, { channelOf: (ext) => firstChannel(channels, ext) });
  };
  const cueItems = async () => {
    await Promise.all(watched.map((w) => w.ready));
    return itemsNow();
  };
  mediaItems = cueItems;
  store.refresh(); // the lists written before the declarations were known get their media now
  // A payload's own cue fields (a playlist item's length and "at its end"), checked like the manifest declares them.
  const toMs = (seconds) => Math.max(0, Math.round(seconds * 1000) / 1000); // seconds, to the millisecond
  const extrasOf = (payload) => {
    const out = {};
    if (CONTINUES.includes(payload?.continue)) out.continue = payload.continue;
    for (const k of ['postWait', 'transitionDuration', 'fadeIn', 'fadeOut']) {
      const n = Number(payload?.[k]);
      if (Number.isFinite(n) && payload[k] !== '' && payload[k] != null) out[k] = toMs(n);
    }
    const duration = Number(payload?.duration);
    if (duration > 0) out.duration = Math.round(duration * 1000) / 1000;
    if (typeof payload?.transition === 'string' && payload.transition && TRANSITIONS.includes(payload.transition)) out.transition = payload.transition;
    if (isPlannedTime(payload?.plannedTime)) out.plannedTime = payload.plannedTime;
    if (payload?.enabled === false) out.enabled = false;
    return out;
  };
  const buildCue = (payload, items, taken) => {
    const built = cueFromDrop(payload, { items, channelOf: (ext) => firstChannel(channels, ext) });
    return built ? { id: newCueId(taken), ...built, ...extrasOf(payload) } : null;
  };

  // rundown/@check: a cue the operator disabled is not asked about, GO passes it.
  const NOT_UP = new Set(['starting', 'restarting', 'crashed', 'stopped']);
  /** What is wrong whatever the cues say → [{ extension (who reports it), code, … }]. */
  const checkShow = async () => {
    const running = [...statuses].filter(([, rec]) => isLive(rec, agents.zids) && rec.enabled !== false).map(([key, rec]) => ({ id: key.split('/')[0], agent: key.split('/')[1], status: rec.status }));
    const down = running.filter((r) => NOT_UP.has(r.status)).map((r) => ({ extension: extension.id, code: 'not-running', about: r.id, machine: r.agent }));
    const asked = running.filter((r) => r.status === 'running').flatMap(({ id, agent }) => Object.values(records.get(id)?.manifest?.contributes?.['rundown.check'] ?? {}).map((entry) => ({ id, agent, request: entry?.request })));
    // An endpoint without `{agent}` is the show's, whichever agents run its extension: one question.
    const keys = new Map(asked.filter((a) => typeof a.request === 'string').map((a) => [a.request.replaceAll('{agent}', a.agent), a]));
    const answers = [...keys].map(([key, { id, agent }]) =>
      bus.request(key, null, { timeout: CHECK_TIMEOUT }).then(
        (found) => (Array.isArray(found) ? found : []).map((problem) => ({ ...problem, extension: id })),
        (err) => [{ extension: extension.id, code: 'no-answer', about: id, machine: agent, message: err.message }],
      ),
    );
    return [...down, ...(await Promise.all(answers)).flat()];
  };
  const declares = (command) => {
    const cut = command.indexOf('.');
    return Object.hasOwn(records.get(command.slice(0, cut))?.manifest?.commands ?? {}, command.slice(cut + 1));
  };
  bus.serve('rundown/@check', async (arg) => {
    const items = await cueItems();
    const id = typeof arg?.list === 'string' && arg.list ? arg.list : activeList(p.live);
    const list = readList(id);
    if (!list) throw fail('not-found', `no rundown "${id}"`);
    const enabled = list.items.filter((cue) => cue && !isGroup(cue) && isOn(list.items, cue));
    const schemas = schemasNow();
    const [found, show] = await Promise.all([checkCues(enabled, { items, request: bus.request, hub: process.env.STUDIO_HTTP_URL, declares, canHold: (key) => !!holdOfKey(schemas, key) }), checkShow()]);
    return { list: id, checked: enabled.length, cues: found, show };
  });

  // List edits from here queue among themselves (not behind a firing cue's commands). They begin after the replay: before it there
  // seem to be no lists, and a new one would get the id of a saved one.
  let openEdits;
  let edits = new Promise((resolve) => (openEdits = resolve));
  const queued = (fn) => {
    const next = edits.then(fn);
    edits = next.catch(() => {});
    return next;
  };
  /** The list a panel's edit names (or the active show rundown) and its cues as they are now. */
  const editList = (list) => {
    const id = typeof list === 'string' && list ? list : activeList(p.live);
    const rec = readList(id);
    if (!rec) throw fail('not-found', `no rundown "${id}"`);
    return { id, rec };
  };
  const cueOfList = (rec, id, listId) => {
    const cue = rec.items.find((x) => x.id === id);
    if (!cue) throw fail('not-found', `no cue "${id}" in "${listId}"`);
    return cue;
  };
  /** A list as it is stored: its own fields, and its cues as [id, value], in the order in which they were written. */
  const stored = (id) => ({ list: params.get(listKey(id)), cues: params.entries(cuePrefix(id)).map(([key, value]) => [cueOf(key).cue, value]) });
  const sameStored = (a, b) => isObj(b) && Array.isArray(b.cues) && same(a.list, b.list) && same(Object.fromEntries(a.cues), Object.fromEntries(b.cues));
  bus.serve('rundown/@create', async ({ name, cues = [], loop, transition, transitionDuration, undoTitle } = {}) => {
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
      if (typeof transition === 'string' && transition && TRANSITIONS.includes(transition)) rec.transition = transition;
      const transitionSeconds = Number(transitionDuration);
      if (Number.isFinite(transitionSeconds) && transitionDuration !== '' && transitionDuration != null) rec.transitionDuration = toMs(transitionSeconds);
      const back = params.get('rundown/active') ?? '';
      await store.save(rec); // the file now, not after the debounce: the caller may play it at once
      const called = typeof undoTitle === 'string' && undoTitle ? undoTitle : title;
      return {
        id,
        name: title,
        url: files.url(`${id}.rundown.json`),
        n: list.length,
        undo: { request: 'rundown/@delete', data: { id, expect: stored(id), back, undoTitle: called }, title: called, unused: listKey(id) },
      };
    });
  });
  bus.serve('rundown/@add', async (payload = {}) => {
    const cueItemList = await cueItems();
    const built = cueFromDrop(payload, { items: cueItemList, channelOf: (ext) => firstChannel(channels, ext) });
    if (!built) throw fail('invalid', `nothing to add: "${payload?.item ?? ''}" is no cue item (is its extension running?)`);
    const add = async () => {
      const listId = typeof payload.list === 'string' && payload.list ? payload.list : activeList(p.live);
      const rec = readList(listId);
      if (!rec) throw fail('not-found', `no rundown "${listId}" (create one in the Rundown panel)`);
      const group = payload.parent ? rec.items.find((x) => x.id === payload.parent && isGroup(x)) : null;
      if (payload.parent && !group) throw fail('not-found', `no group "${payload.parent}" in "${listId}"`);
      const cue = { id: newCueId(rec.items), ...built, ...extrasOf(payload), ...(group ? { parent: group.id } : {}) };
      const room = group ? subcuesOf(rec.items, group).length : rec.items.length;
      const at = typeof payload.before === 'string' && payload.before
        ? spotIndex(rec.items, { parent: group?.id ?? null, before: payload.before })
        : (group ? rec.items.indexOf(group) + 1 : 0) + (Number.isInteger(payload.at) && payload.at >= 0 ? Math.min(payload.at, room) : room);
      const key = cueKey(listId, cue.id);
      const stored = { ...cueValue(cue), order: await placeAt(listId, rec.items, cue, at) };
      await params.set(key, stored);
      const undoTitle = typeof payload.undoTitle === 'string' && payload.undoTitle ? payload.undoTitle : (built.title || cue.id);
      return {
        id: cue.id,
        key,
        list: listId,
        rundown: rec.name ?? listId,
        title: built.title ?? '',
        undo: { request: 'rundown/@cue-remove', data: { list: listId, cue: cue.id, guard: 'empty', expect: { [cue.id]: stored }, undoTitle }, title: undoTitle },
      };
    };
    return queued(add);
  });

  // The panel's list edits: the owner places cues (ids, order, groups) and removes them, so a panel only renders KV.
  bus.serve('rundown/@cue-add', async (arg = {}) => queued(async () => {
    const { id: listId, rec } = editList(arg.list);
    const cue = isObj(arg.cue) ? { ...arg.cue } : {};
    delete cue.id;
    delete cue.order;
    delete cue.media;
    const parent = typeof arg.parent === 'string' && arg.parent ? arg.parent : (typeof cue.parent === 'string' && cue.parent ? cue.parent : null);
    if (parent) {
      const group = rec.items.find((x) => x.id === parent);
      if (!group || !isGroup(group)) throw fail('not-found', `no group "${parent}" in "${listId}"`);
      cue.parent = parent;
    } else delete cue.parent;
    if (cue.group && cue.parent) throw fail('invalid', 'a group cannot be in another group');
    const id = newCueId(rec.items);
    const item = { id, ...cue };
    const at = spotIndex(rec.items, { parent, before: typeof arg.before === 'string' && arg.before ? arg.before : null });
    const order = await placeAt(listId, rec.items, item, at);
    const stored = { ...cueValue(item), order };
    await params.set(cueKey(listId, id), stored);
    const undoTitle = typeof arg.undoTitle === 'string' && arg.undoTitle ? arg.undoTitle : (typeof cue.title === 'string' && cue.title ? cue.title : id);
    return {
      id,
      key: cueKey(listId, id),
      list: listId,
      title: typeof cue.title === 'string' ? cue.title : '',
      undo: { request: 'rundown/@cue-remove', data: { list: listId, cue: id, guard: 'empty', expect: { [id]: stored }, undoTitle }, title: undoTitle },
    };
  }));
  /** Where a cue is: what a move changes of it, and what the undo of one puts back. The rest may be somebody else's edit. */
  const placeOf = ({ order, parent }) => ({ order: order ?? null, parent: parent ?? null });
  // Takes a move back (or does it again): the places of the cues it moved, `cue` and those numbered again. Refused when one of them
  // was moved since; one that is gone is left out.
  bus.serve('rundown/@cue-place', async ({ list, cue, places, expect, undoTitle } = {}) => queued(async () => {
    const { id: listId, rec } = editList(list);
    const isPlaces = (x) => Array.isArray(x) && x.length > 0 && x.every((e) => Array.isArray(e) && isCueId(e[0]) && isObj(e[1]));
    if (!isPlaces(places) || !isPlaces(expect)) throw fail('invalid', 'no places to put the cues in');
    const moved = cueOfList(rec, cue, listId);
    const now = (id) => params.get(cueKey(listId, id));
    const left = expect.filter(([id]) => now(id) !== undefined);
    for (const [id, place] of left) if (!same(placeOf(now(id)), placeOf(place))) throw fail('busy', `cue "${id}" was moved since`);
    const back = places.filter(([id]) => now(id) !== undefined);
    for (const [id, { parent }] of back) {
      if (parent && !(isGroup(now(parent) ?? {}) && !isGroup(now(id)))) throw fail('busy', `the group of cue "${id}" is gone`);
    }
    for (const [id, place] of back) {
      const { order, parent, ...rest } = now(id);
      await params.set(cueKey(listId, id), { ...rest, ...(Number.isFinite(place.order) ? { order: place.order } : {}), ...(place.parent ? { parent: place.parent } : {}) });
    }
    const title = typeof undoTitle === 'string' && undoTitle ? undoTitle : moved.title || moved.id;
    return { id: moved.id, list: listId, undo: { request: 'rundown/@cue-place', data: { list: listId, cue: moved.id, places: left, expect: back, undoTitle: title }, title } };
  }));
  bus.serve('rundown/@cue-move', async (arg = {}) => queued(async () => {
    const { id: listId, rec } = editList(arg.list);
    const cue = cueOfList(rec, arg.cue, listId);
    const was = new Map(rec.items.map((x) => [x.id, placeOf(x)]));
    let target;
    if (Number.isInteger(arg.delta)) {
      const all = rec.items.filter((x) => (x.parent ?? null) === (cue.parent ?? null));
      const i = all.indexOf(cue) + arg.delta;
      if (i >= 0 && i < all.length) target = { parent: cue.parent ?? null, before: (arg.delta < 0 ? all[i] : all[i + 1])?.id ?? null };
      else {
        const group = groupOf(rec.items, cue);
        if (!group) return { id: cue.id, list: listId, moved: false };
        target = { parent: null, before: (arg.delta < 0 ? group : siblingAfter(rec.items, group))?.id ?? null };
      }
    } else {
      target = {
        parent: typeof arg.parent === 'string' && arg.parent ? arg.parent : null,
        before: typeof arg.before === 'string' && arg.before ? arg.before : null,
      };
      if (target.before === cue.id) target.before = siblingAfter(rec.items, cue)?.id ?? null;
      if (target.parent === (cue.parent ?? null) && target.before === (siblingAfter(rec.items, cue)?.id ?? null)) return { id: cue.id, list: listId, moved: false };
    }
    if (target.parent) {
      const group = rec.items.find((x) => x.id === target.parent);
      if (!group || !isGroup(group)) throw fail('not-found', `no group "${target.parent}" in "${listId}"`);
      if (isGroup(cue)) throw fail('invalid', 'a group cannot be in another group');
    }
    const block = new Set([cue.id, ...subcuesOf(rec.items, cue).map((x) => x.id)]);
    const others = rec.items.filter((x) => !block.has(x.id));
    const at = spotIndex(others, target);
    const next = { ...cue, ...(target.parent ? { parent: target.parent } : {}) };
    if (!target.parent) delete next.parent;
    const { order, moved } = placeIn(others, next, at);
    for (const m of moved) await params.set(cueKey(listId, m.id), { ...cueValue(others.find((x) => x.id === m.id)), order: m.order });
    await params.set(cueKey(listId, cue.id), { ...cueValue(next), order });
    const now = readList(listId)?.items ?? [];
    const after = now.filter((x) => (x.parent ?? null) === (next.parent ?? null));
    const at2 = after.findIndex((x) => x.id === cue.id);
    const changed = now.filter((x) => was.has(x.id) && !same(was.get(x.id), placeOf(x)));
    const title = typeof arg.undoTitle === 'string' && arg.undoTitle ? arg.undoTitle : cue.title || cue.id;
    const undo = changed.length ? { request: 'rundown/@cue-place', data: { list: listId, cue: cue.id, places: changed.map((x) => [x.id, was.get(x.id)]), expect: changed.map((x) => [x.id, placeOf(x)]), undoTitle: title }, title } : null;
    return { id: cue.id, list: listId, order, moved: true, n: at2 + 1, total: after.length, ...(undo ? { undo } : {}) };
  }));
  bus.serve('rundown/@cue-remove', async ({ list, cue, undoTitle, guard, expect } = {}) => queued(async () => {
    const { id: listId, rec } = editList(list);
    const found = cueOfList(rec, cue, listId);
    const subs = subcuesOf(rec.items, found);
    if (guard === 'empty' && subs.length) throw fail('busy', `cue "${found.id}" has subcues now`);
    if (isObj(expect)) {
      for (const [id, value] of Object.entries(expect)) {
        const item = id === found.id ? found : rec.items.find((x) => x.id === id);
        if (!item || !same(cueValue(item), value)) throw fail('busy', `cue "${id}" changed since`);
      }
    }
    const records = [[found.id, cueValue(found)], ...subs.map((sub) => [sub.id, cueValue(sub)])];
    for (const sub of subs) await params.delete(cueKey(listId, sub.id));
    await params.delete(cueKey(listId, found.id));
    const title = typeof undoTitle === 'string' && undoTitle ? undoTitle : found.title || found.id;
    return {
      id: found.id,
      list: listId,
      undo: { request: 'rundown/@cue-restore', data: { list: listId, records, undoTitle: title }, title },
    };
  }));
  bus.serve('rundown/@cue-restore', async ({ list, records, undoTitle } = {}) => queued(async () => {
    const { id: listId, rec } = editList(list);
    if (!Array.isArray(records) || !records.length) throw fail('invalid', 'no cues to restore');
    if (!records.every((entry) => Array.isArray(entry) && entry.length === 2 && isCueId(entry[0]))) throw fail('invalid', 'not a cue record to restore');
    const seen = new Set();
    for (const [id, value] of records) {
      if (seen.has(id) || rec.items.some((x) => x.id === id)) throw fail('exists', 'the cues are no longer as they were left');
      if (!isObj(value)) throw fail('invalid', `cue "${id}": not a cue record`);
      seen.add(id);
    }
    for (const [id, value] of records) await params.set(cueKey(listId, id), value);
    const [topId] = records[0];
    const title = typeof undoTitle === 'string' && undoTitle ? undoTitle : topId;
    return {
      id: topId,
      list: listId,
      undo: { request: 'rundown/@cue-remove', data: { list: listId, cue: topId, expect: Object.fromEntries(records), undoTitle: title }, title },
    };
  }));
  bus.serve('rundown/@cue-duplicate', async ({ list, cue, title, undoTitle } = {}) => queued(async () => {
    const { id: listId, rec } = editList(list);
    const source = cueOfList(rec, cue, listId);
    const subs = subcuesOf(rec.items, source);
    const taken = rec.items.map((x) => x.id);
    const copyId = newCueId(taken);
    taken.push(copyId);
    const { order: _order, plannedTime: _planned, parent: _parent, ...whole } = cueValue(source);
    // A plain cue copies its actions; a group or subcue copies its fields too (its parent is set below).
    const copy = source.parent || isGroup(source) ? whole : { actions: whole.actions ?? [] };
    if (typeof title === 'string' && title) copy.title = title;
    const after = siblingAfter(rec.items, source);
    const at = spotIndex(rec.items, { parent: source.parent ?? null, before: after?.id ?? null });
    const order = await placeAt(listId, rec.items, { id: copyId, ...copy, ...(source.parent ? { parent: source.parent } : {}) }, at);
    const copyStored = { ...copy, ...(source.parent ? { parent: source.parent } : {}), order };
    await params.set(cueKey(listId, copyId), copyStored);
    const expect = { [copyId]: copyStored };
    let n = 0;
    for (const sub of subs) {
      const subId = newCueId(taken);
      taken.push(subId);
      const { order: _o, plannedTime: _p, parent: _parent2, ...subValue } = cueValue(sub);
      // Subcues keep their title: an untitled one stays derived from its content.
      const value = { ...subValue, parent: copyId, order: ++n };
      await params.set(cueKey(listId, subId), value);
      expect[subId] = value;
    }
    const label = typeof undoTitle === 'string' && undoTitle ? undoTitle : (copy.title || copyId);
    return {
      id: copyId,
      list: listId,
      undo: { request: 'rundown/@cue-remove', data: { list: listId, cue: copyId, expect, undoTitle: label }, title: label },
    };
  }));

  // A stored file renamed anywhere (in the Library, a rundown file renamed through the hub): every cue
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

  // rundown/@delete: remove a list (and its file). The show's active rundown is refused: pick another one first. As the undo of a
  // creation it says how it left the list (`expect`), and which one was active before (`back`): that one is again, unless a cue of
  // the new one was fired.
  bus.serve('rundown/@delete', ({ id, expect, back, undoTitle } = {}) =>
    queued(async () => {
      if (typeof id !== 'string' || !ID_RE.test(id)) throw fail('invalid', 'not a rundown id');
      const active = (params.get('rundown/active') ?? p.live.list) === id;
      if (active && (typeof back !== 'string' || p.live.list === id)) throw fail('busy', `"${id}" is the show's rundown; pick another one first`);
      if (!params.get(listKey(id))) throw fail('not-found', `no rundown "${id}"`);
      const now = stored(id);
      if (expect !== undefined && !sameStored(now, expect)) throw fail('busy', `"${id}" changed since`);
      if (active) await params.set('rundown/active', params.get(listKey(back)) ? back : '');
      await params.delete(listKey(id)); // its cues go with it (the handler above)
      const title = typeof undoTitle === 'string' && undoTitle ? undoTitle : now.list.name || id;
      return { id, undo: { request: 'rundown/@restore', data: { id, ...now, undoTitle: title }, title } };
    }),
  );
  // rundown/@restore: a deleted list again, with its cues. It does not become the active one.
  bus.serve('rundown/@restore', ({ id, list, cues = [], undoTitle } = {}) =>
    queued(async () => {
      if (typeof id !== 'string' || !ID_RE.test(id)) throw fail('invalid', 'not a rundown id');
      if (!isObj(list) || !Array.isArray(cues) || !cues.every((e) => Array.isArray(e) && isCueId(e[0]) && isObj(e[1]))) throw fail('invalid', 'not a rundown to restore');
      if (params.get(listKey(id))) throw fail('exists', `there is a rundown "${id}"`);
      await params.set(listKey(id), list, { create: true }); // the list first: its cues are refused without it
      for (const [cue, value] of cues) await params.set(cueKey(id, cue), value);
      const title = typeof undoTitle === 'string' && undoTitle ? undoTitle : list.name || id;
      return { id, undo: { request: 'rundown/@delete', data: { id, expect: stored(id), undoTitle: title }, title } };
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
        const on = rec.items.filter((c) => c && !isGroup(c) && isOn(rec.items, c));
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

  /**
   * The record of a group's subcue as it is on air now, or null. `rundown/running` is written a moment after the subcue was
   * fired, and may still have the one before it: a place is the group's while it holds what any of its subcues puts there.
   */
  const shownBy = async (list, group, cue, items) => {
    const read = async (link) => {
      const { key, path } = splitLink(link);
      return resolveLink(await kv.fetch(key), path);
    };
    const puts = subcuesOf(list.items, group).flatMap((x) => onAirOf(x, items).map((air) => ({ on: air.on, value: x.actions.find((action) => addressOfAction(action) === air.address)?.value })));
    const airs = onAirOf(cue, items);
    const on = {};
    for (const air of airs) {
      const content = await read(air.content);
      if (puts.some((put) => put.on === air.on && same(put.value, content)) && (await read(air.on))) on[air.on] = content;
    }
    return Object.keys(on).length ? { list: list.id, cue: cue.id, since: bus.now(), of: airs.length, on } : null;
  };
  /** What was running and playing when the engine stopped. */
  const restore = async (record, playing) => {
    const items = await cueItems();
    for (const { list: id, group: groupId, cue: cueId } of playing) {
      const list = readList(id);
      const [group, cue] = [groupId, cueId].map((x) => list?.items.find((item) => item.id === x));
      const shown = group && cue ? await shownBy(list, group, cue, items).catch((err) => void warn(`what ${id}/${groupId} shows: ${err.message}`)) : null;
      const isIts = (rec) => rec.list === id && rec.cue === cueId;
      if (shown) record = [...record.filter((rec) => !isIts(rec)), { ...shown, ...record.find(isIts), on: shown.on }];
    }
    const holding = playbacks.entries().filter(([, rec]) => rec.releasedAt == null).map(([name, { startedAt }]) => {
      const [list, cue] = name.split('.');
      return { list, cue, name, key: playbackKey(extension.id, name), startedAt };
    });
    running.restore(record, (list, id) => readList(list)?.items.find((x) => x.id === id) ?? null, items, holding);
    for (const { list, group, cue, followAt, followDuration, paused = false, left = 0 } of playing) {
      const key = `${list}/${group}`;
      const now = bus.now();
      const ms = followDuration > 0 ? followDuration : null;
      const rest = paused ? left : Math.max(0, followAt - now);
      const g = { list, group, cue, index: 0, at: now - ((ms ?? 0) - rest), ms, paused: true, pausedAt: now, had: false, done: null, timer: null, restored: { paused, followAt } };
      if (!groups.has(key) && whereIs(g).group) groups.set(key, g);
    }
    publishGroups();
  };
  await params.start(); // the saved state can be read once it is replayed
  openEdits();
  restore(params.get('rundown/running') ?? [], params.get('rundown/groups') ?? []).catch((err) => warn(`what was running: ${err.message}`));

  log('rundown engine ready');
}

// ── files: the lists' storage ─────────────────────────────────────────────────────────────────────────────────────
const SUFFIX = '.rundown.json';
const ID_RE = /^[A-Za-z0-9_-]{1,64}$/;

/**
 * Keep files/rundown/<id>.rundown.json and the list's keys in KV (store.js) the same list. At start KV wins: it is what
 * the show's stations and standbys share, and the file here may be older (a standby's copy, a crash before the last
 * write). A file that says otherwise is kept as <id>.rundown.json.bak and written again; a file KV has no list for is
 * loaded, unless it is older than the list's deletion (rundown/deleted/<id>): then it is
 * only kept as the .bak. Afterwards a KV change is written to its file (debounced per list) and a file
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
  const deletions = new Map(); // list id → when it was deleted (show ms)
  const off = kv.watch(`${DELETED}*`, (key, value) => value !== undefined && deletions.set(key.slice(DELETED.length), Number(value)));
  await off.ready;
  off();

  /** Keep what a file held (as read) beside it. False when that failed. */
  const setAside = async (id, name) => {
    const text = written.get(id);
    written.delete(id);
    return files.put(`${name}.bak`, text, { type: 'application/json' }).then(
      () => true,
      (err) => (warn(`writing ${name}.bak: ${err.message}`), false),
    );
  };
  await fs.mkdir(files.path(''), { recursive: true }).catch(() => {});
  const names = await fs.readdir(files.path('')).catch(() => []);
  let loaded = 0;
  for (const name of names) {
    if (!name.endsWith(SUFFIX)) continue;
    const id = name.slice(0, -SUFFIX.length);
    if (!ID_RE.test(id)) continue;
    const rec = await readFile(id);
    if (!rec) continue;
    if (!lists.has(id)) {
      const modified = (await fs.stat(files.path(name)).catch(() => null))?.mtimeMs ?? 0;
      if (deletions.get(id) >= modified) {
        warn(`${name} is older than the deletion of that rundown; it is now ${name}.bak`);
        if (await setAside(id, name)) await files.remove(name).catch((err) => warn(`removing ${name}: ${err.message}`));
        continue;
      }
      await store(rec);
      if (deletions.has(id)) await params.delete(deletedKey(id));
      loaded++;
    } else if (!same(rec, { ...bare(normalizeList(assembled(id))), id })) {
      warn(`${name} differs from the show's rundown, which is kept; the file's version is now ${name}.bak`);
      await setAside(id, name); // written again below
    }
  }
  let out = 0;
  for (const id of [...lists.keys()]) {
    if (written.has(id) || !ID_RE.test(id)) continue;
    await writeFile(id, assembled(id));
    out++;
  }
  log(`rundowns: ${lists.size} (${loaded} loaded from files, ${out} written to files)`);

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
