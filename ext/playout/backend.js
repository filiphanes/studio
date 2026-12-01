/**
 * Playout backend (GSTREAMER.md §2.5, T20–T29): the wiring of the playout state model to the `gst` engine.
 *
 * Clients write `playout.<c>.layer.<n>.*`, `playout.<c>.master|masterProcessor|output.*` and
 * `playout.input.<i>`; this backend checks every write (see server/interface.js), keeps the layer state machines
 * (server/layer.js), derives the `gst.producer.*`, `gst.channel.*` and `gst.consumer.*` keys (server/derive.js
 * with the pure builders) and writes back the read-only records: `…layer.<n>.live`, `playout.<c>.live`,
 * `playout.input.<i>.tally`, `playout.<c>.output.<o>.status` and `playout.engine`.
 *
 * Recovery (§2.2): the engine replays the three primitive namespaces on its own; this backend replays its
 * persisted keys, restarts the layer machines from them and adopts the `gst.*` keys it already owns, so a restart
 * writes only what changed. A primitive status routes to the input/output status record; a layer producer status
 * and EOS are fed to the layer machine (the engine reports the sides' readiness and the clip duration).
 */
import fs from 'node:fs';
import path from 'node:path';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { isReadOnly } from '../../public/schema-registry.js';
import { handle } from '../../sdk/node/ext-http.js';
import { mediaElapsed, mediaKindOfFile, mediaLimit } from '../../public/media-channel.js';
import { ease } from './easing.js';
import { createDerive, eventFor, eventNews, statusTarget } from './server/derive.js';
import { parseDeviceMode } from './server/templates.js';
import { createSchemas, DEFAULT_CHANNEL, engineRecord, ID_RE, LAYER_RE, parseKey, schemaReply, seedChannels, writeProblem } from './server/interface.js';
import { FULL_FRAME, isLayout, isOverlayPage, layoutCells, layoutNames, OVERLAY_LAYER, producerLabel } from './multiview.js';
import { startLayer, stepLayer } from './server/layer.js';
import { planStinger, StingerError, stingerProducer, stingerRecordProblem, stingerRelative, STINGER_BUS_LAYER, STINGER_LAYER } from './server/stinger.js';
import { diffOutputs, tallyOutputs } from './server/tally.js';
import { inputHold } from './server/transport.js';
import { createWhep, WhepError, whepRoutes } from './server/whep.js';

const manifest = JSON.parse(fs.readFileSync(new URL('./manifest.json', import.meta.url), 'utf8'));
const execFileAsync = promisify(execFile);

const isObj = (v) => v != null && typeof v === 'object' && !Array.isArray(v);
const finite = (v) => (Number.isFinite(v) ? v : undefined);
const copy = (v) => (v === undefined ? undefined : JSON.parse(JSON.stringify(v)));
const layerPrefix = (c, n) => `playout.${c}.layer.${n}.`;
const machineKey = (c, n) => `${c}.${n}`;
const splitMachineKey = (key) => {
  const i = key.indexOf('.');
  return [key.slice(0, i), key.slice(i + 1)];
};

/** `gst.producer.ly=<c>=<n>=<side>.status` → `{ channel, layer, side }`, or null for another producer. */
function layerGraphOf(key) {
  const m = /^gst\.producer\.ly=([^.=]+)=([^.=]+)=([ab])\.status$/.exec(String(key));
  if (!m || !LAYER_RE.test(m[2])) return null;
  return { channel: m[1], layer: m[2], side: m[3] };
}

/** The visibility of a layer at `at`: its fade in progress, else the `on` key (visible unless false). */
function visibilityAt(on, fade, at) {
  if (isObj(fade) && finite(fade.startedAt) !== undefined && fade.duration > 0) {
    const t = Math.min(1, Math.max(0, (at - fade.startedAt) / fade.duration));
    return Number(fade.from ?? 0) + (Number(fade.to ?? 0) - Number(fade.from ?? 0)) * ease(fade.easing ?? 'linear', t);
  }
  return on === false ? 0 : 1;
}

/** The idle visibility of a layer with no fade: used for the tally state. */
const visibleOf = (on) => (on === false ? 0 : 1);

