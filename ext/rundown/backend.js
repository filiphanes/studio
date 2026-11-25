/**
 * Rundown backend: the cue engine. A rundown is a cue list in KV (rundown.list.<id>); each cue is a flat list of
 * actions — parameter writes, command runs and, rarely, bus publishes. This process owns the playhead (KV
 * rundown.live, restored after a crash) and fires cues on GO and on a write of rundown.cue.
 *
 * The model is deliberately dumb: kinds and pickers live in the panels; the engine only knows actions. An action
 * has one **address** and a value, in the grammar every extension shares (address.js):
 *   <key>                 a parameter write (KV), e.g. lyrics.song "…", lyrics.index 0 — awaited in order
 *   $command.<ext>.<id>   run an operator command (a request; the value is its argument; awaited)
 *   $bus.<subject>        publish a message
 * A new parameter of any extension is cue-able the moment it exists — no change here.
 *
 * Parameters (KV; any client writes them)
 *   rundown.active   "list id"   the rundown GO drives (the Rundown panel's picker)
 *   rundown.cue      "cue id"    fire that cue now — even a disabled one — and move the playhead there (a write is
 *                                a take: writing the same id again fires it again)
 * Output (KV, read-only)
 *   rundown.live     { list, cue, index } — the playhead; restored after a restart, chains are not resumed
 * Records (KV, edited by the panels with revision checks)
 *   rundown.list.<id>  { id, name, items: [{ id, title, actions: [{ address, value }], continue, postWait, enabled }] }
 * Commands  command.rundown.go (fire the next enabled cue and advance) | back (playhead back, no fire) | reset
 * Events    event.rundown.error — an action failed (address: the action's address); firing continues, the show is
 *           never stuck
 */
import { addressKind, makeAddressCheck, targetOf } from './address.js';
import { isValidSubject } from '../../public/subject.js';

const isValidAddress = makeAddressCheck(isValidSubject);

/** How long a cue waits for a command action's reply before reporting it failed (and moving on). */
const COMMAND_TIMEOUT = 4000;

