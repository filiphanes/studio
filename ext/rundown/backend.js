/**
 * Rundown backend: the cue engine. A rundown is a cue list in KV (rundown.list.<id>); each cue is a flat
 * list of writes — bus subjects to publish (the command channel: a song, a graphic, a lighting look) and,
 * rarely, KV keys to set. This process owns the playhead (KV rundown.live, restored after a crash), fires
 * cues on rundown.cmd.* and owns the playhead.
 *
 * The model is deliberately dumb: kinds and pickers live in the panels; the engine only knows effects.
 * An effect has one **address** and a value: a bus subject, or `$KV.<bucket>.<key>` for a KV put. The
 * address decides the channel; legacy `{ subject }` / `{ key }` effects still fire. A new capability of
 * any extension is cue-able the moment it has an address — no change here.
 *
 * Bus API
 *   rundown.cmd.go | next        fire the next enabled cue after the playhead and advance (GO)
 *   rundown.cmd.back | prev      playhead back one cue, without firing
 *   rundown.cmd.jump "cue id"    fire that cue now (even a disabled one) and move the playhead
 *   rundown.cmd.reset            playhead to the top; a manual command cancels a pending chain
 *   GET /rundown/v1/info → { ok } (panel liveness; the hub 503s when the extension is down)
 *   publish rundown.error "msg"  a cue effect failed; firing continues — the show is not stuck
 * KV (all persisted: the extension's own prefix, nothing in "ephemeral")
 *   rundown.list.<id>  { id, name, items: [{ id, title, effects: [{address, value}], continue, postWait, enabled }] }
 *                      address is a bus subject or `$KV.<bucket>.<key>`; legacy {subject|key, value} still fires
 *   rundown.active    the list the GO button drives (set by the Rundown panel's picker)
 *   rundown.live      { list, cue, index } — the playhead; restored after a restart, chains are not resumed
 */
import { actions as actionDefs } from './actions.js';
import { handle } from '../../public/ext-http.js';

export async function activate({ bus, kv, log, warn, actions, extension, createPresenter }) {
  for (const def of actionDefs) await actions.register(def);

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

  const kvPrefix = `$KV.${process.env.STUDIO_KV_BUCKET ?? 'studio'}.`;
  /**
   * Fire one cue's writes in order. The address decides the channel: a bus subject, or
   * `$KV.<bucket>.<key>` for a KV put (awaited first — bus and KV are not ordered). The legacy
   * {subject|key} forms are supported for rundowns saved before addresses.
   */
  const fire = async (item) => {
    let error = null;
    for (const fx of Array.isArray(item?.effects) ? item.effects : []) {
      try {
        if (typeof fx?.address === 'string' && fx.address) {
          if (fx.address.startsWith('$KV.')) {
            if (!fx.address.startsWith(kvPrefix)) throw new Error(`KV address "${fx.address}" is not in bucket "${process.env.STUDIO_KV_BUCKET ?? 'studio'}"`);
            const key = fx.address.slice(kvPrefix.length);
            if (!key) throw new Error('empty KV key');
            await kv.put(key, Object.hasOwn(fx, 'value') ? fx.value : null);
          } else if (bus.publish(fx.address, Object.hasOwn(fx, 'value') ? fx.value : undefined) === false) {
            // publish() drops an invalid subject with a console warning; a programmed cue must not fail silently
            throw new Error(`invalid subject "${fx.address}"`);
          }
        } else if (typeof fx?.subject === 'string' && fx.subject) {
          if (bus.publish(fx.subject, Object.hasOwn(fx, 'value') ? fx.value : undefined) === false) throw new Error(`invalid subject "${fx.subject}"`);
        } else if (typeof fx?.key === 'string' && fx.key) {
          await kv.put(fx.key, Object.hasOwn(fx, 'value') ? fx.value : null);
        }
      } catch (err) {
        error ??= err;
        warn(`cue "${item?.title ?? item?.id ?? '?'}": ${err.message}`);
      }
    }
    if (error) bus.publish('rundown.error', error.message); // reported, not stuck
  };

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
    await fire(items[next]);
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
    await fire(items[next]);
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

  async function jumpOnce(d) {
    cancelChain();
    const id = typeof d === 'string' ? d : d?.id ?? d?.cue ?? d?.value;
    const listId = await activeList(p.live);
    const list = await readList(listId);
    if (!list) throw new Error(`rundown "${listId}" not found`);
    const i = list.items.findIndex((x) => x?.id === id);
    if (i < 0 || !list.items[i]) throw new Error(`unknown cue "${id}"`);
    await fire(list.items[i]); // an explicit jump fires even a disabled cue
    land(listId, list.items[i], i);
  }

  function resetOnce() {
    cancelChain();
    p.update({ cue: null, index: -1 });
  }

  const p = await createPresenter({
    id: 'rundown',
    idle: { cue: null, index: -1 },
    commands: {
      go: () => serialized(goOnce),
      next: () => serialized(goOnce),
      back: () => serialized(backOnce),
      prev: () => serialized(backOnce),
      jump: (d) => serialized(() => jumpOnce(d)),
      reset: () => serialized(resetOnce),
    },
  });
  p.start();

  // The panel liveness probe over HTTP: GET /rundown/v1/info answers { ok } while the engine is up, and
  // the hub returns a 503 when this extension is down — the failure signal the probe treats as "engine down".
  const routes = [['GET', /^\/info$/, () => ({ ok: true })]];
  const unsubs = [
    bus.serve(`ext.${extension.id}.http`, handle(routes)),
    bus.subscribe('actions.rundown.*', (d, subject) => {
      const id = subject.slice('actions.rundown.'.length);
      if (['go', 'back', 'reset'].includes(id)) p.run(id).catch((err) => warn(`action ${id}: ${err.message}`));
      // Context action: the invoking panel forwards the cue id.
      else if (id === 'jump') p.run('jump', d).catch((err) => warn(`action ${id}: ${err.message}`));
    }),
  ];

  log('rundown engine ready');
  return () => {
    cancelChain();
    for (const off of unsubs) off();
    p.stop();
  };
}