export async function activate(ctx) {
  const { params, bus, kv, config, log, warn } = ctx;
  const events = ctx.events;
  const now = () => (typeof bus?.now === 'function' ? bus.now() : Date.now());
  const schemas = createSchemas(manifest);
  const filesDir = ctx.env?.STUDIO_FILES_DIR || process.env.STUDIO_FILES_DIR || 'files';
  const httpUrl = ctx.env?.STUDIO_HTTP_URL || process.env.STUDIO_HTTP_URL || '';

  /** The playout state this instance reads, by KV key: `{ value, updated }` (`updated` is hub ms). */
  const snapshot = new Map();
  let whep = null; // the WHEP session table (created below); its input viewers are references too
  const setSnapshot = (key, value, updated = now()) => {
    if (value === undefined) snapshot.delete(key);
    else snapshot.set(key, { value: copy(value), updated });
  };
  const snapshotValue = (key) => snapshot.get(key)?.value;

  const channels = new Map(); // channel id → record (ctx.channels, checked against channel.playout.*)
  const machines = new Map(); // `<c>.<n>` → { channel, layer, state, mixer }
  const graphStates = new Map(); // `<c>.<n>.<side>` → `{ state, duration }` from statuses that arrived before the machine
  const mediaAudio = new Map(); // file (under the files root) → true when it carries audio, false for a silent clip
  const mediaLiveFiles = new Map(); // media channel id → the live file last seen (a changed file rebuilds its input graphs)
  const probing = new Set(); // files whose probe is running
  const stingers = new Map(); // channel id → the active stinger (ST09)
  const stingerGenerations = new Map(); // channel id → the newest command's generation (a slow start cannot win)
  const reportedEvents = new Map(); // input/output address → the last state + error reported for it

  let derive;
  let stopped = false;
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
    if (key.startsWith('playout.')) return latest ? params.set(key, value, { latest: true }) : params.set(key, value);
    return latest ? kv.set(key, value) : kv.put(key, value);
  }
  function deleteOwn(key) {
    return key.startsWith('playout.') ? params.delete(key) : kv.delete(key);
  }

  /**
   * An output lives while its record does. Its `.on` and read-only `.status` are dropped with the record — for
   * this owner, a foreign writer, a deleted channel or a stale pair replayed after a restart — before the derive
   * step sees them, so no consumer is built from an `.on` that has no output behind it.
   */
  async function dropOutputState(c, o) {
    const off = ['on', 'status'].map((prop) => `playout.${c}.output.${o}.${prop}`);
    const present = off.filter((key) => snapshot.has(key));
    for (const key of present) setSnapshot(key, undefined); // synchronously: the derive runs on the snapshot
    for (const key of present) await params.delete(key).catch((err) => warn(`playout: ${key}: ${err.message}`));
  }

  // The derive step writes `gst.*` raw and playout's own records through params (see server/derive.js).
  const listKeys = ctx.bus?.kv?.keys ? (pattern) => ctx.bus.kv.keys(pattern) : (pattern) => kv.keys(pattern);
  const deriveKv = {
    get: (key) => (key.startsWith('playout.') ? Promise.resolve(snapshotValue(key)) : kv.get(key)),
    keys: listKeys,
    put: (key, value) => writeOwn(key, value),
    set: (key, value) => writeOwn(key, value, { latest: true }),
    delete: (key) => deleteOwn(key),
  };

  // ── parameters: check and store ──
  // A throw restores the last good value and emits event.playout.error with the key as its address. The schema
  // check here resolves the manifest's $defs, which the SDK's own check does not, and adds what a schema cannot
  // say: the reserved and malformed ids, the fields per producer type, and a route that would close a cycle
  // (T32; the snapshot holds the other routes, the candidate is not in it yet).
  function cycleStateFor(key) {
    const k = parseKey(key);
    if (k?.kind !== 'layer' || (k.prop !== 'producer' && k.prop !== 'next')) return null;
    const routes = [];
    const layers = new Map();
    for (const c of channels.keys()) layers.set(c, new Set());
    for (const [snapKey, entry] of snapshot) {
      const m = /^playout\.([^.]+)\.layer\.([^.]+)\.(producer|next)$/.exec(snapKey);
      if (!m || !isObj(entry.value)) continue;
      if (!layers.has(m[1])) layers.set(m[1], new Set());
      layers.get(m[1]).add(Number(m[2]));
      if (snapKey !== key && entry.value.type === 'route') routes.push({ channel: m[1], layer: Number(m[2]), producer: entry.value });
    }
    if (!layers.has(k.channel)) layers.set(k.channel, new Set());
    layers.get(k.channel).add(Number(k.layer));
    return { routes, channels: [...layers.keys()], layers };
  }
  const apply = (value, meta) => {
    const entry = schemas.entry(meta.key);
    if (isReadOnly(entry?.schema)) return; // a read-only key that also matches a writable pattern: the owner's
    if (value !== undefined && !meta.initial) {
      const state = isObj(value) && value.type === 'route' ? cycleStateFor(meta.key) : null;
      let bad = writeProblem(schemas, meta.key, value, state);
      const k = parseKey(meta.key);
      if (!bad && k?.kind === 'layer' && Number(k.layer) >= STINGER_LAYER && !meta.own) {
        bad = { code: 'reserved', message: `layers ${STINGER_LAYER} and above are reserved for stinger playback` };
      } else if (!bad && k?.kind === 'channel' && k.prop === 'stinger' && !meta.own) {
        const why = stingerRecordProblem(value);
        if (why) bad = { code: 'invalid', message: `${meta.key}: ${why}` };
      }
      if (bad) throw Object.assign(new Error(bad.message), { code: bad.code });
    }
  };
  for (const pattern of schemas.writable) params.on(pattern, apply);

  // Every playout key this instance sees: the initial replay, a client's write and this owner's writes. The layer
  // keys feed the machines (own writes are the machine's own changes, never a new write); everything else is
  // state for the derive step.
  params.on('playout.>', (value, meta) => {
    const key = meta.key;
    const at = finite(meta.updated) ?? now();
    if (value === undefined) {
      // A record that goes away starts over: its next failure is news again.
      const input = /^playout\.input\.([^.]+)$/.exec(key);
      if (input) reportedEvents.delete(`playout.input.${input[1]}`);
      const output = /^playout\.([^.]+)\.output\.([^.]+)$/.exec(key);
      if (output) reportedEvents.delete(`playout.${output[1]}.output.${output[2]}`);
    }
    setSnapshot(key, value, at);
    // An output's record is its life: deleting it takes `.on` and `.status` with it, whoever deleted it.
    const deletedOutput = value === undefined ? /^playout\.([^.]+)\.output\.([^.]+)$/.exec(key) : null;
    if (deletedOutput) void dropOutputState(deletedOutput[1], deletedOutput[2]).catch((err) => warn(`playout: ${key}: ${err.message}`));
    const k = parseKey(key);
    if (k?.kind === 'layer' && k.prop !== 'live') {
      if (meta.initial) {
        scheduleStart(k.channel, k.layer);
      } else if (!meta.own) {
        void enqueue(async () => {
          await step(k.channel, k.layer, { type: 'write', prop: k.prop, value });
          // A client take on the stinger layer, or on the program layer a stinger is about to change beneath,
          // wins over the stinger: drop its timers and clear the clip (ST09).
          if (k.prop === 'producer') cancelStingerFor(k.channel, Number(k.layer), 'cancelled');
        });
      }
      return;
    }
    if (key === 'playout.engine') return; // this owner's mirror
    scheduleSync();
  });

  // ── channels: seed `main`, follow the rest (a deleted channel's playout.<c>.> keys are purged by the SDK) ──
  await ctx.channels.ready();
  await ctx.channels.seed(seedChannels(config.channels));
  const offChannels = ctx.channels.watch((id, rec) => {
    if (rec === undefined) {
      channels.delete(id);
      setSnapshot(`channel.playout.${id}`, undefined);
      stingerGenerations.delete(id);
      dropStinger(id, null, 'cancelled'); // the SDK purges the channel's keys; only the timers need dropping
      for (const key of [...machines.keys()]) if (splitMachineKey(key)[0] === id) machines.delete(key);
    } else {
      channels.set(id, rec);
      setSnapshot(`channel.playout.${id}`, rec);
    }
    scheduleSync();
  });
  await offChannels.ready;

  // ── the layer machines: start from the stored keys, then one event at a time ──
  function storedOf(c, n) {
    const prefix = layerPrefix(c, n);
    const stored = {};
    for (const [key, entry] of snapshot) {
      if (!key.startsWith(prefix)) continue;
      const prop = key.slice(prefix.length);
      if (!prop || prop.includes('.')) continue;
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
    throw Object.assign(new Error(`${first.key}: ${first.err?.message ?? first.err}${more}`), { code: 'write-failed', reported: true, failures: failed });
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
  derive = createDerive(deriveKv, { now, filesDir, httpUrl });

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
      if (!/^playout\.input\.[^.]+$/.test(key) || !isObj(entry.value)) continue;
      if (entry.value.kind === 'media' && entry.value.channel === channel) inputIds.push(key.split('.')[2]);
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
      const record = snapshotValue(`playout.input.${id}`);
      if (!isObj(record) || record.kind !== 'media' || typeof record.channel !== 'string') continue;
      const live = snapshotValue(`media.${record.channel}.live`);
      if (!isObj(live) || typeof live.file !== 'string' || !live.file) continue;
      if (live.loop === true || live.paused === true || live.blank === true) continue;
      if (live.itemKind === 'image' || mediaKindOfFile(live.file) === 'image') continue;
      if (live.itemKind === 'audio' || mediaKindOfFile(live.file) === 'audio') continue;
      if (inputHold(record, live, now())) continue; // already at the end; the derive writes the hold now
      const limit = mediaLimit(live);
      if (!(limit > 0)) continue;
      const remaining = Math.max(0, limit - mediaElapsed(live, now()));
      const speed = Math.min(4, Math.max(0.25, Number(live.speed) || 1));
      const at = now() + (remaining * 1000) / speed + 100; // a small margin so the derive sees the end
      soonest = Math.min(soonest, at);
    }
    if (!Number.isFinite(soonest)) return;
    mediaEndTimer = setTimeout(() => {
      mediaEndTimer = null;
      scheduleSync();
    }, Math.max(0, soonest - now()));
  }

  /**
   * T25: an input runs while a layer references it, when its record says it must (`always`, a listener, WHIP),
   * or while a WHEP viewer watches it directly (the Inputs multiview).
   */
  function activeInputs() {
    const active = new Set();
    for (const [key, entry] of snapshot) {
      const m = /^playout\..+\.layer\.[^.]+\.(producer|next)$/.exec(key);
      if (!m || !isObj(entry.value)) continue;
      if (entry.value.type === 'input' && typeof entry.value.input === 'string') active.add(entry.value.input);
    }
    for (const [key, entry] of snapshot) {
      if (!/^playout\.input\.[^.]+$/.test(key) || !isObj(entry.value)) continue;
      const id = key.split('.')[2];
      const rec = entry.value;
      if (rec.always === true || (rec.kind === 'srt' && rec.mode === 'listener') || rec.kind === 'whip') active.add(id);
    }
    for (const id of whep?.activeInputs?.() ?? []) if (isObj(snapshotValue(`playout.input.${id}`))) active.add(id);
    return active;
  }

  const problemText = (p) => `${p.address}: ${p.message}`;
  let lastProblems = new Set();
  function reportProblems(problems) {
    const current = new Set();
    for (const p of problems) {
      const text = problemText(p);
      current.add(text);
      // A record with a status key is normally reported there alone; a missing optional runtime (ST10/ST11) also
      // emits event.playout.error with the runtime as its code, so the operator sees what to install.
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
      if (!/^channel\.playout\.[^.]+$/.test(key) || !isObj(entry.value)) continue;
      chans[key.split('.')[2]] = entry.value;
    }
    const layers = {};
    const at = now();
    for (const [key, entry] of snapshot) {
      const m = /^playout\.([^.]+)\.layer\.([^.]+)\.(on|live|producer|next|transition)$/.exec(key);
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
      // The first run after a backend restart: the bucket still holds the previous outputs. Seed the diff from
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
      events?.warn?.('error', text, { code: e.code, address: `playout.${e.channel}.layer.${e.layer}` });
    }
    lastCycles = cycles;
  }

  /** The media files the layer sides and media inputs play, for the audio probe (a file with audio gets the audio branch). */
  function mediaFiles() {
    const files = new Set();
    for (const [key, entry] of snapshot) {
      const m = /^playout\..+\.layer\.[^.]+\.(producer|next)$/.exec(key);
      if (!m || !isObj(entry.value)) continue;
      const producer = entry.value;
      if (producer.type === 'media' && typeof producer.file === 'string') files.add(producer.file);
      else if (producer.type === 'transport' && typeof producer.live === 'string') {
        const live = snapshotValue(producer.live);
        if (isObj(live) && typeof live.file === 'string') files.add(live.file);
      }
    }
    for (const [key, entry] of snapshot) {
      if (!/^playout\.input\.[^.]+$/.test(key) || !isObj(entry.value)) continue;
      const record = entry.value;
      if (record.kind !== 'media' || typeof record.channel !== 'string') continue;
      const live = snapshotValue(`media.${record.channel}.live`);
      if (isObj(live) && typeof live.file === 'string') files.add(live.file);
    }
    return files;
  }

  /** A file or `/files/` URL as a path under the files root, or null when it is not one. */
  function probePath(file) {
    let rel = String(file ?? '').trim();
    if (rel.startsWith('/files/')) {
      try {
        rel = decodeURIComponent(rel.slice('/files/'.length).split(/[?#]/)[0]);
      } catch {
        return null;
      }
    }
    return rel;
  }

  /**
   * Probe a media file once per session for audio: `uridecodebin3` never gets an audio pad from a silent clip,
   * and a graph that asks for one does not preroll. `gst-discoverer-1.0` ships with GStreamer. A probe that
   * cannot run assumes audio (the pre-probe graph), so a machine without the tool keeps the old behaviour.
   */
  function probeMediaFiles() {
    const root = path.resolve(filesDir);
    for (const file of mediaFiles()) {
      if (mediaAudio.has(file) || probing.has(file)) continue;
      const rel = probePath(file);
      const abs = rel ? path.resolve(root, rel) : '';
      if (!rel || !abs.startsWith(root + path.sep)) {
        mediaAudio.set(file, false);
        continue;
      }
      probing.add(file);
      execFileAsync('gst-discoverer-1.0', [abs], { timeout: 20_000, maxBuffer: 1024 * 1024 })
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
   * A `.on`/`.status` pair whose record is gone has no output to belong to (a foreign deletion that the watch
   * delivered before the record, or a stale pair replayed after a restart). Drop it before the derive runs.
   */
  async function pruneOutputState() {
    for (const [key, entry] of [...snapshot]) {
      const m = /^playout\.([^.]+)\.output\.([^.]+)\.(on|status)$/.exec(key);
      if (!m || entry.value === undefined) continue;
      if (snapshotValue(`playout.${m[1]}.output.${m[2]}`) !== undefined) continue;
      setSnapshot(key, undefined);
      await params.delete(key).catch((err) => warn(`playout: ${key}: ${err.message}`));
    }
  }

  async function syncNow() {
    if (stopped) return;
    await pruneOutputState();
    probeMediaFiles();
    const active = activeInputs();
    scheduleMediaEnd(active);
    // T25/T26: a graph that is being brought up has a status before the engine reports it, so a panel never shows
    // a live source or output as idle while its pipeline starts; `starting`/`connecting` exist only here.
    for (const id of active) {
      const record = snapshotValue(`playout.input.${id}`);
      // A media input with no file (the channel is blank, or its live record is gone) has no graph and stays idle;
      // it is not "connecting" forever.
      if (isObj(record) && record.kind === 'media') {
        const live = typeof record.channel === 'string' ? snapshotValue(`media.${record.channel}.live`) : undefined;
        if (!isObj(live) || typeof live.file !== 'string' || !live.file) continue;
      }
      const key = `playout.input.${id}.status`;
      if (!snapshot.has(key)) await params.set(key, { state: 'connecting', since: now() }).catch(() => {});
    }
    for (const [key, entry] of snapshot) {
      const m = /^playout\.([^.]+)\.output\.([^.]+)\.on$/.exec(key);
      if (!m) continue;
      // An orphan `.on` (its record is gone) has no output: never give it a status or a consumer.
      if (!isObj(snapshotValue(`playout.${m[1]}.output.${m[2]}`))) continue;
      const statusKey = `playout.${m[1]}.output.${m[2]}.status`;
      if (entry.value === true && !snapshot.has(statusKey)) await params.set(statusKey, { state: 'starting', since: now() }).catch(() => {});
      if (entry.value !== true && snapshot.has(statusKey)) {
        await params.delete(statusKey).catch(() => {});
        setSnapshot(statusKey, undefined);
      }
    }
    const mixers = new Map();
    for (const [key, m] of machines) mixers.set(key, m.mixer);
    for (const [key, entry] of snapshot) {
      // Layers that have keys but no machine yet (the startup replay is still arriving).
      const m = /^playout\.([^.]+)\.layer\.([^.]+)\./.exec(key);
      if (!m || !LAYER_RE.test(m[2])) continue;
      const k = machineKey(m[1], m[2]);
      if (!machines.has(k)) {
        await ensureMachine(m[1], m[2]);
        mixers.set(k, machines.get(k).mixer);
      }
    }
    const res = await derive.sync(snapshot, { mixers, activeInputs: [...active], mediaAudio });
    reportProblems(res.problems);
    for (const f of res.failed) warn(`playout: ${f.op} ${f.key} failed: ${f.error}`);
    // An input that is not active has no graph, so its old status goes with it.
    for (const [key, entry] of snapshot) {
      const m = /^playout\.input\.([^.]+)\.status$/.exec(key);
      if (!m || active.has(m[1])) continue;
      await params.delete(key).catch(() => {});
      setSnapshot(key, undefined);
    }
    await runTally();
  }

  // ── stingers (STROM.md ST09, PLAYOUT.md T50) ──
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
  /** The event shape `event.playout.stinger` (§2.5): channel, state, file and the cut point when known. */
  function stingerEvent(token, state, { message, code } = {}) {
    const plan = token.plan ?? null;
    const data = { channel: token.channel, state, file: plan?.file ?? token.file ?? '' };
    if (Number.isFinite(plan?.cutPoint)) data.cutPoint = plan.cutPoint;
    const fields = { level: state === 'failed' ? 'error' : 'info', data, address: `playout.${token.channel}.stinger` };
    if (message) fields.message = message;
    if (code) fields.code = code;
    events?.emit?.('stinger', fields);
  }
  /** The clip's path under the files folder: 400 for a path outside it, 404 for a missing file. */
  async function checkStingerFile(file) {
    const rel = stingerRelative(file);
    const root = path.resolve(filesDir);
    const abs = path.resolve(root, rel);
    if (!abs.startsWith(root + path.sep)) throw new StingerError(400, `file ${JSON.stringify(file)} is outside the files folder`);
    let stat;
    try {
      stat = await fs.promises.stat(abs);
    } catch {
      throw new StingerError(404, `no such stinger file: ${file}`);
    }
    if (!stat.isFile()) throw new StingerError(404, `no such stinger file: ${file}`);
    return rel;
  }
  /** Drops the active stinger: its timers, its map entry and a `cancelled`/`failed` event. Does not touch the layer. */
  function dropStinger(c, layer = null, state = 'cancelled', opts = {}) {
    const token = stingers.get(c);
    if (!token) return null;
    if (layer !== null && Number(layer) !== STINGER_LAYER && Number(layer) !== token.plan?.layer) return null;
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
      const record = snapshotValue(`playout.${c}.stinger`);
      const target = Number.isInteger(record?.layer) ? record.layer : STINGER_BUS_LAYER;
      if (layer === null || Number(layer) === STINGER_LAYER || Number(layer) === target) {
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
      if (stingers.get(c) !== token) throw new StingerError(409, 'the stinger was cancelled');
      const live = snapshotValue(`playout.${c}.layer.${STINGER_LAYER}.live`);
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
    throw new StingerError(504, 'the stinger clip did not report its length');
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
   * `command.playout.stinger`: check the record's clip, stage its `beneath` on the program layer, play the clip
   * on the reserved top layer, then plan the cut and the clear from the clip's live duration and origin. Returns
   * once the clip is on air (the cut and the clear run on timers).
   */
  async function startStinger(arg) {
    const c = commandChannel(arg);
    if (!c) throw Object.assign(new Error('no playout channel'), { code: 404 });
    // The newest invocation wins even when an older one is still checking a file or waiting for its clip.
    const generation = (stingerGenerations.get(c) ?? 0) + 1;
    stingerGenerations.set(c, generation);
    const current = () => stingerGenerations.get(c) === generation;
    // Read the record from KV, not the snapshot: a cue may write the preset and run the command back to back.
    const record = await kv.get(`playout.${c}.stinger`);
    if (!isObj(record)) throw Object.assign(new Error(`channel ${c} has no stinger preset`), { code: 404 });
    const bad = stingerRecordProblem(record);
    if (bad) throw Object.assign(new Error(`playout.${c}.stinger: ${bad}`), { code: 400 });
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
      const e = err instanceof StingerError ? err : new StingerError(502, err?.message ?? 'the stinger failed');
      stingerEvent({ channel: c, file: record.file, plan: null }, 'failed', { message: e.message, code: 'stinger-failed' });
      throw Object.assign(new Error(e.message), { code: e.code });
    }
    // What the program cuts to. A named producer is captured and staged below; a null takes the target's `next`
    // with its `play`, the same path as the PLAY command, so the machine's current next is what airs.
    let beneath = plan.beneath;
    if (beneath === null) {
      const next = await kv.get(`playout.${c}.layer.${plan.layer}.next`);
      if (!isObj(next)) {
        const e = new StingerError(422, `layer ${c}/${plan.layer} has no next producer to take`);
        stingerEvent({ channel: c, file: plan.file, plan }, 'failed', { message: e.message, code: 'stinger-failed' });
        throw Object.assign(new Error(e.message), { code: e.code });
      }
    }
    const token = { channel: c, plan, beneath, phase: 'starting', timers: [], startedAt: null, cutAt: null, endAt: null, cutDone: false };
    try {
      await serial(async () => {
        if (!current()) throw new StingerError(409, 'a newer stinger command replaced this one');
        dropStinger(c, null, 'cancelled'); // a new command replaces the old one
        stingers.set(c, token);
        // A named beneath is staged as the target's next so its graph preloads while the clip plays.
        if (plan.beneath !== null) await step(c, String(plan.layer), { type: 'set', prop: 'next', value: plan.beneath });
        if (!current()) throw new StingerError(409, 'the stinger was cancelled');
        await clearStingerLayer(c);
        if (!current()) throw new StingerError(409, 'the stinger was cancelled');
        await step(c, stingerLayer(c), { type: 'take', producer: plan.producer });
        if (!current()) throw new StingerError(409, 'the stinger was cancelled');
        await syncNow();
      });
    } catch (err) {
      if (err instanceof StingerError && err.code === 409) {
        // A newer command (or a cancel) owns the channel now. Drop our own partial start and its layer, but
        // never a newer stinger's.
        await serial(async () => {
          if (stingers.get(c) !== token) return;
          clearStingerTimers(token);
          stingers.delete(c);
          await clearStingerLayer(c).catch(() => {});
          await syncNow().catch(() => {});
        }).catch(() => {});
        throw Object.assign(new Error(err.message), { code: 409 });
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
      throw Object.assign(new Error(err?.message ?? 'the stinger failed'), { code: Number.isInteger(err?.code) ? err.code : 502 });
    }
    let live;
    try {
      live = await waitForStingerLive(c, token);
    } catch (err) {
      await serial(() => failStinger(token, err));
      throw Object.assign(new Error(err.message), { code: Number.isInteger(err?.code) ? err.code : 504 });
    }
    try {
      plan = planStinger(record, { durationMs: Math.round(live.duration * 1000), startedAt: live.startedAt });
    } catch (err) {
      const e = err instanceof StingerError ? err : new StingerError(502, err?.message ?? 'the stinger failed');
      await serial(() => failStinger(token, e));
      throw Object.assign(new Error(e.message), { code: e.code });
    }
    token.plan = plan;
    token.startedAt = live.startedAt;
    token.phase = 'playing';
    token.cutAt = plan.cutAt;
    token.endAt = plan.endAt;
    scheduleStingerTimer(token, token.cutAt, () => enqueue(() => runStingerCut(token)));
    scheduleStingerTimer(token, token.endAt, () => enqueue(() => finishStinger(token)));
    return { channel: c, state: 'started', file: plan.file, cutPoint: plan.cutPoint, durationMs: plan.durationMs, startedAt: live.startedAt };
  }


  // Read the raw values so a restarted backend adopts the mirror it already wrote instead of writing it again.
  let extGst = await kv.get('ext.gst');
  let gstStatus = await kv.get('gst.status');
  let mirrored = JSON.stringify((await kv.get('playout.engine')) ?? null);
  let watching = true;
  function mirror() {
    if (!watching || stopped) return;
    const rec = engineRecord(extGst, gstStatus);
    const text = JSON.stringify(rec);
    if (text === mirrored) return;
    mirrored = text;
    params.set('playout.engine', rec).catch((err) => warn(`playout.engine: ${err.message}`));
  }
  mirror();

  // ── engine statuses and events ──
  const offs = [
    ...['gst.producer.*.status', 'gst.consumer.*.status', 'gst.channel.*.status'].map((pattern) =>
      kv.watch(pattern, (key, value, meta) => {
        setSnapshot(key, value, finite(meta?.updated) ?? now());
        const target = layerGraphOf(key);
        if (target) graphStates.set(`${machineKey(target.channel, target.layer)}.${target.side}`, { state: value?.state ?? null, duration: finite(value?.duration) });
        void enqueue(async () => {
          const statusOf = statusTarget(key);
          let record = statusOf ? (statusOf.kind === 'input' ? snapshot.get(`playout.input.${statusOf.input}`)?.value : snapshot.get(`playout.${statusOf.channel}.output.${statusOf.output}`)?.value) : undefined;
          if (statusOf?.kind === 'output' && !isObj(record)) {
            // A deleted output has no status, even though its graph may report one more time while it stops.
            // The startup replay may not have delivered the record yet: the bucket is the truth then.
            record = await kv.get(`playout.${statusOf.channel}.output.${statusOf.output}`);
            if (!isObj(record)) {
              await params.delete(statusOf.key).catch((err) => warn(`playout: ${statusOf.key}: ${err.message}`));
              setSnapshot(statusOf.key, undefined);
              scheduleSync();
              return;
            }
          }
          await derive.route(key, value, record);
          if (target && (machines.has(machineKey(target.channel, target.layer)) || hasKeys(target.channel, target.layer))) {
            await step(target.channel, target.layer, { type: 'graph', side: target.side, state: value?.state ?? null, duration: finite(value?.duration) });
          }
          scheduleSync();
        });
      }),
    ),
    kv.watch('gst.status', (_key, value, meta) => {
      gstStatus = value;
      setSnapshot('gst.status', value, finite(meta?.updated) ?? now());
      mirror();
      scheduleSync();
    }),
    kv.watch('gst.devices', (_key, value, meta) => {
      setSnapshot('gst.devices', Array.isArray(value) ? value : [], finite(meta?.updated) ?? now());
      scheduleSync();
    }),
    // The Media extension's channel records: the input picker's catalog (`playout.schema`) and the Inputs
    // Inspector read them; a media input itself follows `media.<ch>.live`, which the `*.live` watches below carry.
    kv.watch('channel.media.*', (key, value, meta) => setSnapshot(key, value, finite(meta?.updated) ?? now())),
    // A transport producer reads a media-channel live record (a KV key outside playout). Keep it in the snapshot
    // for derive and feed it to the layer machines (`{ type: 'source' }`).
    kv.watch('*.live', liveSource),
    kv.watch('*.*.live', liveSource),
  ];
  await Promise.all(offs.map((off) => off.ready ?? Promise.resolve()));

  // The engine's stream of facts: a layer's EOS drives `auto`, an input/output event becomes a playout event.
  function liveSource(key, value, meta) {
    if (String(key).startsWith('playout.')) return;
    const media = /^media\.([^.]+)\.live$/.exec(String(key));
    if (media) {
      const channel = media[1];
      const file = typeof value?.file === 'string' && value.file ? value.file : null;
      const previous = mediaLiveFiles.get(channel);
      mediaLiveFiles.set(channel, file);
      if (previous && previous !== file) void enqueue(() => rebuildMedia(channel));
    }
    setSnapshot(key, value, finite(meta?.updated) ?? now());
    void enqueue(async () => {
      for (const m of [...machines.values()]) {
        const r = stepLayer(m.state, { type: 'source', key, value }, now());
        if (!r.changes.length && JSON.stringify(r.mixer) === JSON.stringify(m.mixer)) continue;
        m.state = r.state;
        m.mixer = r.mixer;
        await applyChanges(m.channel, m.layer, r.changes);
      }
      scheduleSync();
    });
  }
  const gstEventOff =
    typeof bus.subscribe === 'function'
      ? bus.subscribe('gst.event', (payload) => {
          if (!isObj(payload) || payload.owner !== 'playout') return;
          const layer = payload.kind === 'producer' ? layerGraphOf(`gst.producer.${payload.id}.status`) : null;
          void enqueue(async () => {
            if (layer && payload.type === 'eos') await step(layer.channel, layer.layer, { type: 'eos', side: layer.side });
            const ev = eventFor(payload, now());
            if (ev && eventNews(reportedEvents, ev)) bus.publish(ev.subject, ev.payload);
          });
        })
      : () => {};
  // The engine's status record only mirrors; keep the mirror updated from the raw key too.
  const mirrorOffs = [
    kv.watch('ext.gst', (_key, value, meta) => {
      extGst = value;
      setSnapshot('ext.gst', value, finite(meta?.updated) ?? now());
      mirror();
    }),
  ];
  await Promise.all(mirrorOffs.map((off) => off.ready ?? Promise.resolve()));

  // ── commands (T24) ──
  const firstChannel = () => [...channels.entries()].sort(([, a], [, b]) => (a.order ?? 0) - (b.order ?? 0))[0]?.[0] ?? null;
  /**
   * The channel a command names. No `channel` means the first one by order (a single-channel show needs no
   * argument); a name that is not in the channel list is a 404, never a silent command on some other channel.
   */
  const namedChannel = (arg) => {
    if (arg?.channel === undefined || arg?.channel === null) return null;
    if (typeof arg.channel === 'string' && channels.has(arg.channel)) return arg.channel;
    throw Object.assign(new Error(`channel ${JSON.stringify(arg.channel)} does not exist`), { code: 404 });
  };
  const commandChannel = (arg) => namedChannel(arg) ?? firstChannel();
  const commandLayer = (arg) => {
    if (Number.isInteger(arg?.layer) && arg.layer >= 1) return String(arg.layer);
    throw Object.assign(new Error('a layer is required'), { code: 400 });
  };
  async function layerCommand(name, arg) {
    const c = commandChannel(arg);
    if (!c) throw Object.assign(new Error('no playout channel'), { code: 404 });
    const n = commandLayer(arg);
    if (!hasKeys(c, n)) throw Object.assign(new Error(`layer ${c}/${n} does not exist`), { code: 404 });
    await step(c, n, { type: 'command', name, arg });
    // A take or a stop/clear on the stinger's clip layer or its program layer wins over the stinger.
    if (name === 'play' || name === 'cut' || name === 'stop' || name === 'clear') cancelStingerFor(c, Number(n), 'cancelled');
    await syncNow();
    return { channel: c, layer: Number(n) };
  }
  // ── T33: grid ──
  /**
   * The route state of a whole grid as it will be after the command: every route outside the cells the grid
   * replaces, plus the grid's cells themselves. A route on a replaced cell is gone once the grid is applied, so
   * it must not take part in the cycle walk (it would report a cycle the final assignment does not have).
   */
  function gridCycleState(c, cells) {
    const routes = [];
    const layers = new Map();
    const replaced = new Map(cells.map((producer, i) => [i + 1, producer]));
    for (const ch of channels.keys()) layers.set(ch, new Set());
    for (const [snapKey, entry] of snapshot) {
      const m = /^playout\.([^.]+)\.layer\.([^.]+)\.(producer|next)$/.exec(snapKey);
      if (!m || !isObj(entry.value)) continue;
      const channel = m[1];
      const layer = Number(m[2]);
      // The grid rewrites both the producer and the next of every cell it fills or clears.
      if (channel === c && replaced.has(layer)) continue;
      if (!layers.has(channel)) layers.set(channel, new Set());
      layers.get(channel).add(layer);
      if (entry.value.type === 'route') routes.push({ channel, layer, producer: entry.value });
    }
    if (!layers.has(c)) layers.set(c, new Set());
    for (const [layer, producer] of replaced) {
      if (!isObj(producer)) continue; // a cleared cell leaves no layer node behind
      layers.get(c).add(layer);
      if (producer.type === 'route') routes.push({ channel: c, layer, producer });
    }
    return { routes, channels: [...layers.keys()], layers };
  }

  /** Why a `grid` argument cannot be applied (`{ code, message }`), or null: the channel, layout and producer writes. */
  function gridProblem(arg) {
    if (!isObj(arg)) return { code: 400, message: 'a grid argument is an object' };
    if (!channels.has(arg.channel)) return { code: 404, message: `channel "${arg.channel}" does not exist` };
    if (!isLayout(arg.layout)) {
      return { code: 400, message: `unknown layout ${JSON.stringify(arg.layout)} (one of ${layoutNames.join(', ')})` };
    }
    const rects = layoutCells(arg.layout);
    if (!Array.isArray(arg.cells)) return { code: 400, message: 'cells must be an array' };
    if (arg.cells.length > rects.length) {
      return { code: 400, message: `layout ${arg.layout} has ${rects.length} cells, not ${arg.cells.length}` };
    }
    const cells = rects.map((_, i) => arg.cells[i] ?? null);
    const state = gridCycleState(arg.channel, cells);
    for (let i = 0; i < cells.length; i += 1) {
      const cell = cells[i];
      if (cell === null) continue;
      const key = `playout.${arg.channel}.layer.${i + 1}.producer`;
      // Every other final route is in the state; `writeProblem` adds this candidate back once, so each cell is
      // checked against exactly the assignment the whole command is about to write.
      const others = { ...state, routes: state.routes.filter((r) => !(r.channel === arg.channel && r.layer === i + 1)) };
      const bad = writeProblem(schemas, key, cell, others);
      if (bad) return bad;
    }
    return null;
  }

  /** A cell's label: the input's name, the routed channel's name, else the producer type (§3 T33). */
  const gridLabel = (cell) =>
    producerLabel(cell, {
      inputName: (id) => {
        const record = snapshotValue(`playout.input.${id}`);
        return isObj(record) ? record.name : null;
      },
      channelName: (id) => channels.get(id)?.name ?? null,
    });

  /** The first width/height in a device's caps strings (`video/x-raw,width=1920,height=1080,…`). */
  function capsSize(caps) {
    for (const text of Array.isArray(caps) ? caps : []) {
      const w = /(?:^|,)\s*width=(?:\(int\))?(\d+)/.exec(String(text));
      const h = /(?:^|,)\s*height=(?:\(int\))?(\d+)/.exec(String(text));
      if (w && h) return { width: Number(w[1]), height: Number(h[1]) };
    }
    return null;
  }

  /** The producer's source aspect (width / height), when the record or the engine tells it. */
  function sourceAspect(producer) {
    if (!isObj(producer)) return null;
    if (producer.type === 'page') {
      if (Number.isInteger(producer.width) && Number.isInteger(producer.height) && producer.width > 0 && producer.height > 0) {
        return producer.width / producer.height;
      }
      return null;
    }
    if (producer.type === 'route') {
      const channel = channels.get(producer.channel);
      if (isObj(channel) && Number.isInteger(channel.width) && Number.isInteger(channel.height) && channel.width > 0 && channel.height > 0) {
        return channel.width / channel.height;
      }
      return null;
    }
    if (producer.type !== 'input' || typeof producer.input !== 'string') return null;
    const status = snapshotValue(`playout.input.${producer.input}.status`);
    const video = isObj(status?.video) ? status.video : null;
    if (Number.isFinite(video?.width) && Number.isFinite(video?.height) && video.width > 0 && video.height > 0) {
      return video.width / video.height;
    }
    const record = snapshotValue(`playout.input.${producer.input}`);
    if (!isObj(record)) return null;
    // The capture mode is the explicit source shape; a stale aspect hint must not override it.
    if (record.kind === 'device') {
      const mode = parseDeviceMode(record.deviceMode);
      if (mode) return mode.width / mode.height;
    }
    if (Number.isFinite(record.aspect) && record.aspect > 0) return record.aspect;
    // A colour input is a 16:9 frame (the graph's capsfilter), live or not.
    if (record.kind === 'color') return 16 / 9;
    if (record.kind === 'page' && Number.isInteger(record.width) && Number.isInteger(record.height) && record.width > 0 && record.height > 0) {
      return record.width / record.height;
    }
    if (record.kind === 'device') {
      const devices = Array.isArray(snapshotValue('gst.devices')) ? snapshotValue('gst.devices') : [];
      const device = devices.find((d) => isObj(d) && d.id === record.device);
      const size = capsSize(device?.caps);
      if (size) return size.width / size.height;
    }
    return null;
  }

  /**
   * The cell transform: the layout rectangle, contained to the producer's source aspect (pillarbox/letterbox)
   * over the layer's other transform fields, opacity forced to 1. Without a known aspect it fills the cell, as
   * before; a vertical camera therefore no longer stretches to a 16:9 cell.
   */
  function gridTransform(c, n, rect, producer) {
    const previous = snapshotValue(`${layerPrefix(c, n)}transform`);
    const channel = channels.get(c);
    const W = Number.isFinite(channel?.width) ? channel.width : 1920;
    const H = Number.isFinite(channel?.height) ? channel.height : 1080;
    const aspect = sourceAspect(producer);
    let fit = rect;
    if (aspect && aspect > 0) {
      const cellAspect = (rect.width * W) / (rect.height * H);
      if (cellAspect > 0) {
        let width = rect.width;
        let height = rect.height;
        if (aspect > cellAspect) height = rect.height * (cellAspect / aspect);
        else width = rect.width * (aspect / cellAspect);
        if (Number.isFinite(width) && Number.isFinite(height) && width > 0 && height > 0) {
          fit = {
            x: rect.x + (rect.width - width) / 2,
            y: rect.y + (rect.height - height) / 2,
            width,
            height,
          };
        }
      }
    }
    return {
      ...(isObj(previous) ? copy(previous) : {}),
      x: fit.x,
      y: fit.y,
      width: fit.width,
      height: fit.height,
      opacity: 1,
    };
  }

  const overlayUrl = (c) => `/ext/playout/overlay.html?channel=${encodeURIComponent(c)}`;

  /**
   * `grid` (§2.5): writes layers 1…n as the cells of a layout, plus the overlay page on layer 17 when asked.
   * A null (or missing) cell clears its layer, so a rebuilt grid never leaves a stale producer. The layer
   * machine's owner paths write through params, so the manifest checks every producer and transform.
   * The command entry point queues it, so the whole grid is one task on the serial queue.
   */
  async function runGrid(arg) {
    const bad = gridProblem(arg);
    if (bad) throw Object.assign(new Error(`command.playout.grid: ${bad.message}`), { code: bad.code });
    const c = arg.channel;
    const rects = layoutCells(arg.layout);
    const cells = rects.map((_, i) => arg.cells[i] ?? null);
    for (let i = 0; i < rects.length; i += 1) {
      const n = String(i + 1);
      const cell = cells[i];
      if (cell === null) {
        // Every key of the layer goes, not only the producer: a stale label or transform must not outlive it.
        await step(c, n, { type: 'command', name: 'clear' });
        continue;
      }
      await step(c, n, { type: 'take', producer: cell });
      // A built cell is visible: a layer left off by an earlier take must not stay black in the grid.
      await step(c, n, { type: 'set', prop: 'on', value: true });
      await step(c, n, { type: 'set', prop: 'label', value: gridLabel(cell) });
      await step(c, n, { type: 'set', prop: 'transform', value: gridTransform(c, n, rects[i], cell) });
    }
    const overlayLayer = String(OVERLAY_LAYER);
    if (arg.overlay === true) {
      await step(c, overlayLayer, { type: 'set', prop: 'on', value: true });
      await step(c, overlayLayer, { type: 'set', prop: 'transform', value: { ...FULL_FRAME } });
      await step(c, overlayLayer, { type: 'take', producer: { type: 'page', url: overlayUrl(c) } });
    } else if (isOverlayPage(snapshotValue(`${layerPrefix(c, OVERLAY_LAYER)}producer`))) {
      // Only our own overlay page: a layer 17 the operator filled with something else is not the grid's.
      await step(c, overlayLayer, { type: 'command', name: 'clear' });
    }
    await syncNow();
    return { channel: c, layout: arg.layout, layers: rects.length, overlay: arg.overlay === true };
  }

  /**
   * `multiview` (§3 T33): build a real channel composition of all inputs in component order. It creates a
   * dedicated `multiview` channel when none exists, chooses a layout that fits when the caller does not name
   * one, and runs `grid` with the inputs as cells plus the overlay page. The channel is an ordinary playout
   * channel: its `view` WHEP page or any stream output sees the one composed picture.
   */
  const FIT_LAYOUTS = ['2x2', '1+4', '1+5', '3x3', '2+8', '4x4']; // enough cells, smallest first
  function fittingLayout(count) {
    return FIT_LAYOUTS.find((name) => layoutCells(name).length >= count) ?? '4x4';
  }

  async function runMultiview(arg) {
    const wanted = typeof arg?.channel === 'string' && arg.channel ? arg.channel : 'multiview';
    if (!ID_RE.test(wanted)) throw Object.assign(new Error(`invalid channel id "${wanted}"`), { code: 'invalid-id' });
    if (arg?.layout !== undefined && !isLayout(arg.layout)) {
      throw Object.assign(new Error(`unknown layout ${JSON.stringify(arg.layout)} (one of ${layoutNames.join(', ')})`), { code: 400 });
    }
    const inputs = [...snapshot]
      .filter(([key]) => /^playout\.input\.[^.]+$/.test(key))
      .map(([key, entry]) => ({ id: key.slice('playout.input.'.length), record: entry.value }))
      .filter(({ record }) => isObj(record))
      .sort(
        (a, b) =>
          (Number(a.record.order) || 0) - (Number(b.record.order) || 0) ||
          String(a.record.name ?? a.id).localeCompare(String(b.record.name ?? b.id)) ||
          a.id.localeCompare(b.id),
      );
    let record = channels.get(wanted);
    if (!record) {
      const order = [...channels.values()].reduce((max, c) => Math.max(max, Number.isInteger(c?.order) ? c.order + 1 : 0), 0);
      record = { ...DEFAULT_CHANNEL, name: wanted === 'multiview' ? 'Multiview' : wanted, tally: false, order };
      await ctx.channels.put(wanted, record);
      // The command may run before the channel watch has delivered the new record; the composition is built
      // from this same record, so use it now. The watch later confirms it.
      channels.set(wanted, record);
    }
    const layout = isLayout(arg?.layout) ? arg.layout : fittingLayout(inputs.length);
    const rects = layoutCells(layout);
    const cells = rects.map((_, i) => (i < inputs.length ? { type: 'input', input: inputs[i].id } : null));
    const overlay = arg?.overlay !== false;
    await runGrid({ channel: wanted, layout, cells, overlay });
    return { channel: wanted, layout, inputs: Math.min(inputs.length, rects.length), layers: rects.length, overlay };
  }

  /** `clear`: every layer of the channel, or only the named one (its clip's stinger is cancelled first). */
  async function clearLayers(arg) {
    const c = commandChannel(arg);
    if (!c) throw Object.assign(new Error('no playout channel'), { code: 404 });
    const list = arg?.layer !== undefined ? [commandLayer(arg)] : [...new Set([...snapshot.keys()].filter((k) => k.startsWith(`playout.${c}.layer.`)).map((k) => k.split('.')[3]))];
    cancelStingerFor(c, arg?.layer !== undefined ? Number(list[0]) : null, 'cancelled');
    for (const n of list) if (hasKeys(c, n)) await step(c, n, { type: 'command', name: 'clear' });
    await syncNow();
    return { channel: c, layers: list.map(Number) };
  }

  /** `stopOutputs`: every channel's outputs, or one named channel's. A named channel must exist. */
  async function stopAllOutputs(arg) {
    const wanted = namedChannel(arg); // null: every channel
    const keys = [...snapshot.keys()].filter((k) => {
      const m = /^playout\.([^.]+)\.output\.[^.]+\.on$/.exec(k);
      return m && (!wanted || m[1] === wanted);
    });
    for (const key of keys) if (snapshotValue(key) === true) await params.set(key, false);
    await syncNow();
    return { outputs: keys.length };
  }

  // Every mutation command is one serial task: commands queue with the handlers, ticks and statuses instead of
  // racing them, and a failure (including a failed key write) rejects the request instead of being swallowed.
  const commandRuns = {
    grid: (arg) => serial(() => runGrid(arg)),
    multiview: (arg) => serial(() => runMultiview(arg)),
    play: (arg) => serial(() => layerCommand('play', arg)),
    cut: (arg) => serial(() => layerCommand('cut', arg)),
    stop: (arg) => serial(() => layerCommand('stop', arg)),
    pause: (arg) => serial(() => layerCommand('pause', arg)),
    stinger: (arg) => startStinger(arg), // it queues its start and cleanup phases; waiting for the clip stays outside
    clear: (arg) => serial(() => clearLayers(arg)),
    stopOutputs: (arg) => serial(() => stopAllOutputs(arg)),
  };
  const commandStop = ctx.commands?.registerAll ? await ctx.commands.registerAll(commandRuns) : null;

  // ── playout.schema: the pickers' ids and the producer fields per type (x-ui.remote) ──
  const schemaState = () => {
    const inputs = [...snapshot]
      .filter(([key]) => /^playout\.input\.[^.]+$/.test(key))
      .map(([key, entry]) => [key.split('.')[2], entry.value]);
    const byLayer = new Map();
    for (const key of snapshot.keys()) {
      const m = /^playout\.([^.]+)\.layer\.([^.]+)\.([^.]+)$/.exec(key);
      if (!m) continue;
      if (!byLayer.has(m[1])) byLayer.set(m[1], new Map());
      const layers = byLayer.get(m[1]);
      if (!layers.has(m[2])) layers.set(m[2], new Set());
      layers.get(m[2]).add(m[3]);
    }
    const devices = Array.isArray(snapshotValue('gst.devices')) ? snapshotValue('gst.devices') : [];
    const media = [...snapshot]
      .filter(([key]) => /^channel\.media\.[^.]+$/.test(key))
      .map(([key, entry]) => [key.split('.')[2], entry.value]);
    return { inputs, channels: [...channels], devices, layers: byLayer, media };
  };
  const stopSchema = bus.serve('playout.schema', (req) => schemaReply(manifest, req, schemaState()));
  await stopSchema.ready;

  // ── WHEP (T30): the hub's /playout/whep mount → a `playout=wr=<target>` graph → gst.webrtc.offer ──
  // The primitive status is in the snapshot (the `gst.*.status` watch above); a request waits for it,
  // because the engine builds a graph a moment after the key is written.
  async function waitForGraph(id, timeout = 4000) {
    const key = `gst.consumer.${id}.status`;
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
    request: (subject, payload) => bus.request(subject, payload),
    waitForGraph,
    status: () => snapshotValue('gst.status'),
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
          const at = Number.isFinite(Number(record?.order)) ? Number(record.order) : Infinity;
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
      input: (id) => snapshotValue(`playout.input.${id}`),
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
  // A previous backend run's `wr` graphs have no viewers: their sessions died with it.
  await whep.sweep(await listKeys('gst.consumer.>')).catch((err) => warn(`playout: WHEP sweep: ${err.message}`));

  const stopHttp =
    typeof bus.serve === 'function'
      ? bus.serve(
          'ext.playout.http',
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
        const record = snapshotValue(`playout.${c}.stinger`);
        stingerEvent({ channel: c, file: isObj(record) ? record.file : '', plan: null }, 'cancelled');
      }
      await syncNow();
    }).catch(() => {});
  }, 2000);
  staleTimer.unref?.();

  const stopChannels = () => {
    offChannels();
    for (const off of [...offs, ...mirrorOffs]) off?.();
    gstEventOff?.();
  };
  log(`playout channels: ${[...channels.keys()].join(', ') || 'none'}; engine: ${engineRecord(extGst, gstStatus).state}`);

  return () => {
    stopped = true;
    if (timer) clearInterval(timer);
    if (startTimer) clearTimeout(startTimer);
    if (staleTimer) clearTimeout(staleTimer);
    for (const token of stingers.values()) clearStingerTimers(token);
    stingers.clear();
    stopChannels();
    commandStop?.();
    stopSchema?.();
    stopHttp?.();
    // Viewers are told, and the `wr` graphs are removed at once instead of after their grace period.
    void whep.closeAll().catch((err) => warn(`playout: WHEP shutdown: ${err.message}`));
  };
}