export async function activate({ bus, kv, log, warn, commands, params, events, extension, createPresenter }) {
  let chain = null; // pending auto-continue timer (one at a time)
  const cancelChain = () => {
    if (chain) clearTimeout(chain);
    chain = null;
  };

  // Commands serialize: two rapid GOs advance two cues, and a chain step never interleaves with a manual
  // command. (Each command re-reads the list and the playhead, so this is the only mutual exclusion needed.)
  let queue = Promise.resolve();
  const serialized = (fn) => {
    const next = queue.then(fn);
    queue = next.catch(() => {}); // one failed command never poisons the queue
    return next;
  };

  const listKey = (id) => `rundown.list.${String(id ?? '')}`;
  const readList = async (id) => {
    if (!id || typeof id !== 'string') return null;
    const rec = await kv.get(listKey(id)).catch(() => null);
    return rec && typeof rec === 'object' && Array.isArray(rec.items) ? rec : null;
  };
  const activeList = async (live) => {
    const id = (await kv.get('rundown.active').catch(() => null)) ?? live.list ?? null;
    if (typeof id !== 'string' || !id) throw new Error('no rundown is selected (pick one in the Rundown panel)');
    return id;
  };

  /** Fire one cue's actions in order. A failed action is an event; the next action still fires. */
  const fire = async (list, item) => {
    for (const action of Array.isArray(item?.actions) ? item.actions : []) {
      const address = typeof action?.address === 'string' ? action.address.trim() : '';
      const kind = addressKind(address);
      if (kind === 'note') continue; // an action still being written in the Cue panel
      const value = Object.hasOwn(action, 'value') ? action.value : undefined;
      try {
        if (!isValidAddress(address)) throw new Error(`invalid address "${address}"`);
        const target = targetOf(address);
        if (kind === 'param') await kv.put(target, value === undefined ? null : value);
        else if (kind === 'command' && target.startsWith(`command.${extension.id}.`)) {
          // The engine's own commands (a cue that GOes on) queue behind this one: awaiting them would deadlock.
          bus.request(target, value ?? null, { timeout: COMMAND_TIMEOUT }).catch((err) => report(item, list, address, err));
        } else if (kind === 'command') await bus.request(target, value ?? null, { timeout: COMMAND_TIMEOUT });
        else if (bus.publish(target, value) === false) throw new Error(`could not publish "${target}"`);
      } catch (err) {
        report(item, list, address, err);
      }
    }
  };
  function report(item, list, address, err) {
    warn(`cue "${item?.title ?? item?.id ?? '?'}" ${address}: ${err.message}`);
    events.error('error', `${item?.title ?? item?.id ?? '?'}: ${address}: ${err.message}`, { code: 'action', address, data: { list: list?.id, cue: item?.id } });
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

  /** Land the playhead on a fired cue; a follow cue schedules its successor. */
  const land = (listId, item, index) => {
    p.update({ list: listId, cue: item.id, index });
    if (item.continue === 'follow') follow(listId, item.id, index, Number(item.postWait) || 0);
  };

  /** Auto-continue: after postWait ms fire the next enabled cue of the same list. A manual command cancels. */
  const follow = (listId, cueId, index, postWait) => {
    cancelChain();
    chain = setTimeout(
      () => {
        chain = null;
        serialized(() => chainStep(listId, cueId, index));
      },
      Math.max(0, Number(postWait) || 0),
    );
  };
  async function chainStep(listId, cueId, index) {
    const active = await kv.get('rundown.active').catch(() => null);
    if (active != null && active !== listId) return; // switched rundowns mid-chain: stop
    const list = await readList(listId);
    if (!list) return; // deleted mid-chain
    const items = list.items;
    let cur = items.findIndex((x) => x?.id === cueId);
    if (cur < 0) cur = Math.min(items.length - 1, Math.max(-1, index)); // the cue was deleted while waiting
    const next = seek(items, cur, 1);
    if (next < 0) return;
    await fire(list, items[next]);
    land(listId, items[next], next);
  }

  async function goOnce() {
    cancelChain();
    const listId = await activeList(p.live);
    const list = await readList(listId);
    if (!list) throw new Error(`rundown "${listId}" not found`);
    const items = list.items;
    const cur = p.live.list === listId ? at(items, p.live) : -1; // a switched list starts from the top
    const next = seek(items, cur, 1);
    if (next < 0) return; // at the end: GO does nothing
    await fire(list, items[next]);
    land(listId, items[next], next);
  }

  async function backOnce() {
    cancelChain();
    const listId = await activeList(p.live);
    const list = await readList(listId);
    if (!list) throw new Error(`rundown "${listId}" not found`);
    const items = list.items;
    const cur = p.live.list === listId ? at(items, p.live) : -1;
    const prev = seek(items, cur, -1);
    p.update({ list: listId, cue: prev >= 0 ? items[prev].id : null, index: prev });
  }

  async function takeCue(id) {
    cancelChain();
    const listId = await activeList(p.live);
    const list = await readList(listId);
    if (!list) throw new Error(`rundown "${listId}" not found`);
    const i = list.items.findIndex((x) => x?.id === id);
    if (i < 0 || !list.items[i]) throw new Error(`unknown cue "${id}"`);
    await fire(list, list.items[i]); // an explicit take fires even a disabled cue
    land(listId, list.items[i], i);
  }

  function resetOnce() {
    cancelChain();
    p.update({ cue: null, index: -1 });
  }

  // The playhead is the only output; there is nothing to blank.
  const p = await createPresenter({ id: 'rundown', idle: { cue: null, index: -1 }, blank: false });

  // rundown.cue: a write fires that cue. The value replayed at start is history, not a request.
  params.on('rundown.cue', async (id, { initial }) => {
    if (initial || id == null || id === '') return;
    await serialized(() => takeCue(String(id)));
  });

  const run = { go: () => serialized(goOnce), back: () => serialized(backOnce), reset: () => serialized(resetOnce) };
  await commands.registerAll(run); // keys: the manifest's "commands"

  log('rundown engine ready');
  return () => {
    cancelChain();
    p.stop();
  };
}
