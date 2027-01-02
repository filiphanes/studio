/**
 * Playout backend: the wiring of the playout state model to the `gst` engine.
 *
 * Clients write `playout/<c>/layer/<n>/*`, `playout/<c>/master|masterProcessor|output.*` and
 * `playout/input/<i>`; records (a channel, input or output) are made and removed by `playout/@create` and
 * `playout/@remove` (server/records.js), never written as lifecycle by a panel. This backend checks every write
 * (see server/interface.js), keeps the layer state machines
 * (server/layer.js), derives the `gst/producer/*`, `gst/channel/*` and `gst/consumer/*` keys (server/derive.js
 * with the pure builders) and writes back the read-only records: `…layer/<n>/live`, `playout/<c>/live`,
 * `playout/input/<i>/tally`, `playout/<c>/output/<o>/status` and `playout/engine`. Recording by track (`playout/recording/…`) is
 * server/tracks.js on its own: it shares the engine with the rest, and nothing else.
 *
 * The engine is one gst node (node.js): its keys are `gst/<node>/…` on the bus, named node-relative (`gst/…`) here,
 * with the node from `config/playout/node` (`main` unless set).
 *
 * Recovery: the engine replays the three primitive namespaces on its own; this backend replays its
 * persisted keys, restarts the layer machines from them and adopts the `gst/*` keys it already owns, so a restart
 * writes only what changed. A primitive status routes to the input/output status record; a layer producer status
 * and EOS are fed to the layer machine (the engine reports the sides' readiness and the clip duration).
 */
import fs from 'node:fs';
import path from 'node:path';
import { execFile } from 'node:child_process';
import { isDeepStrictEqual, promisify } from 'node:util';
import { codeOf, fail, isCode } from '@studio/codes';
import { matchKey } from '@studio/keyexpr';
import { isReadOnly } from '@studio/schema-registry';
import { handle } from '@studio/node/ext-http';
import { filesUrlPath, resolveWithin } from '@studio/node/files';
import { mediaCarries, mediaElapsed, mediaKindOfFile, mediaLimit, mediaRate } from '@studio/media-channel';
import { clone, hubNow, isId } from '@studio/util';
import { liveAgents, liveRecords } from '@studio/agent-records';
import { ease } from './easing.js';
import { usedBy } from './in-use.js';
import { createDerive } from './server/derive.js';
import { createSchemas, DEFAULT_CHANNEL, LAYER_RE, parseKey, schemaReply, seedChannels, sourceChoices, writeProblem } from './server/interface.js';
import { AUTO_LAYOUT, FULL_FRAME, isLayout, isMultiview, layoutCells, layoutNames, OVERLAY_LAYER, resolveLayout } from './multiview.js';
import { containRect, sourceAspect } from './source-aspect.js';
import { monitorsOf, pinned } from './monitors.js';
import { OUTPUT_DEFAULTS } from './server/defaults.js';
import { startLayer, stepLayer } from './server/layer.js';
import { planStinger, StingerError, stingerProducer, stingerRecordProblem, stingerRelative, STINGER_BUS_LAYER, STINGER_LAYER } from './server/stinger.js';
import { diffOutputs, tallyOutputs } from './server/tally.js';
import { createChannel, createInput, createOutput } from './server/records.js';
import { createSamplers } from './server/samplers.js';
import { createShaders, includedShaders } from './server/shaders.js';
import { isfSchema } from './isf.js';
import { deviceModes } from './server/templates.js';
import { createTracks } from './server/tracks.js';
import { inputHold } from './server/transport.js';
import { createWhep, SESSION_TOKENS, WhepError, whepRoutes } from './server/whep.js';
import { isObj } from '@studio/util';
import { CONFIG_KEY, nodeKv, nodeOf, wireKey } from './node.js';
import { isListening } from './stream-address.js';

const manifest = JSON.parse(fs.readFileSync(new URL('./manifest.json', import.meta.url), 'utf8'));
const execFileAsync = promisify(execFile);

const finite = (v) => (Number.isFinite(v) ? v : undefined);
/** How long the first derive waits for a running engine's `gst/status`. */
const ENGINE_STATUS_WAIT_MS = 5000;
/** How long after a sync that could not read the engine's keys the next one comes. */
const SYNC_AGAIN_MS = 2000;
const layerPrefix = (c, n) => `playout/${c}/layer/${n}/`;
const machineKey = (c, n) => `${c}.${n}`;
const splitMachineKey = (key) => {
  const i = key.indexOf('.');
  return [key.slice(0, i), key.slice(i + 1)];
};

/** `gst/producer/ly=<c>=<n>=<side>/status` → `{ channel, layer, side }`, or null for another producer. */
function layerGraphOf(key) {
  const m = /^gst\/producer\/ly=([^\/=]+)=([^\/=]+)=([ab])\/status$/.exec(String(key));
  if (!m || !LAYER_RE.test(m[2])) return null;
  return { channel: m[1], layer: m[2], side: m[3] };
}

/** The visibility of a layer at `at`: its fade in progress, else the `on` key (visible unless false). */
function visibilityAt(on, fade, at) {
  if (isObj(fade) && finite(fade.startedAt) !== undefined && fade.duration > 0) {
    const t = Math.min(1, Math.max(0, (at - fade.startedAt) / fade.duration));
    const from = Number(fade.from ?? 0);
    return from + (Number(fade.to ?? 0) - from) * ease(fade.easing ?? 'linear', t);
  }
  return on === false ? 0 : 1;
}

/** The idle visibility of a layer with no fade: used for the tally state. */
const visibleOf = (on) => (on === false ? 0 : 1);

export async function activate(ctx) {
  const { params, bus, config, log, warn } = ctx;
  // The engine node this backend drives (node.js): its keys are `gst/<node>/…`; here they are node-relative `gst/…`,
  // mapped at this edge. Read once: a changed `config/playout/node` takes effect when the backend restarts.
  const node = nodeOf(await ctx.kv.fetch(CONFIG_KEY));
  const kv = nodeKv(ctx.kv, node);
  const events = ctx.events;
  const now = () => hubNow(bus);
  const schemas = createSchemas(manifest);
  const filesDir = ctx.env?.STUDIO_FILES_DIR || process.env.STUDIO_FILES_DIR || 'files';
  const httpUrl = ctx.env?.STUDIO_HTTP_URL || process.env.STUDIO_HTTP_URL || '';

  /** The playout state this instance reads, by KV key: `{ value, updated }` (`updated` is hub ms). */
  const snapshot = new Map();
  let whep = null; // the WHEP session table (created below); its input viewers are references too
  const setSnapshot = (key, value, updated = now()) => {
    if (value === undefined) snapshot.delete(key);
    else snapshot.set(key, { value: clone(value), updated });
  };
  const snapshotValue = (key) => snapshot.get(key)?.value;

  const channels = new Map(); // channel id → its record channel/playout/<id>
  const machines = new Map(); // `<c>.<n>` → { channel, layer, state, mixer }
  const graphStates = new Map(); // `<c>.<n>.<side>` → `{ state, duration }` from statuses that arrived before the machine
  const mediaAudio = new Map(); // file (under the files root) → true when it carries audio, false for a silent clip
  const mediaLiveFiles = new Map(); // media channel id → the live file last seen (a changed file rebuilds its input graphs)
  const probing = new Set(); // files whose probe is running
  const stingers = new Map(); // channel id → the active stinger
  const stingerGenerations = new Map(); // channel id → the newest command's generation (a slow start cannot win)

  const tracks = createTracks({ bus, kv: ctx.kv, params, log, warn }); // on every node's keys, not only this one's
  const samplers = createSamplers({ kv, onChange: () => scheduleSync() });
  const shaders = createShaders({ root: filesDir, fileUrl: (rel) => agentFileUrl(rel), onChange: () => scheduleSync() });
  let derive;
  let stopped = false;
  // No derive before the parameter replay is in: a sync on a partial snapshot would tell the engine a channel
  // without its layers (a black frame on air after a restart), then the full one.
  let replayed = false;
  let timer = null;
  let startTimer = null;
  let mediaEndTimer = null;
  const pendingStart = new Set();
  let syncPending = false;
  let queue = Promise.resolve();

  /**
   * One serial queue for everything that touches a layer machine: handlers, commands, ticks and statuses.
   * A command awaits the task, so its failure is the reply; background work uses `enqueue`. A task must never
   * await `serial` itself: the queue would wait for the task that is waiting for it.
   */
  function serial(fn) {
    const run = queue.then(fn);
    queue = run.catch((err) => {
      warn(`playout: ${err?.stack ?? err}`);
      // A failed write reports its own key (`applyChanges`); only unexpected background errors are internal here.
      if (!err?.reported) events?.error?.('error', err, { code: 'internal' });
    });
    return run;
  }
  function enqueue(fn) {
    void serial(fn).catch(() => {});
  }

  /** A write of this owner: playout keys go through params (read-only records are the owner's), the rest raw. */
  function writeOwn(key, value, { latest = false } = {}) {
    if (key.startsWith('playout/')) return params.set(key, value);
    return kv.put(key, value, { latest });
  }
  function deleteOwn(key) {
    return key.startsWith('playout/') ? params.delete(key) : kv.delete(key);
  }

  /**
   * An output lives while its record does. Its `on` key is dropped with the record — for this owner, a foreign
   * writer, a deleted channel or a stale `on` key replayed after a restart — before the derive step sees it, so no
   * consumer is built from an `on` key that has no output behind it. (Its derived `status` key goes with the next sync.)
   */
  async function dropOutputOn(key) {
    if (!snapshot.has(key)) return;
    setSnapshot(key, undefined); // synchronously: the derive runs on the snapshot
    await params.delete(key).catch((err) => warn(`playout: ${key}: ${err.message}`));
  }

  // The derive step writes `gst/*` raw and playout's own records through params (see server/derive.js).
  const deriveKv = {
    fetch: (key) => (key.startsWith('playout/') ? Promise.resolve(snapshotValue(key)) : kv.fetch(key)),
    keys: (pattern) => kv.keys(pattern),
    put: writeOwn,
    delete: (key) => deleteOwn(key),
  };

  // ── parameters: check and store ──
  // A throw restores the last good value and emits event/playout/error with the key as its address. The schema
  // check here resolves the manifest's $defs, which the SDK's own check does not, and adds what a schema cannot
  // say: the reserved and malformed ids, the fields per producer type, and a route that would close a cycle
  // (the snapshot holds the other routes, the candidate is not in it yet).
  function cycleStateFor(key) {
    const k = parseKey(key);
    if (k?.kind !== 'layer' || (k.prop !== 'producer' && k.prop !== 'next')) return null;
    const routes = [];
    const layers = new Map();
    for (const c of channels.keys()) layers.set(c, new Set());
    for (const [snapKey, entry] of snapshot) {
      const m = /^playout\/([^\/]+)\/layer\/([^\/]+)\/(producer|next)$/.exec(snapKey);
      if (!m || !isObj(entry.value)) continue;
      const layer = Number(m[2]);
      if (!layers.has(m[1])) layers.set(m[1], new Set());
      layers.get(m[1]).add(layer);
      if (snapKey !== key && entry.value.type === 'route') routes.push({ channel: m[1], layer, producer: entry.value });
    }
    if (!layers.has(k.channel)) layers.set(k.channel, new Set());
    layers.get(k.channel).add(Number(k.layer));
    return { routes, channels: [...layers.keys()], layers };
  }
  const check = (value, meta) => {
    const entry = schemas.entry(meta.key);
    if (isReadOnly(entry?.schema)) return; // a read-only key that also matches a writable pattern: the owner's
    if (value !== undefined) {
      const state = isObj(value) && value.type === 'route' ? cycleStateFor(meta.key) : null;
      let bad = writeProblem(schemas, meta.key, value, state);
      const k = parseKey(meta.key);
      if (!bad && k?.kind === 'layer' && Number(k.layer) >= STINGER_LAYER && !meta.own) {
        bad = { code: 'invalid', message: `layers ${STINGER_LAYER} and above are reserved for stinger playback` };
      } else if (!bad && k?.kind === 'channel' && k.prop === 'stinger' && !meta.own) {
        const why = stingerRecordProblem(value);
        if (why) bad = { code: 'invalid', message: `${meta.key}: ${why}` };
      }
      if (!bad && !meta.own && k?.channel && !channels.has(k.channel)) bad = { code: 'not-found', message: `${meta.key}: no channel "${k.channel}"` };
      if (bad) throw fail(isCode(bad.code) ? bad.code : 'invalid', bad.message); // a finer word (`cycle`, `reserved`) refuses the value too
    }
  };
  for (const pattern of schemas.writable) params.on(pattern, () => {}, { check });

  // Every playout key this instance sees: the initial replay, a client's write and this owner's writes. The layer
  // keys feed the machines (own writes are the machine's own changes, never a new write); everything else is
  // state for the derive step.
  params.on('playout/**', (value, meta) => {
    const key = meta.key;
    if (tracks.owns(key)) return;
    const at = finite(meta.updated) ?? now();
    setSnapshot(key, value, at);
    // The derive step's own status writes change nothing it reads.
    if (meta.own && key.endsWith('/status')) return;
    // An output's record is its life: deleting it takes its `on` key with it, whoever deleted it.
    if (value === undefined && /^playout\/[^\/]+\/output\/[^\/]+$/.test(key)) void dropOutputOn(`${key}/on`);
    const k = parseKey(key);
    if (k?.kind === 'layer' && k.prop !== 'live') {
      if (meta.initial) {
        scheduleStart(k.channel, k.layer);
      } else if (!meta.own) {
        void enqueue(async () => {
          await step(k.channel, k.layer, { type: 'write', prop: k.prop, value });
          // A client take on the stinger layer, or on the program layer a stinger is about to change beneath,
          // wins over the stinger: drop its timers and clear the clip.
          if (k.prop === 'producer') cancelStingerFor(k.channel, Number(k.layer), 'cancelled');
        });
      }
      return;
    }
    scheduleSync();
  });

  // ── channels: seed `main`, follow the rest (a deleted channel's playout/<c>/** keys are purged by the SDK) ──
  params.seedChannels(seedChannels(config.channels));
  params.on('channel/playout/*', (rec, { key: channelKey }) => {
    const id = channelKey.split('/')[2];
    if (rec === undefined) {
      channels.delete(id);
      setSnapshot(`channel/playout/${id}`, undefined);
      stingerGenerations.delete(id);
      dropStinger(id, null, 'cancelled'); // the SDK purges the channel's keys; only the timers need dropping
      for (const key of [...machines.keys()]) if (splitMachineKey(key)[0] === id) machines.delete(key);
    } else {
      channels.set(id, rec);
      setSnapshot(`channel/playout/${id}`, rec);
    }
    scheduleSync();
  });

  // ── the layer machines: start from the stored keys, then one event at a time ──
  function storedOf(c, n) {
    const prefix = layerPrefix(c, n);
    const stored = {};
    for (const [key, entry] of snapshot) {
      if (!key.startsWith(prefix)) continue;
      const prop = key.slice(prefix.length);
      if (!prop || prop.includes('/')) continue;
      stored[prop] = { value: entry.value, updated: entry.updated };
    }
    return stored;
  }
  const hasKeys = (c, n) => [...snapshot.keys()].some((key) => key.startsWith(layerPrefix(c, n)));

  async function ensureMachine(c, n) {
    const key = machineKey(c, n);
    let m = machines.get(key);
    if (m) return m;
    const r = startLayer(storedOf(c, n), now(), { front: 'a' });
    m = { channel: c, layer: n, state: r.state, mixer: r.mixer };
    machines.set(key, m);
    await applyChanges(c, n, r.changes);
    // A status that arrived before the machine did: the engine already knows this side.
    const changes = [];
    for (const side of ['a', 'b']) {
      const g = graphStates.get(`${key}.${side}`);
      if (!g) continue;
      const next = stepLayer(m.state, { type: 'graph', side, state: g.state, duration: g.duration }, now());
      m.state = next.state;
      m.mixer = next.mixer;
      changes.push(...next.changes);
    }
    await applyChanges(c, n, changes);
    scheduleSync();
    return m;
  }

  async function step(c, n, event) {
    const m = await ensureMachine(c, n);
    const r = stepLayer(m.state, event, now());
    m.state = r.state;
    m.mixer = r.mixer;
    await applyChanges(c, n, r.changes);
    scheduleSync();
    return r;
  }

  /**
   * Write one machine's changes to its keys, and keep the snapshot in step (the tally reads it at once).
   * Every change is attempted — one failed key must not leave the rest unwritten — and the failures are then
   * thrown together, so a command cannot reply with success after a partial write. Background callers are
   * logged by the serial queue; the per-key events were already emitted here.
   */
  async function applyChanges(c, n, changes) {
    const failed = [];
    for (const ch of changes ?? []) {
      const key = `${layerPrefix(c, n)}${ch.prop}`;
      try {
        if (ch.op === 'delete') {
          await params.delete(key);
          setSnapshot(key, undefined);
        } else {
          await writeOwn(key, ch.value, { latest: ch.fast === true });
          setSnapshot(key, ch.value, now());
        }
      } catch (err) {
        warn(`playout: ${key}: ${err.message}`);
        events?.error?.('error', err, { address: key });
        failed.push({ key, err });
      }
    }
    if (!failed.length) return;
    const [first] = failed;
    const more = failed.length > 1 ? ` (and ${failed.length - 1} more write${failed.length > 2 ? 's' : ''} failed)` : '';
    throw Object.assign(fail('failed', `${first.key}: ${first.err?.message ?? first.err}${more}`), { reported: true, failures: failed });
  }

  function scheduleStart(c, n) {
    pendingStart.add(machineKey(c, n));
    if (startTimer) return;
    startTimer = setTimeout(() => {
      startTimer = null;
      const list = [...pendingStart];
      pendingStart.clear();
      void enqueue(async () => {
        for (const key of list) {
          const [channel, layer] = splitMachineKey(key);
          await ensureMachine(channel, layer);
        }
        await syncNow();
      });
    }, 0);
  }

  // ── the derive step ──
  derive = createDerive(deriveKv, { now, httpUrl });

  function scheduleSync() {
    if (syncPending || stopped) return;
    syncPending = true;
    setTimeout(() => {
      syncPending = false;
      void enqueue(syncNow);
    }, 0);
  }

  /**
   * A media channel's live file changed. Every media input that follows the channel gets a new ProducerSpec,
   * so the engine replaces its Producer pipeline under the same producer name. The inter plugin keeps the
   * consumers of the released producer as pending and reattaches them to the next producer with that name,
   * so channels, their outputs and a channel WHEP viewer stay up without a graph rebuild (and without a
   * flash on a program monitor).
   *
   * A direct WHEP viewer of the input is the exception: its consumer is a WebRTC encoder chain, and its
   * source caps can change with the new file. Close those sessions so the browser reconnects and negotiates
   * against the new producer. The channel mix keeps the channel's fixed output caps, so `view.html?channel=…`
   * is deliberately not invalidated.
   */
  async function rebuildMedia(channel) {
    const inputIds = [];
    for (const [key, entry] of snapshot) {
      if (!/^playout\/input\/[^\/]+$/.test(key) || !isObj(entry.value)) continue;
      if (entry.value.kind === 'media' && entry.value.channel === channel) inputIds.push(key.split('/')[2]);
    }
    if (!inputIds.length) return;
    await whep?.invalidateSources(inputIds.map((id) => `in=${id}=v`)).catch(() => {});
    // The derive writes the new ProducerSpec; the engine replaces that producer alone. The channel's
    // `intersrc prod=in=<id>=v` and its outputs keep running.
    await syncNow();
    log(`playout: media ${channel} changed file; the input producer was replaced under the same name`);
  }

  /**
   * A non-looping video media input holds its last frame by looping a short tail (derive's `inputTransport`). The
   * derive only runs on a change, so arm one timer for the earliest out point of the active media inputs; when it
   * fires, the derive writes the hold transport and the input graph's fader goes to 0.
   */
  function scheduleMediaEnd(active) {
    if (mediaEndTimer) {
      clearTimeout(mediaEndTimer);
      mediaEndTimer = null;
    }
    let soonest = Infinity;
    for (const id of active) {
      const record = snapshotValue(`playout/input/${id}`);
      if (!isObj(record) || record.kind !== 'media' || typeof record.channel !== 'string') continue;
      const live = snapshotValue(`media/${record.channel}/live`);
      if (!isObj(live) || typeof live.file !== 'string' || !live.file) continue;
      if (live.loop === true || live.paused === true || live.blank === true) continue;
      if (live.itemKind === 'image' || mediaKindOfFile(live.file) === 'image') continue;
      if (!mediaCarries(live).video) continue;
      if (inputHold(record, live, now())) continue; // already at the end; the derive writes the hold now
      const limit = mediaLimit(live);
      if (!(limit > 0)) continue;
      const remaining = Math.max(0, limit - mediaElapsed(live, now()));
      const at = now() + (remaining * 1000) / mediaRate(live) + 100; // a small margin so the derive sees the end
      soonest = Math.min(soonest, at);
    }
    if (!Number.isFinite(soonest)) return;
    mediaEndTimer = setTimeout(() => {
      mediaEndTimer = null;
      scheduleSync();
    }, Math.max(0, soonest - now()));
  }

  /**
   * An input runs while a layer references it, when its record says it must (`always`, a stream that waits for its sender),
   * while a WHEP viewer watches it directly (the Inputs multiview), or while a sampler reads its colors.
   */
  function activeInputs() {
    const active = new Set();
    for (const [key, entry] of snapshot) {
      const m = /^playout\/.+\/layer\/[^\/]+\/(producer|next)$/.exec(key);
      if (!m || !isObj(entry.value)) continue;
      if (entry.value.type === 'input' && typeof entry.value.input === 'string') active.add(entry.value.input);
    }
    for (const [key, entry] of snapshot) {
      if (!/^playout\/input\/[^\/]+$/.test(key) || !isObj(entry.value)) continue;
      const id = key.split('/')[2];
      const rec = entry.value;
      if (rec.always === true || isListening(rec)) active.add(id);
    }
    for (const id of [...(whep?.activeInputs?.() ?? []), ...samplers.inputs()]) if (isObj(snapshotValue(`playout/input/${id}`))) active.add(id);
    return active;
  }

  const problemText = (p) => `${p.address}: ${p.message}`;
  let lastProblems = new Set();
  function reportProblems(problems) {
    const current = new Set();
    for (const p of problems) {
      const text = problemText(p);
      current.add(text);
      // A record with a status key is reported there alone (and by its status event); a missing optional runtime also
      // emits event/playout/error with the runtime as its code, so the operator sees what to install.
      if (lastProblems.has(text) || (p.statusKey && !p.runtime)) continue;
      events?.error?.('error', p.message, { code: p.runtime ?? p.code, address: p.address });
    }
    lastProblems = current;
  }

  let lastTally = new Map();
  let tallySeeded = false;
  let lastCycles = new Set();

  /** The current state of every layer, as tally.js reads it (`on`, `visibility`, the LayerLive record). */
  function tallyState() {
    const chans = {};
    for (const [key, entry] of snapshot) {
      if (!/^channel\/playout\/[^\/]+$/.test(key) || !isObj(entry.value)) continue;
      chans[key.split('/')[2]] = entry.value;
    }
    const layers = {};
    const at = now();
    for (const [key, entry] of snapshot) {
      const m = /^playout\/([^\/]+)\/layer\/([^\/]+)\/(on|live|producer|next|transition)$/.exec(key);
      if (!m) continue;
      const [, c, n, prop] = m;
      if (!chans[c]) continue;
      if (!layers[c]) layers[c] = {};
      if (!layers[c][n]) layers[c][n] = {};
      if (prop === 'on') layers[c][n].on = entry.value;
      else if (prop === 'live') layers[c][n].live = entry.value;
    }
    for (const c of Object.keys(layers)) {
      for (const n of Object.keys(layers[c])) {
        const rec = layers[c][n];
        const live = isObj(rec.live) ? rec.live : {};
        rec.on = rec.on !== false;
        rec.visibility = live.fade ? visibilityAt(rec.on, live.fade, at) : visibleOf(rec.on);
      }
    }
    return { channels: chans, layers };
  }

  async function runTally() {
    const { outputs, errors } = tallyOutputs(tallyState());
    if (!tallySeeded) {
      // The first run after a backend restart: the KV still holds the previous outputs. Seed the diff from
      // them, so an unchanged live/tally record is not rewritten (and a read-only owner write is not churned).
      tallySeeded = true;
      for (const [key, entry] of snapshot) if (outputs.has(key)) lastTally.set(key, entry.value);
    }
    const { writes, deletes } = diffOutputs(lastTally, outputs);
    for (const { key, value } of writes) {
      try {
        await writeOwn(key, value, { latest: true });
        setSnapshot(key, value);
      } catch (err) {
        warn(`playout: ${key}: ${err.message}`);
      }
    }
    for (const key of deletes) {
      try {
        await params.delete(key);
        setSnapshot(key, undefined);
      } catch (err) {
        warn(`playout: ${key}: ${err.message}`);
      }
    }
    lastTally = outputs;
    const cycles = new Set();
    for (const e of errors) {
      const text = e.message;
      cycles.add(text);
      if (lastCycles.has(text)) continue;
      events?.warn?.('error', text, { code: e.code, address: `playout/${e.channel}/layer/${e.layer}` });
    }
    lastCycles = cycles;
  }

  /** The media files the layer sides and media inputs play, for the audio probe (a file with audio gets the audio branch). */
  function mediaFiles() {
    const files = new Set();
    for (const [key, entry] of snapshot) {
      const m = /^playout\/.+\/layer\/[^\/]+\/(producer|next)$/.exec(key);
      if (!m || !isObj(entry.value)) continue;
      const producer = entry.value;
      if (producer.type === 'media' && typeof producer.file === 'string') files.add(producer.file);
    }
    for (const [key, entry] of snapshot) {
      if (!/^playout\/input\/[^\/]+$/.test(key) || !isObj(entry.value)) continue;
      const record = entry.value;
      if (record.kind !== 'media' || typeof record.channel !== 'string') continue;
      const live = snapshotValue(`media/${record.channel}/live`);
      if (isObj(live) && typeof live.file === 'string') files.add(live.file);
    }
    return files;
  }

  /** A file or `/files/` URL as a path under the files root, or null when it is not one. */
  function probePath(file) {
    return filesUrlPath(file);
  }

  /** The agent's URL of a path under the files folder: it serves a file another agent holds too (docs/MESH.md "Files"). */
  const agentFileUrl = (rel) => (httpUrl ? new URL(`/files/${rel.split('/').map(encodeURIComponent).join('/')}`, httpUrl).href : '');

  /**
   * Probe a media file once per session for audio: `uridecodebin3` never gets an audio pad from a silent clip,
   * and a graph that asks for one does not preroll. `gst-discoverer-1.0` ships with GStreamer. A probe that
   * cannot run assumes audio (the pre-probe graph), so a machine without the tool keeps the old behaviour. A file
   * that is not in this backend's files folder is probed through its agent's `/files`, which fetches it from the
   * agent that has it.
   */
  function probeMediaFiles() {
    const root = path.resolve(filesDir);
    for (const file of mediaFiles()) {
      if (mediaAudio.has(file) || probing.has(file)) continue;
      const rel = probePath(file);
      let abs = '';
      try {
        if (rel) abs = resolveWithin(root, rel);
      } catch {}
      if (!abs) {
        mediaAudio.set(file, false);
        continue;
      }
      const target = fs.existsSync(abs) ? abs : agentFileUrl(rel) || abs;
      probing.add(file);
      execFileAsync('gst-discoverer-1.0', [target], { timeout: 20_000, maxBuffer: 1024 * 1024 })
        .then(({ stdout, stderr }) => mediaAudio.set(file, /audio\s*#\s*\d+/i.test(`${stdout}\n${stderr}`)))
        .catch((err) => {
          if (err.code === 'ENOENT') {
            warn('playout: gst-discoverer-1.0 is not installed; assuming media files have audio');
            mediaAudio.set(file, true);
          } else {
            mediaAudio.set(file, /audio\s*#\s*\d+/i.test(`${err.stdout ?? ''}\n${err.stderr ?? ''}`));
          }
        })
        .finally(() => {
          probing.delete(file);
          scheduleSync();
        });
    }
  }

  /**
   * A screen input or output that names its monitor by a number gets the id of the monitor that has the number now, so
   * it keeps that one when monitors are moved, added or unplugged.
   */
  async function pinMonitors() {
    const screens = monitorsOf(snapshotValue('gst/status'));
    if (!screens.length) return;
    for (const [key, { value }] of [...snapshot]) {
      if (value?.kind !== 'screen' || !/^playout\/(?:input\/[^\/]+|[^\/]+\/output\/[^\/]+)$/.test(key)) continue;
      const display = pinned(screens, value.display ?? OUTPUT_DEFAULTS.display);
      if (typeof display !== 'string' || display === value.display) continue;
      const record = { ...value, display };
      await params.set(key, record);
      setSnapshot(key, record);
    }
  }

  async function syncNow() {
    if (stopped || !replayed) return;
    // An `on` key whose record is gone (a deletion delivered out of order, or replayed after a restart) has no output.
    for (const key of [...snapshot.keys()]) {
      const m = /^(playout\/[^\/]+\/output\/[^\/]+)\/on$/.exec(key);
      if (m && snapshotValue(m[1]) === undefined) await dropOutputOn(key);
    }
    await pinMonitors();
    await composeMultiviews();
    probeMediaFiles();
    for (const [key, { value }] of snapshot) if (value?.kind === 'shader' && typeof value.shader === 'string' && /^playout\/input\/[^\/]+$/.test(key)) void shaders.read(value.shader);
    const active = activeInputs();
    scheduleMediaEnd(active);
    const mixers = new Map();
    for (const [key, m] of machines) mixers.set(key, m.mixer);
    for (const [key, entry] of snapshot) {
      // Layers that have keys but no machine yet (the startup replay is still arriving).
      const m = /^playout\/([^\/]+)\/layer\/([^\/]+)\//.exec(key);
      if (!m || !LAYER_RE.test(m[2])) continue;
      const k = machineKey(m[1], m[2]);
      if (!machines.has(k)) {
        await ensureMachine(m[1], m[2]);
        mixers.set(k, machines.get(k).mixer);
      }
    }
    const res = await derive.sync(snapshot, { mixers, activeInputs: [...active], mediaAudio, shaders: shaders.files, samplers: samplers.running() }).catch((err) => {
      // The hub did not say what it holds. Nothing else would ask again before the next change, and the engine waits for this one.
      if (err.code !== 'offline') setTimeout(scheduleSync, SYNC_AGAIN_MS).unref?.();
      throw err;
    });
    reportProblems(res.problems);
    for (const f of res.failed) warn(`playout: ${f.op} ${f.key} failed: ${f.error}`);
    for (const ev of res.events) bus.publish(ev.key, ev.payload);
    await runTally();
  }

  // ── stingers ──
  // A stinger is a compound take: the record is a preset, the command starts the clip on the reserved top layer
  // and schedules the program take beneath it at the clip's cut point. The layer machine does every take; this
  // block only resolves the plan, waits for the clip's hub-clock origin and runs the two timers.
  const stingerLayer = (c) => String(STINGER_LAYER);
  function clearStingerTimers(token) {
    for (const timer of token.timers ?? []) clearTimeout(timer);
    token.timers = [];
  }
  async function clearStingerLayer(c) {
    if (!hasKeys(c, stingerLayer(c))) return;
    await step(c, stingerLayer(c), { type: 'command', name: 'clear' });
  }
  /** The event shape `event/playout/stinger`: channel, state, file and the cut point when known. */
  function stingerEvent(token, state, { message, code } = {}) {
    const plan = token.plan ?? null;
    const data = { channel: token.channel, state, file: plan?.file ?? token.file ?? '' };
    if (Number.isFinite(plan?.cutPoint)) data.cutPoint = plan.cutPoint / 1000;
    const fields = { level: state === 'failed' ? 'error' : 'info', data, address: `playout/${token.channel}/stinger` };
    if (message) fields.message = message;
    if (code) fields.code = code;
    events?.emit?.('stinger', fields);
  }
  /** The clip's path under the files folder: 400 for a path outside it, 404 for a file no agent has. */
  async function checkStingerFile(file) {
    const rel = stingerRelative(file);
    let abs;
    try {
      abs = resolveWithin(filesDir, rel);
    } catch {
      throw new StingerError('invalid', `file ${JSON.stringify(file)} is outside the files folder`);
    }
    const stat = await fs.promises.stat(abs).catch(() => null);
    if (stat?.isFile()) return rel;
    // Not here: the agent's `/files` answers for a file another agent holds (the engine reads it through there).
    const url = !stat && agentFileUrl(rel);
    const there = url ? await fetch(url, { method: 'HEAD', signal: AbortSignal.timeout(5000) }).catch(() => null) : null;
    if (there?.ok) return rel;
    throw new StingerError('not-found', `no such stinger file: ${file}`);
  }
  /** Drops the active stinger: its timers, its map entry and a `cancelled`/`failed` event. Does not touch the layer. */
  function dropStinger(c, layer = null, state = 'cancelled', opts = {}) {
    const token = stingers.get(c);
    if (!token) return null;
    if (layer !== null) {
      const layerNumber = Number(layer);
      if (layerNumber !== STINGER_LAYER && layerNumber !== token.plan?.layer) return null;
    }
    clearStingerTimers(token);
    token.phase = state;
    stingers.delete(c);
    stingerEvent(token, state, opts);
    return token;
  }
  /**
   * Cancels the active stinger (stop/clear or a newer take on its clip or program layer). The clip's keys are
   * cleared just after the current event, unless a newer stinger already owns the layer.
   */
  function cancelStingerFor(c, layer = null, state = 'cancelled', opts = {}) {
    const token = dropStinger(c, layer, state, opts);
    if (!token) {
      // A start still checking its file has no token yet: a take on the clip layer, on the program layer the
      // preset names, or a clear of all layers is its cancellation. The newest command wins even if it is slower.
      const record = snapshotValue(`playout/${c}/stinger`);
      const target = Number.isInteger(record?.layer) ? record.layer : STINGER_BUS_LAYER;
      const layerNumber = layer === null ? NaN : Number(layer);
      if (layer === null || layerNumber === STINGER_LAYER || layerNumber === target) {
        stingerGenerations.set(c, (stingerGenerations.get(c) ?? 0) + 1);
      }
      return false;
    }
    stingerGenerations.set(c, (stingerGenerations.get(c) ?? 0) + 1);
    void serial(async () => {
      if (stingers.has(c)) return; // a newer stinger started meanwhile
      await clearStingerLayer(c);
      await syncNow();
    }).catch(() => {});
    return true;
  }
  /** Waits for the clip's `live` record to carry its hub-clock first frame and its duration. */
  async function waitForStingerLive(c, token) {
    const end = Date.now() + 4500;
    while (Date.now() < end) {
      if (stingers.get(c) !== token) throw new StingerError('busy', 'the stinger was cancelled');
      const live = snapshotValue(`playout/${c}/layer/${STINGER_LAYER}/live`);
      if (
        isObj(live) &&
        Number.isFinite(live.startedAt) &&
        isObj(live.producer) &&
        live.producer.type === 'media' &&
        Number.isFinite(live.duration) &&
        live.duration > 0
      ) {
        return live;
      }
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
    throw new StingerError('timeout', 'the stinger clip did not report its length');
  }
  /** A failure of the active stinger: clear the clip, emit `failed` once, and leave the program as it was. */
  async function failStinger(token, err) {
    if (stingers.get(token.channel) !== token) return false;
    clearStingerTimers(token);
    stingers.delete(token.channel);
    token.phase = 'failed';
    stingerEvent(token, 'failed', { message: err?.message ?? String(err), code: 'stinger-failed' });
    await clearStingerLayer(token.channel).catch(() => {});
    await syncNow().catch(() => {});
    return true;
  }
  function scheduleStingerTimer(token, at, fn) {
    const delay = Math.max(0, at - now());
    if (delay <= 0) {
      fn();
      return;
    }
    const timer = setTimeout(fn, delay);
    timer.unref?.();
    token.timers.push(timer);
  }
  /** The take beneath the clip: the named producer at the cut point, or the program layer's `play` of its next. */
  async function runStingerCut(token) {
    if (stingers.get(token.channel) !== token || token.cutDone) return;
    token.cutDone = true;
    try {
      const layer = String(token.plan.layer);
      if (token.plan.beneath === null) {
        await step(token.channel, layer, { type: 'command', name: 'play', arg: { transition: token.plan.transition, startAt: token.cutAt } });
      } else {
        await step(token.channel, layer, {
          type: 'take',
          producer: token.beneath,
          transition: token.plan.transition,
          startAt: token.cutAt,
          nextRef: token.beneath,
        });
      }
      await syncNow();
    } catch (err) {
      await failStinger(token, err);
    }
  }
  /** The clip's last frame: clear the stinger layer and report the take. */
  async function finishStinger(token) {
    if (stingers.get(token.channel) !== token) return;
    clearStingerTimers(token);
    // Timer jitter must never let the end run before the cut: the program still changes once.
    if (!token.cutDone && Number.isFinite(token.cutAt)) {
      await runStingerCut(token);
      if (stingers.get(token.channel) !== token) return;
    }
    try {
      await clearStingerLayer(token.channel);
      await syncNow();
    } catch (err) {
      await failStinger(token, err);
      return;
    }
    if (stingers.get(token.channel) !== token) return;
    stingers.delete(token.channel);
    token.phase = 'played';
    stingerEvent(token, 'played');
  }
  /**
   * `playout/@command/stinger`: check the record's clip, stage its `beneath` on the program layer, play the clip
   * on the reserved top layer, then plan the cut and the clear from the clip's live duration and origin. Returns
   * once the clip is on air (the cut and the clear run on timers).
   */
  async function startStinger(arg) {
    const c = commandChannel(arg);
    if (!c) throw fail('not-found', 'no playout channel');
    // The newest invocation wins even when an older one is still checking a file or waiting for its clip.
    const generation = (stingerGenerations.get(c) ?? 0) + 1;
    stingerGenerations.set(c, generation);
    const current = () => stingerGenerations.get(c) === generation;
    // Read the record from KV, not the snapshot: a cue may write the preset and run the command back to back.
    const record = await kv.fetch(`playout/${c}/stinger`);
    if (!isObj(record)) throw fail('not-found', `channel ${c} has no stinger preset`);
    const bad = stingerRecordProblem(record);
    if (bad) throw fail('invalid', `playout/${c}/stinger: ${bad}`);
    let plan;
    try {
      await checkStingerFile(record.file);
      plan = {
        file: record.file,
        layer: Number.isInteger(record.layer) ? record.layer : STINGER_BUS_LAYER,
        beneath: record.beneath ?? null,
        producer: stingerProducer(record.file),
      };
    } catch (err) {
      const e = err instanceof StingerError ? err : new StingerError('failed', err?.message ?? 'the stinger failed');
      stingerEvent({ channel: c, file: record.file, plan: null }, 'failed', { message: e.message, code: 'stinger-failed' });
      throw e;
    }
    // What the program cuts to. A named producer is captured and staged below; a null takes the target's `next`
    // with its `play`, the same path as the PLAY command, so the machine's current next is what airs.
    let beneath = plan.beneath;
    if (beneath === null) {
      const next = await kv.fetch(`playout/${c}/layer/${plan.layer}/next`);
      if (!isObj(next)) {
        const e = new StingerError('invalid', `layer ${c}/${plan.layer} has no next producer to take`);
        stingerEvent({ channel: c, file: plan.file, plan }, 'failed', { message: e.message, code: 'stinger-failed' });
        throw e;
      }
    }
    const token = { channel: c, plan, beneath, phase: 'starting', timers: [], startedAt: null, cutAt: null, endAt: null, cutDone: false };
    try {
      await serial(async () => {
        if (!current()) throw new StingerError('busy', 'a newer stinger command replaced this one');
        dropStinger(c, null, 'cancelled'); // a new command replaces the old one
        stingers.set(c, token);
        // A named beneath is staged as the target's next so its graph preloads while the clip plays.
        if (plan.beneath !== null) await step(c, String(plan.layer), { type: 'set', prop: 'next', value: plan.beneath });
        if (!current()) throw new StingerError('busy', 'the stinger was cancelled');
        await clearStingerLayer(c);
        if (!current()) throw new StingerError('busy', 'the stinger was cancelled');
        await step(c, stingerLayer(c), { type: 'take', producer: plan.producer });
        if (!current()) throw new StingerError('busy', 'the stinger was cancelled');
        await syncNow();
      });
    } catch (err) {
      if (err instanceof StingerError && err.code === 'busy') {
        // A newer command (or a cancel) owns the channel now. Drop our own partial start and its layer, but
        // never a newer stinger's.
        await serial(async () => {
          if (stingers.get(c) !== token) return;
          clearStingerTimers(token);
          stingers.delete(c);
          await clearStingerLayer(c).catch(() => {});
          await syncNow().catch(() => {});
        }).catch(() => {});
        throw fail('busy', err.message);
      }
      if (stingers.get(c) === token) {
        await serial(() => failStinger(token, err));
      } else if (!stingers.has(c)) {
        await serial(async () => {
          clearStingerTimers(token);
          await clearStingerLayer(c).catch(() => {});
          await syncNow().catch(() => {});
          stingerEvent(token, 'failed', { message: err?.message ?? String(err), code: 'stinger-failed' });
        }).catch(() => {});
      }
      throw fail(codeOf(err?.code), err?.message ?? 'the stinger failed');
    }
    let live;
    try {
      live = await waitForStingerLive(c, token);
    } catch (err) {
      await serial(() => failStinger(token, err));
      throw fail(err.code ? codeOf(err.code) : 'timeout', err.message);
    }
    try {
      plan = planStinger(record, { durationMs: Math.round(live.duration * 1000), startedAt: live.startedAt });
    } catch (err) {
      const e = err instanceof StingerError ? err : new StingerError('failed', err?.message ?? 'the stinger failed');
      await serial(() => failStinger(token, e));
      throw e;
    }
    token.plan = plan;
    token.startedAt = live.startedAt;
    token.phase = 'playing';
    token.cutAt = plan.cutAt;
    token.endAt = plan.endAt;
    scheduleStingerTimer(token, token.cutAt, () => enqueue(() => runStingerCut(token)));
    scheduleStingerTimer(token, token.endAt, () => enqueue(() => finishStinger(token)));
    return { channel: c, state: 'started', file: plan.file, cutPoint: plan.cutPoint / 1000, duration: plan.durationMs / 1000, startedAt: live.startedAt };
  }


  // ── engine statuses and events ──
  // What the engine can build (`gst/status`) shapes the records (the master processor, the encoders): while the
  // engine is up but has not written it yet (a hub that restarted under a running engine), the first derive waits.
  let onEngineStatus = null;
  const offs = [
    ...['gst/producer/*/status', 'gst/consumer/*/status', 'gst/channel/*/status'].map((pattern) =>
      kv.watch(pattern, (key, value, meta) => {
        // End of stream is the status turning `eos` (not a replayed one: that clip ended before this backend).
        const ended = value?.eos === true && snapshot.get(key)?.value?.eos !== true && !meta?.initial;
        setSnapshot(key, value, finite(meta?.updated) ?? now());
        const target = layerGraphOf(key);
        if (target) graphStates.set(`${machineKey(target.channel, target.layer)}.${target.side}`, { state: value?.state ?? null, duration: finite(value?.duration) });
        // An input's or output's status is derived from it (derive.js); a layer side's drives its machine.
        if (target && (machines.has(machineKey(target.channel, target.layer)) || hasKeys(target.channel, target.layer))) {
          void enqueue(async () => {
            await step(target.channel, target.layer, { type: 'graph', side: target.side, state: value?.state ?? null, duration: finite(value?.duration) });
            if (ended) await step(target.channel, target.layer, { type: 'eos', side: target.side });
          });
        } else {
          scheduleSync();
        }
      }),
    ),
    kv.watch('gst/status', (_key, value, meta) => {
      setSnapshot('gst/status', value, finite(meta?.updated) ?? now());
      if (value !== undefined) onEngineStatus?.();
      scheduleSync();
    }),
    kv.watch('gst/devices', (_key, value, meta) => {
      setSnapshot('gst/devices', Array.isArray(value) ? value : [], finite(meta?.updated) ?? now());
      scheduleSync();
    }),
    // The Media extension's channel records: the input picker's catalog (`playout/@schema`) and the Inputs
    // Inspector read them; a media input itself follows `media/<ch>/live`, which the `*/live` watches below carry.
    kv.watch('channel/media/*', (key, value, meta) => setSnapshot(key, value, finite(meta?.updated) ?? now())),
    // A media input follows a Media channel's live record (a key outside playout): keep it in the snapshot.
    kv.watch('media/*/live', mediaLive),
    samplers.watch(),
    bus.subscribe('event/*/file', (event, key) => shaders.changed(String(key).split('/')[1], event?.data)),
  ];
  await Promise.all(offs.map((off) => off.ready ?? Promise.resolve()));

  function mediaLive(key, value, meta) {
    const channel = String(key).split('/')[1];
    const file = typeof value?.file === 'string' && value.file ? value.file : null;
    const previous = mediaLiveFiles.get(channel);
    mediaLiveFiles.set(channel, file);
    if (previous && previous !== file) void enqueue(() => rebuildMedia(channel));
    setSnapshot(key, value, finite(meta?.updated) ?? now());
    scheduleSync();
  }

  // ── record lifecycle: playout/@create and playout/@remove ──
  const inputEntries = () =>
    [...snapshot]
      .filter(([key, entry]) => /^playout\/input\/[^\/]+$/.test(key) && isObj(entry.value))
      .map(([key, entry]) => [key.split('/')[2], entry.value]);
  const outputEntries = (channel) =>
    [...snapshot]
      .filter(([key, entry]) => {
        const m = /^playout\/([^\/]+)\/output\/([^\/]+)$/.exec(key);
        return m && m[1] === channel && isObj(entry.value);
      })
      .map(([key, entry]) => [key.split('/')[3], entry.value]);
  const schemaForRecord = (key) => schemas.entry(key);
  /**
   * What a channel or an output holds in keys of its own (`<base>/…`) that a client may write: they go with its record, and come
   * back with it. Not what this backend keeps by itself: the layers of a multiview, and the clip of a stinger.
   */
  const heldUnder = (base) =>
    params.entries(`${base}/`).filter(([key]) => {
      const schema = schemas.entry(key)?.schema;
      if (!schema || isReadOnly(schema) || schema.persist === false) return false;
      const k = parseKey(key);
      return k?.kind !== 'layer' || (Number(k.layer) < STINGER_LAYER && !isMultiview(channels.get(k.channel)));
    });
  /** Refuses (`busy`) when a record's own keys are no longer `held`, as the request that this one takes back left them. */
  const unchangedUnder = (base, name, held) => {
    if (Array.isArray(held) && !isDeepStrictEqual(new Map(heldUnder(base)), new Map(held))) throw fail('busy', `${name} was used since`);
  };
  /** Writes back what a removed record held. A value that does not work any more is reported and left out. */
  async function putBack(base, held) {
    for (const entry of Array.isArray(held) ? held : []) {
      const [key, value] = Array.isArray(entry) ? entry : [];
      if (typeof key !== 'string' || !key.startsWith(`${base}/`) || value === undefined || isReadOnly(schemas.entry(key)?.schema)) continue;
      try {
        await params.set(key, value);
        setSnapshot(key, value);
      } catch (err) {
        warn(`playout: ${key}: ${err.message}`);
        events?.error?.('error', err, { address: key });
      }
    }
  }
  /** The keys that put an input on a layer (in-use.js, on what this backend holds). */
  const usesOf = async (key) => {
    const fetchEntries = async (pattern) => new Map([...snapshot].filter(([k]) => matchKey(pattern, k)));
    return (await usedBy(key, { fetchEntries })).map((use) => use.key);
  };
  async function createRecord(arg = {}) {
    const type = arg.type;
    if (type === 'input') {
      const kind = arg.kind;
      const channel = typeof arg.channel === 'string' && arg.channel ? arg.channel : null;
      let mediaChannelRecord = null;
      if (kind === 'media') {
        if (!channel) throw fail('not-found', 'a media input needs a media channel');
        mediaChannelRecord = snapshotValue(`channel/media/${channel}`) ?? (await kv.fetch(`channel/media/${channel}`));
        if (!isObj(mediaChannelRecord)) throw fail('not-found', `no media channel "${channel}"`);
      }
      let pageChannel = null;
      if (kind === 'page') {
        if (!isObj(arg.output) || typeof arg.output.url !== 'string' || !arg.output.url) throw fail('invalid', 'a page input needs an output URL');
        if (typeof arg.output.extension === 'string' && typeof arg.output.channel === 'string' && arg.output.channel) {
          pageChannel = await kv.fetch(`channel/${arg.output.extension}/${arg.output.channel}`);
        }
      }
      const made = createInput({
        kind,
        name: typeof arg.name === 'string' && arg.name ? arg.name : undefined,
        channel,
        mediaChannelRecord,
        output: arg.output,
        pageChannel,
        devices: (Array.isArray(snapshotValue('gst/devices')) ? snapshotValue('gst/devices') : []).map((d) =>
          isObj(d) && typeof d.id === 'string' && d.id ? { id: d.id, modes: Array.isArray(d.modes) ? d.modes : deviceModes(d.caps) } : d,
        ),
        screens: monitorsOf(snapshotValue('gst/status')),
        existing: inputEntries(),
        schema: schemaForRecord('playout/input/x'),
      });
      check(made.record, { key: made.key, own: false });
      await params.set(made.key, made.record, { create: true });
      setSnapshot(made.key, made.record);
      await syncNow();
      const undoTitle = typeof arg.undoTitle === 'string' && arg.undoTitle ? arg.undoTitle : made.record.name || made.id;
      return {
        type,
        ...made,
        undo: { request: 'playout/@remove', data: { type, id: made.id, expect: made.record, uses: [], undoTitle }, title: undoTitle, unused: made.key },
      };
    }
    if (type === 'output') {
      const channel = typeof arg.channel === 'string' && arg.channel ? arg.channel : null;
      if (!channel) throw fail('invalid', 'an output needs a channel');
      if (!channels.has(channel)) throw fail('not-found', `no channel "${channel}"`);
      const made = createOutput({
        channel,
        kind: arg.kind,
        name: typeof arg.name === 'string' && arg.name ? arg.name : undefined,
        screens: monitorsOf(snapshotValue('gst/status')),
        existing: outputEntries(channel),
        schema: schemaForRecord(`playout/${channel}/output/x`),
      });
      check(made.record, { key: made.key, own: false });
      await params.set(made.key, made.record, { create: true });
      setSnapshot(made.key, made.record);
      await syncNow();
      const undoTitle = typeof arg.undoTitle === 'string' && arg.undoTitle ? arg.undoTitle : made.record.name || made.id;
      return {
        type,
        channel,
        ...made,
        undo: { request: 'playout/@remove', data: { type, id: made.id, channel, expect: made.record, held: [], undoTitle }, title: undoTitle, unused: made.key },
      };
    }
    if (type === 'channel') {
      const made = createChannel({
        name: typeof arg.name === 'string' && arg.name ? arg.name : undefined,
        preset: arg.preset,
        existing: [...channels],
        schema: schemaForRecord('channel/playout/x'),
      });
      check(made.record, { key: made.key, own: false });
      await params.set(made.key, made.record, { create: true });
      channels.set(made.id, made.record);
      setSnapshot(made.key, made.record);
      await syncNow();
      const undoTitle = typeof arg.undoTitle === 'string' && arg.undoTitle ? arg.undoTitle : made.record.name || made.id;
      return {
        type,
        ...made,
        undo: { request: 'playout/@remove', data: { type, id: made.id, expect: made.record, held: [], undoTitle }, title: undoTitle, unused: made.key },
      };
    }
    throw fail('invalid', `unknown record type ${JSON.stringify(type)}`);
  }
  /**
   * Removes a record with everything it holds. As an undo or a redo the request also says how things were left, and is refused
   * (`busy`) when they changed since: `expect` the record, `held` its own keys, `uses` the layers that had the input.
   */
  async function removeRecord(arg = {}) {
    const type = arg.type;
    const id = typeof arg.id === 'string' ? arg.id : '';
    if (!id) throw fail('invalid', 'which record to remove?');
    const unchanged = (key, record, expect) => {
      if (!isObj(expect)) return;
      if (!isDeepStrictEqual(snapshotValue(key), expect)) throw fail('busy', `${record} changed since`);
    };
    if (type === 'input') {
      const key = `playout/input/${id}`;
      const record = snapshotValue(key);
      if (record === undefined) throw fail('not-found', `no input "${id}"`);
      unchanged(key, `input ${id}`, arg.expect);
      if (Array.isArray(arg.uses) && (await usesOf(key)).some((use) => !arg.uses.includes(use))) throw fail('busy', `input "${id}" is used by a layer`);
      await params.delete(key);
      setSnapshot(key, undefined);
      await syncNow();
      const undoTitle = typeof arg.undoTitle === 'string' && arg.undoTitle ? arg.undoTitle : record.name || id;
      return { type, id, undo: { request: 'playout/@restore', data: { type, id, record, undoTitle }, title: undoTitle } };
    }
    if (type === 'output') {
      const channel = typeof arg.channel === 'string' ? arg.channel : '';
      if (!channel) throw fail('invalid', 'an output needs a channel');
      const key = `playout/${channel}/output/${id}`;
      const record = snapshotValue(key);
      if (record === undefined) throw fail('not-found', `no output "${channel}/${id}"`);
      unchanged(key, `output ${channel}/${id}`, arg.expect);
      unchangedUnder(key, `output "${channel}/${id}"`, arg.held);
      const held = heldUnder(key);
      await params.delete(key);
      setSnapshot(key, undefined);
      // The output's `on` goes with its record; its derived `status` goes on the next sync.
      await dropOutputOn(`${key}/on`);
      await syncNow();
      const undoTitle = typeof arg.undoTitle === 'string' && arg.undoTitle ? arg.undoTitle : record.name || id;
      return { type, channel, id, undo: { request: 'playout/@restore', data: { type, id, channel, record, held, undoTitle }, title: undoTitle } };
    }
    if (type === 'channel') {
      const key = `channel/playout/${id}`;
      const record = channels.get(id);
      if (!record) throw fail('not-found', `no channel "${id}"`);
      unchanged(key, `channel ${id}`, arg.expect);
      unchangedUnder(`playout/${id}`, `channel "${id}"`, arg.held);
      const held = heldUnder(`playout/${id}`);
      // A channel's record owns everything under playout/<id>/**: remove its keys, then the record itself.
      for (const under of [...snapshot.keys()].filter((k) => k.startsWith(`playout/${id}/`))) {
        await params.delete(under);
        setSnapshot(under, undefined);
      }
      channels.delete(id);
      stingerGenerations.delete(id);
      dropStinger(id, null, 'cancelled');
      for (const key of [...machines.keys()]) if (splitMachineKey(key)[0] === id) machines.delete(key);
      await params.delete(key);
      setSnapshot(key, undefined);
      await syncNow();
      const undoTitle = typeof arg.undoTitle === 'string' && arg.undoTitle ? arg.undoTitle : record.name || id;
      return { type, id, undo: { request: 'playout/@restore', data: { type, id, record, held, undoTitle }, title: undoTitle } };
    }
    throw fail('invalid', `unknown record type ${JSON.stringify(type)}`);
  }
  /** Puts back what `removeRecord` removed: the record, then the keys it held. */
  async function restoreRecord({ type, id, channel, record, held, undoTitle } = {}) {
    if (!isObj(record)) throw fail('invalid', 'no record to restore');
    let left; // how it is now, for the redo
    if (typeof id !== 'string' || !isId(id)) throw fail('invalid', `invalid ${type} id ${JSON.stringify(id)}`);
    if (type === 'input') {
      const key = `playout/input/${id}`;
      if (snapshotValue(key) !== undefined) throw fail('exists', `input "${id}" exists`);
      check(record, { key, own: false });
      await params.set(key, record, { create: true });
      setSnapshot(key, record);
      await syncNow();
      left = { uses: await usesOf(key) };
    } else if (type === 'output') {
      const ch = typeof channel === 'string' ? channel : '';
      if (!ch || !channels.has(ch)) throw fail('not-found', `no channel "${ch}"`);
      const key = `playout/${ch}/output/${id}`;
      if (snapshotValue(key) !== undefined) throw fail('exists', `output "${ch}/${id}" exists`);
      check(record, { key, own: false });
      await params.set(key, record, { create: true });
      setSnapshot(key, record);
      await putBack(key, held);
      await syncNow();
      left = { held: heldUnder(key) };
    } else if (type === 'channel') {
      const key = `channel/playout/${id}`;
      if (channels.has(id)) throw fail('exists', `channel "${id}" exists`);
      check(record, { key, own: false });
      await params.set(key, record, { create: true });
      channels.set(id, record);
      setSnapshot(key, record);
      await putBack(`playout/${id}`, held);
      // The layers start from their keys, as they do when this backend starts.
      const layers = new Set([...snapshot.keys()].map(parseKey).filter((k) => k?.kind === 'layer' && k.channel === id).map((k) => k.layer));
      for (const layer of layers) await ensureMachine(id, layer);
      await syncNow();
      left = { held: heldUnder(`playout/${id}`) };
    } else throw fail('invalid', `unknown record type ${JSON.stringify(type)}`);
    const label = typeof undoTitle === 'string' && undoTitle ? undoTitle : record?.name || id;
    return {
      type,
      id,
      ...(channel ? { channel } : {}),
      record,
      undo: { request: 'playout/@remove', data: { type, id, channel, expect: snapshotValue(type === 'channel' ? `channel/playout/${id}` : type === 'input' ? `playout/input/${id}` : `playout/${channel}/output/${id}`), ...left, undoTitle: label }, title: label },
    };
  }
  // ── commands ──
  const firstChannel = () => [...channels.entries()].sort(([, a], [, b]) => (a.order ?? 0) - (b.order ?? 0))[0]?.[0] ?? null;
  /**
   * The channel a command names. No `channel` means the first one by order (a single-channel show needs no
   * argument); a name that is not in the channel list is a 404, never a silent command on some other channel.
   */
  const namedChannel = (arg) => {
    if (arg?.channel === undefined || arg?.channel === null) return null;
    if (typeof arg.channel === 'string' && channels.has(arg.channel)) return arg.channel;
    throw fail('not-found', `channel ${JSON.stringify(arg.channel)} does not exist`);
  };
  const commandChannel = (arg) => namedChannel(arg) ?? firstChannel();
  const commandLayer = (arg) => {
    if (Number.isInteger(arg?.layer) && arg.layer >= 1) return String(arg.layer);
    throw fail('invalid', 'a layer is required');
  };
  async function layerCommand(name, arg) {
    const c = commandChannel(arg);
    if (!c) throw fail('not-found', 'no playout channel');
    const n = commandLayer(arg);
    if (!hasKeys(c, n)) throw fail('not-found', `layer ${c}/${n} does not exist`);
    await step(c, n, { type: 'command', name, arg });
    // A take or a stop/clear on the stinger's clip layer or its program layer wins over the stinger.
    if (name === 'play' || name === 'cut' || name === 'stop' || name === 'clear') cancelStingerFor(c, Number(n), 'cancelled');
    await syncNow();
    return { channel: c, layer: Number(n) };
  }

  // ── multiviews ──
  /** The transform of a cell: the picture contained in it, at full opacity. It fills the cell while its shape is unknown. */
  function cellTransform(channel, rect, producer) {
    const aspect = sourceAspect(producer, {
      input: (id) => snapshotValue(`playout/input/${id}`),
      status: (id) => snapshotValue(`playout/input/${id}/status`),
      devices: snapshotValue('gst/devices'),
    });
    const { x, y, width, height } = containRect(rect, aspect, channel.width, channel.height);
    return { x, y, width, height, opacity: 1 };
  }

  const overlayUrl = (c) => `/n/playout/overlay.html?channel=${encodeURIComponent(c)}`;

  /** The inputs in the operator's order. */
  const orderedInputs = () =>
    [...snapshot]
      .filter(([key, entry]) => /^playout\/input\/[^\/]+$/.test(key) && isObj(entry.value))
      .map(([key, entry]) => ({ id: key.slice('playout/input/'.length), record: entry.value }))
      .sort(
        (a, b) =>
          (Number(a.record.order) || 0) - (Number(b.record.order) || 0) ||
          String(a.record.name ?? a.id).localeCompare(String(b.record.name ?? b.id)) ||
          a.id.localeCompare(b.id),
      );

  /** Writes what differs from `want` (`producer`, `label`, `transform`) on one layer, and turns the layer on. */
  async function keepLayer(c, n, want) {
    const stored = (prop) => snapshotValue(`${layerPrefix(c, n)}${prop}`);
    if (!isDeepStrictEqual(stored('producer'), want.producer)) await step(c, n, { type: 'take', producer: want.producer });
    if (stored('on') === false) await step(c, n, { type: 'set', prop: 'on', value: true });
    for (const prop of ['label', 'transform']) {
      if (want[prop] !== undefined && !isDeepStrictEqual(stored(prop), want[prop])) await step(c, n, { type: 'set', prop, value: want[prop] });
    }
  }
  async function emptyLayer(c, n) {
    if (['producer', 'next', 'label', 'transform'].some((prop) => snapshot.has(`${layerPrefix(c, n)}${prop}`))) {
      await step(c, n, { type: 'command', name: 'clear' });
    }
  }

  /**
   * Bring a multiview channel in step with the inputs: input n on layer n, in the operator's order, then the overlay
   * page. Only what differs is written, so the pictures that stay where they are run on untouched. Its layers 1…17
   * belong to it: what somebody else puts there is replaced.
   */
  async function composeMultiview(c, record) {
    const inputs = orderedInputs();
    const layout = resolveLayout(record.multiview, inputs.length);
    const rects = layoutCells(layout);
    for (let i = 0; i < OVERLAY_LAYER - 1; i += 1) {
      const n = String(i + 1);
      if (!rects[i] || !inputs[i]) {
        await emptyLayer(c, n);
        continue;
      }
      const producer = { type: 'input', input: inputs[i].id };
      await keepLayer(c, n, { producer, label: inputs[i].record.name || inputs[i].id, transform: cellTransform(record, rects[i], producer) });
    }
    // The page needs the engine's browser source; without one the panel draws the names itself. While no engine has
    // said what it can do, the layer stays as it is.
    const engine = snapshotValue('gst/status');
    const overlay = record.overlay === true && typeof engine?.browser === 'string' && engine.browser !== '';
    const n = String(OVERLAY_LAYER);
    if (overlay) await keepLayer(c, n, { producer: { type: 'page', url: overlayUrl(c) }, transform: { ...FULL_FRAME } });
    else if (engine !== undefined || record.overlay !== true) await emptyLayer(c, n);
    return { channel: c, layout, inputs: Math.min(inputs.length, rects.length), layers: rects.length, overlay };
  }

  /** Every multiview channel, before each derive: a failure is that channel's alone. */
  async function composeMultiviews() {
    for (const [c, record] of [...channels]) {
      if (!isMultiview(record)) continue;
      try {
        await composeMultiview(c, record);
      } catch (err) {
        warn(`playout: multiview ${c}: ${err.message}`);
      }
    }
  }

  /**
   * `multiview`: make a channel a multiview, or change the layout or overlay of one. Without a `channel` it is the
   * first multiview there is, else the channel `multiview`, created when missing. From then on it keeps itself. The
   * picture is an ordinary playout channel, for its `view` page and every output. A channel that feeds the tally is a
   * program: its layers are not taken over.
   */
  async function runMultiview(arg) {
    const first = [...channels].filter(([, rec]) => isMultiview(rec)).sort(([, a], [, b]) => (a.order ?? 0) - (b.order ?? 0))[0]?.[0];
    const c = typeof arg?.channel === 'string' && arg.channel ? arg.channel : (first ?? 'multiview');
    if (!isId(c)) throw fail('invalid', `invalid channel id "${c}"`);
    if (arg?.layout !== undefined && arg.layout !== AUTO_LAYOUT && !isLayout(arg.layout)) {
      throw fail('invalid', `unknown layout ${JSON.stringify(arg.layout)} (one of ${[AUTO_LAYOUT, ...layoutNames].join(', ')})`);
    }
    const current = channels.get(c);
    if (current?.tally === true && !isMultiview(current)) {
      throw fail('invalid', `channel "${c}" is a program (it feeds the tally), not a multiview`);
    }
    const order = [...channels.values()].reduce((max, rec) => Math.max(max, Number.isInteger(rec?.order) ? rec.order + 1 : 0), 0);
    const base = current ?? { ...DEFAULT_CHANNEL, name: c === 'multiview' ? 'Multiview' : c, tally: false, order };
    const record = {
      ...base,
      multiview: arg?.layout ?? (isMultiview(base) ? base.multiview : AUTO_LAYOUT),
      overlay: typeof arg?.overlay === 'boolean' ? arg.overlay : (base.overlay ?? true),
    };
    if (!isDeepStrictEqual(record, current)) {
      await params.set(`channel/playout/${c}`, record);
      // The handler above runs in its turn, and this command goes on at once.
      channels.set(c, record);
      setSnapshot(`channel/playout/${c}`, record);
    }
    const result = await composeMultiview(c, record);
    await syncNow();
    return result;
  }

  /** `clear`: every layer of the channel, or only the named one (its clip's stinger is cancelled first). */
  async function clearLayers(arg) {
    const c = commandChannel(arg);
    if (!c) throw fail('not-found', 'no playout channel');
    const list = arg?.layer !== undefined ? [commandLayer(arg)] : [...new Set([...snapshot.keys()].filter((k) => k.startsWith(`playout/${c}/layer/`)).map((k) => k.split('/')[3]))];
    cancelStingerFor(c, arg?.layer !== undefined ? Number(list[0]) : null, 'cancelled');
    for (const n of list) if (hasKeys(c, n)) await step(c, n, { type: 'command', name: 'clear' });
    await syncNow();
    return { channel: c, layers: list.map(Number) };
  }

  /** `stopOutputs`: every channel's outputs, or one named channel's. A named channel must exist. */
  async function stopAllOutputs(arg) {
    const wanted = namedChannel(arg); // null: every channel
    const keys = [...snapshot.keys()].filter((k) => {
      const m = /^playout\/([^\/]+)\/output\/[^\/]+\/on$/.exec(k);
      return m && (!wanted || m[1] === wanted);
    });
    for (const key of keys) if (snapshotValue(key) === true) await params.set(key, false);
    await syncNow();
    return { outputs: keys.length };
  }

  // Every mutation command is one serial task: commands queue with the handlers, ticks and statuses instead of
  // racing them, and a failure (including a failed key write) rejects the request instead of being swallowed.
  const commandRuns = {
    multiview: (arg) => serial(() => runMultiview(arg)),
    play: (arg) => serial(() => layerCommand('play', arg)),
    cut: (arg) => serial(() => layerCommand('cut', arg)),
    stop: (arg) => serial(() => layerCommand('stop', arg)),
    pause: (arg) => serial(() => layerCommand('pause', arg)),
    stinger: (arg) => startStinger(arg), // it queues its start and cleanup phases; waiting for the clip stays outside
    clear: (arg) => serial(() => clearLayers(arg)),
    stopOutputs: (arg) => serial(() => stopAllOutputs(arg)),
    ...tracks.commands,
  };
  await ctx.commands.registerAll(commandRuns); // the host stops serving them on shutdown

  // ── playout/@schema: the pickers' ids and the producer fields per type (x-ui.remote) ──
  const schemaState = () => {
    const inputs = [...snapshot]
      .filter(([key]) => /^playout\/input\/[^\/]+$/.test(key))
      .map(([key, entry]) => [key.split('/')[2], entry.value]);
    const byLayer = new Map();
    for (const key of snapshot.keys()) {
      const m = /^playout\/([^\/]+)\/layer\/([^\/]+)\/([^\/]+)$/.exec(key);
      if (!m) continue;
      if (!byLayer.has(m[1])) byLayer.set(m[1], new Map());
      const layers = byLayer.get(m[1]);
      if (!layers.has(m[2])) layers.set(m[2], new Set());
      layers.get(m[2]).add(m[3]);
    }
    const devices = Array.isArray(snapshotValue('gst/devices')) ? snapshotValue('gst/devices') : [];
    const media = [...snapshot]
      .filter(([key]) => /^channel\/media\/[^\/]+$/.test(key))
      .map(([key, entry]) => [key.split('/')[2], entry.value]);
    return { inputs, channels: [...channels], devices, layers: byLayer, media };
  };
  const stopSchema = bus.serve('playout/@schema', (req) => schemaReply(manifest, req, schemaState()));
  const stopSources = bus.serve('playout/@sources', (req) => sourceChoices(req ?? {}, schemaState()));
  // `playout/@shader { file? }`: the included shaders, and of a file what it is and the form of its parameters, or its `error`.
  const stopShader = bus.serve('playout/@shader', async (req) => {
    const included = includedShaders();
    if (typeof req?.file !== 'string' || !req.file) return { included };
    const { isf, error } = await shaders.read(req.file);
    return error ? { included, error } : { included, schema: isfSchema(isf), description: isf.description, credit: isf.credit };
  });
  await Promise.all([stopSchema.ready, stopSources.ready, stopShader.ready]);

  // ── WHEP: the hub's /playout/whep mount → a `playout=wr=<target>` graph → gst/@webrtc/offer ──
  // The primitive status is in the snapshot (the `gst/*/status` watch above); a request waits for it,
  // because the engine builds a graph a moment after the key is written.
  async function waitForGraph(id, timeout = 4000) {
    const key = `gst/consumer/${id}/status`;
    const end = Date.now() + timeout;
    while (Date.now() < end) {
      const status = snapshotValue(key);
      if (status?.state === 'error') {
        const message = typeof status.error === 'string' ? status.error : status.error?.message;
        throw new WhepError(502, `the WHEP graph ${id} failed: ${message ?? 'error'}`);
      }
      if (status?.state === 'playing' || status?.state === 'paused') return true;
      await new Promise((resolve) => setTimeout(resolve, 50));
    }
    throw new WhepError(503, `the WHEP graph ${id} did not start`);
  }

  whep = createWhep({
    put: (key, value) => kv.put(key, value),
    deleteKey: (key) => kv.delete(key),
    request: (key, payload) => bus.request(wireKey(node, key), payload),
    waitForGraph,
    status: () => snapshotValue('gst/status'),
    state: () => ({
      // A viewer may name a channel by its id or its display name ("Main"): the id is what the derived
      // `ch=<id>=v` and the layer machine keys use.
      channelId: (key) => {
        if (channels.has(key)) return key;
        const wanted = String(key ?? '').toLowerCase();
        let match = null;
        let order = Infinity;
        for (const [id, record] of channels) {
          if (String(record?.name ?? '').toLowerCase() !== wanted) continue;
          const own = Number(record?.order);
          const at = Number.isFinite(own) ? own : Infinity;
          if (match === null || at < order) {
            match = id;
            order = at;
          }
        }
        return match ?? key;
      },
      channel: (id) => channels.get(id),
      // The machine's mixer entry says which graph side carries the picture (`front`) and what each side holds.
      layer: (channel, layer) => machines.get(machineKey(channel, layer))?.mixer,
      input: (id) => snapshotValue(`playout/input/${id}`),
    }),
    // A direct input preview is a reference: keep that input running while the multiview watches it. The WHEP
    // table owns the viewer set (pending while a graph opens, then the graph itself), so it is released again
    // when the last viewer leaves instead of keeping every camera running for the backend's life.
    requestInput: async () => {
      await serial(syncNow);
    },
    onInputsChange: () => scheduleSync(),
    log: (message) => log(message),
  });
  offs.push(bus.alive(wireKey(node, SESSION_TOKENS), (token, alive) => whep.sessionAlive(token.split('/').at(-1), alive)));
  // A previous backend run's `wr` graphs have no viewers: their sessions died with it.
  await kv.keys('gst/consumer/**').then((keys) => whep.sweep(keys)).catch((err) => warn(`playout: WHEP sweep: ${err.message}`));

  const stopHttp =
    typeof bus.serve === 'function'
      ? bus.serve(
          'ext/playout/@http',
          handle(whepRoutes(whep), (err, req) => {
            const status = typeof err?.status === 'number' ? err.status : 500;
            if (status >= 500) warn(`playout: WHEP ${req.method} ${req.path}: ${err.message}`);
          }),
        )
      : null;
  if (stopHttp?.ready) await stopHttp.ready;

  // ── the clock: a transition or a fade may have run out ──
  timer = setInterval(() => {
    void enqueue(async () => {
      let changed = false;
      for (const [key, m] of machines) {
        const r = stepLayer(m.state, { type: 'tick' }, now());
        const next = r.state;
        // Tick almost never changes anything; only touch the machine when it does.
        if (r.changes.length || JSON.stringify(r.mixer) !== JSON.stringify(m.mixer)) {
          m.state = next;
          m.mixer = r.mixer;
          await applyChanges(m.channel, m.layer, r.changes);
          changed = true;
        }
      }
      if (changed) await syncNow();
    });
  }, 100);
  timer.unref?.();

  // A stinger in flight when the backend died left its clip layer restored by the startup replay; its cut and
  // clear timers died with the process. Clear that clip once the replay has settled, so an old stinger cannot
  // stay on top of the program forever (the program itself stays where the last take left it).
  const staleTimer = setTimeout(() => {
    void serial(async () => {
      for (const c of channels.keys()) {
        if (stingers.has(c) || !hasKeys(c, stingerLayer(c))) continue;
        await step(c, stingerLayer(c), { type: 'command', name: 'clear' });
        const record = snapshotValue(`playout/${c}/stinger`);
        stingerEvent({ channel: c, file: isObj(record) ? record.file : '', plan: null }, 'cancelled');
      }
      await syncNow();
    }).catch(() => {});
  }, 2000);
  staleTimer.unref?.();

  // The replay (the host's own later params.start() is then a no-op): the channels first, then the saved keys, which
  // restart the layer machines; the first derive follows, on the whole snapshot, and adopts what the engine already runs.
  await params.start();
  // Only now: before the replay there seem to be no records, and a new one would get the id, and the place, of a saved one.
  const lifecycle = [
    ['playout/@create', createRecord],
    ['playout/@remove', removeRecord],
    ['playout/@restore', restoreRecord],
  ].map(([key, fn]) => bus.serve(key, (arg) => serial(() => fn(arg))));
  await Promise.all(lifecycle.map((stop) => stop?.ready));
  const begin = () => {
    if (replayed || stopped) return;
    replayed = true;
    onEngineStatus = null;
    enqueue(syncNow);
  };
  // Is an engine on its way? Any live agent's ext/gst/<agent> record that says so.
  const [records, zids] = await Promise.all([
    kv.keys('ext/gst/*').catch(() => []).then((keys) => Promise.all(keys.map((key) => kv.fetch(key).catch(() => null)))),
    liveAgents((pattern, fn) => bus.alive(pattern, fn)),
  ]);
  const engines = liveRecords(records, zids);
  if (snapshot.has('gst/status') || !engines.some((engine) => ['starting', 'restarting', 'running'].includes(engine?.status))) begin();
  else {
    onEngineStatus = begin;
    setTimeout(begin, ENGINE_STATUS_WAIT_MS).unref?.();
  }

  await tracks.start();

  log(`playout channels: ${[...channels.keys()].join(', ') || 'none'} (engine node ${node})`);

  return () => {
    stopped = true;
    if (timer) clearInterval(timer);
    if (startTimer) clearTimeout(startTimer);
    if (staleTimer) clearTimeout(staleTimer);
    for (const token of stingers.values()) clearStingerTimers(token);
    stingers.clear();
    for (const off of offs) off?.();
    stopSchema?.();
    stopSources?.();
    stopShader?.();
    for (const stop of lifecycle) stop?.();
    stopHttp?.();
    // Viewers are told, and the `wr` graphs are removed at once instead of after their grace period.
    void whep.closeAll().catch((err) => warn(`playout: WHEP shutdown: ${err.message}`));
    return tracks.stop();
  };
}
