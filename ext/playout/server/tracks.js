/**
 * Recording by track: every channel of an audio device, a desk's USB for one, as a file of its own. The gst engine opens the
 * device, writes the files and measures the waveform (ext/gst/engine/src/capture.rs); this module says what it is to do, which is one
 * spec, `gst/<node>/capture/tracks`. The node is the one the device is on, not the one that plays the channels out.
 *
 *   KV      config/playout/recording         { node, device, name, format }: the device, and what the files are
 *           playout/recording/track/<n>      { name, on, stereo }: channel n; `on` unless it is false, `stereo` with the next one
 *           playout/recording/devices        [{ node, device, name, channels }]: the audio devices of every engine
 *           playout/recording/state          { state, error, channels, rate, epoch, lost, recording }: now
 *           playout/recording/wanted         what is being recorded, kept over a restart
 *   tokens  playout/@watchtracks/*           a view of the waveform
 *   stream  playout/@waveform                the waveform, five times a second, sent by the engine itself (waveform.js)
 *   request playout/@waveform                { bars, span? } → a frame of what was before
 *
 * The device is open while somebody looks or it is recorded, and closed otherwise: an open sound card costs, and on a Mac it shows.
 *
 * A recording is a wish that is kept (`wanted`) until somebody stops it. When the engine or the device goes away the files are
 * closed, and it goes on in a new folder, `… (2)`, when they are back; so it does after a restart, unless that took longer than
 * `RESUME_MS`: then the show is over.
 */
import { setTimeout as delay } from 'node:timers/promises';
import { fail } from '@studio/codes';
import { RECORDINGS } from '@studio/media-channel';
import { CONFIG, DEFAULT_FORMAT, DEVICES, FORMATS, PREFIX, STATE, TRACK, WANTED, WATCH, WAVEFORM, channelsOf, fileOf, sourceOf, tracksOf, two } from '../tracks.js';

const ID = 'tracks';
/** The device stays open this long after its last view went: another tab and back opens nothing. */
const LINGER_MS = 3000;
const RETRY_MS = 2000;
/** A recording says this often that it is there, and one that was not for so long does not go on by itself. */
const SEEN_MS = 60_000;
const RESUME_MS = 10 * 60_000;
/** A device may take its time, and the files of many tracks are closed one by one. */
const BEGIN_MS = 15_000;
const END_MS = 12_000;

/** `ograf/media/recordings/2026-12-24 10-00-00`, in this machine's time: in the media store, where Media lists it. */
export function folderOf(ms) {
  const d = new Date(ms);
  return `ograf/media/${RECORDINGS}/${d.getFullYear()}-${two(d.getMonth() + 1)}-${two(d.getDate())} ${two(d.getHours())}-${two(d.getMinutes())}-${two(d.getSeconds())}`;
}

export function createTracks({ bus, kv, params, log, warn }) {
  const engines = new Set(); // the nodes with an engine
  const unsure = new Set(); // those that may still hold a spec from before: KV outlives an engine, and this process
  const leads = new Set(); // their tokens
  const statuses = new Map(); // node → its engine's status
  const captures = new Map(); // node → the status of our capture there
  const lists = new Map(); // node → its devices
  const watchers = new Set();
  const waiting = new Set(); // called at every change
  let config = {};
  let recording = null; // playout/recording/wanted
  let last = null; // what the engine said of the last recording
  let given = null; // { node, spec } the engine has
  let refused = '';
  let announced = null; // the folder and state last told of
  let trouble = ''; // why the device is not open; the engine tries again and again
  let lingering = null;
  let retrying = null;
  let seeing = null;
  let closed = false;

  // ── what the engine is to do ──

  /** The chosen device as the engine lists it now, or null. */
  function chosen() {
    const found = lists.get(config.node)?.find(({ id }) => id === config.device);
    const channels = channelsOf(found?.caps);
    return channels ? { node: config.node, source: sourceOf(found), channels } : null;
  }

  /** One that records stays with its device, whatever is chosen meanwhile, also while that is not listed. */
  function wanted() {
    const at = recording ?? (watchers.size || lingering ? chosen() : null);
    if (!at || closed) return null;
    const { node, source, channels, folder, tracks } = at;
    return { node, spec: { id: ID, owner: 'playout', source, channels, waveform: WAVEFORM, recording: recording && { folder, tracks } } };
  }

  const keyOf = (node) => `gst/${node}/capture/${ID}`;
  const holds = (want) => JSON.stringify(want) === JSON.stringify(given);

  let writing = null;
  /** Gives the engine what it is to do now; one write at a time, and the last one wins. */
  function sync() {
    return (writing ??= (async () => {
      await null; // `writing` is set before it can be over
      clearTimeout(retrying);
      try {
        for (const node of unsure) {
          if (engines.has(node) && wanted()?.node !== node) await kv.delete(keyOf(node));
          unsure.delete(node);
        }
        for (let want = wanted(); !holds(want); want = wanted()) {
          if (want && !engines.has(want.node)) break; // it is given to the engine when that comes
          if (given && given.node !== want?.node && engines.has(given.node)) await kv.delete(keyOf(given.node));
          if (want) await kv.put(keyOf(want.node), want.spec);
          given = want;
          trouble = '';
        }
        refused = '';
      } catch (err) {
        refused = err.message;
        if (!closed) retrying = setTimeout(sync, RETRY_MS);
      } finally {
        writing = null;
      }
      changed();
    })());
  }

  // ── what is said of it ──

  const say = (key, value) => JSON.stringify(params.get(key)) === JSON.stringify(value) || params.set(key, value).catch((err) => warn(err.message));
  /** The engine writes past the hub, which would tell of new files: whoever lists the folder has to hear of them. */
  function announce(folder) {
    const [ns, ...path] = folder.split('/');
    bus.publish(`event/${ns}/file`, { data: { op: 'put', path: path.join('/') } });
  }
  const ours = (said) => !!said && (said.folder === recording?.folder || said.folder.startsWith(`${recording?.folder} (`));

  function changed() {
    const node = recording?.node ?? config.node;
    const status = given && engines.has(node) ? captures.get(node) : null;
    const capture = status?.capture;
    const said = capture?.recording ?? null;
    if (said) last = said;
    // Stopped while nobody looks: the capture goes before the engine has said that the files are closed.
    else if (!recording && last?.state === 'recording') last = { ...last, state: 'done' };
    const written = said && `${said.folder} ${said.state}`;
    if (written !== announced && (announced = written)) announce(said.folder);
    if (status?.state === 'error') trouble = status.error?.message || '—';
    else if (capture?.epoch) trouble = '';
    if (recording && ours(said) && said.state === 'failed') {
      warn(`the recording ended: ${said.error}`);
      keep(null).catch((err) => warn(err.message)); // a full disk is not less full for another try
    }
    const [state, error = ''] = !config.device && !recording ? [engines.size ? 'unset' : 'engine']
      : !engines.has(node) ? ['engine']
        : !recording && !chosen() ? ['missing']
          : refused ? ['failed', refused]
            : trouble ? ['failed', trouble]
              : capture?.epoch ? ['open']
                : [given ? 'opening' : 'idle'];
    const { channels = 0, tracks } = recording ?? chosen() ?? {};
    say(STATE, {
      state,
      error,
      channels,
      rate: capture?.rate || null,
      epoch: capture?.epoch ?? null,
      lost: capture?.rate ? Math.ceil(capture.lost / capture.rate) : 0, // seconds
      recording: recording ? { state: 'waiting', folder: recording.folder, ...(ours(said) && said), tracks: tracks.map((track) => track.channels[0]) } : last,
    });
    for (const look of waiting) look();
  }

  function publishDevices() {
    const devices = [...lists].flatMap(([node, list]) => (engines.has(node) ? list : []).filter((d) => d?.class?.startsWith('Audio/Source')).map((d) => ({ node, device: d.id, name: d.name, channels: channelsOf(d.caps) })));
    say(DEVICES, devices.sort((a, b) => b.channels - a.channels || a.name.localeCompare(b.name)));
  }

  /** Waits until `look()` returns something, and returns it; null when it takes too long. */
  const until = (look, ms) =>
    new Promise((resolve) => {
      const check = () => {
        const got = look();
        if (got) end(got);
      };
      const timer = setTimeout(() => end(null), ms);
      const end = (got) => {
        clearTimeout(timer);
        waiting.delete(check);
        resolve(got);
      };
      waiting.add(check);
      check();
    });

  // ── recording ──

  async function keep(next) {
    recording = next;
    clearInterval(seeing);
    if (next) seeing = setInterval(seen, SEEN_MS);
    await (next ? params.set(WANTED, next) : params.delete(WANTED));
    await sync();
  }
  const seen = () => recording && params.set(WANTED, (recording = { ...recording, seenAt: bus.now() }));
  const saidNow = () => captures.get(recording?.node ?? given?.node)?.capture?.recording;

  let turn = Promise.resolve();
  const inTurn = (fn) => () => {
    const done = turn.then(fn);
    turn = done.catch(() => {});
    return done;
  };

  const record = inTurn(async () => {
    if (recording) return;
    if (!config.device) throw fail('invalid', 'no audio device is chosen');
    if (!engines.has(config.node)) throw fail('offline', 'the GStreamer engine is not running');
    const at = chosen();
    if (!at) throw fail('not-found', `${config.name || config.device} is not connected`);
    const format = FORMATS[config.format] ?? FORMATS[DEFAULT_FORMAT];
    const encoder = format.encoders?.find((name) => statuses.get(at.node)?.encoders?.audio?.includes(name));
    if (format.encoders && !encoder) throw fail('unsupported', `the engine has no encoder for ${format.label}`);
    const tracks = tracksOf((n) => params.get(`${TRACK}${n}`), at.channels)
      .filter(({ on }) => on)
      .map((track) => ({ channels: track.channels, name: track.name, file: fileOf(track, format.ext), encode: format.chain(encoder, track.channels.length) }));
    if (!tracks.length) throw fail('invalid', 'every track is switched off');
    const now = bus.now();
    last = null;
    await keep({ ...at, folder: folderOf(now), seenAt: now, tracks });
    // One that fails clears `recording` itself (changed), and what was said of it stays in `last`.
    const got = await until(() => (!recording ? last : ours(saidNow()) && saidNow().state === 'recording' && saidNow()) || (trouble && { error: trouble }), BEGIN_MS);
    if (got?.state === 'recording') return void log(`recording ${tracks.length} track(s) to ${got.folder}`);
    await keep(null);
    throw fail('failed', got?.error || refused || 'the device did not open');
  });

  const stopRecording = inTurn(async () => {
    if (!recording) return;
    const { node, folder } = recording;
    await keep(null);
    // Nobody looks: the capture itself is gone, once its files are closed.
    const ended = () => {
      const { capture } = captures.get(node) ?? {};
      return !engines.has(node) || !capture ? { folder } : capture.recording?.state !== 'recording' && capture.recording;
    };
    const said = await until(ended, END_MS);
    if (said?.state === 'failed') throw fail('failed', said.error);
    log(`recorded ${said?.folder ?? folder}`);
  });

  // ── who looks, and who is there ──

  const offs = [];
  const follow = (pattern, map, then) =>
    offs.push(kv.watch(pattern, (key, value) => {
      const node = key.split('/')[1];
      if (value) map.set(node, value);
      else map.delete(node);
      then();
    }));

  return {
    commands: { record, stopRecording },
    owns: (key) => key.startsWith(PREFIX),

    /** Once KV has been read. */
    async start() {
      const held = params.get(WANTED);
      if (held && bus.now() - held.seenAt < RESUME_MS) {
        recording = held;
        seeing = setInterval(seen, SEEN_MS);
        log(`going on with the recording ${held.folder}`);
      } else if (held) await params.delete(WANTED);
      offs.push(
        bus.alive('lead/gst/*/*/*', (token, alive) => {
          const node = token.split('/')[2];
          if (alive) leads.add(token);
          else leads.delete(token);
          const there = [...leads].some((lead) => lead.split('/')[2] === node);
          if (there === engines.has(node)) return;
          if (there) engines.add(node);
          else engines.delete(node);
          if (there) unsure.add(node);
          if (given?.node === node) given = null; // it is told again when it is back; what it has already changes nothing
          publishDevices();
          sync();
        }),
        bus.alive(`${WATCH}/*`, (token, alive) => {
          clearTimeout(lingering);
          lingering = null;
          if (alive) watchers.add(token);
          else if (watchers.delete(token) && !watchers.size)
            lingering = setTimeout(() => {
              lingering = null;
              sync();
            }, LINGER_MS);
          sync();
        }),
        bus.serve(WAVEFORM, (query) => {
          if (!given) throw fail('offline', 'the device is not open');
          return bus.request(`gst/${given.node}/@waveform`, { id: ID, bars: query?.bars, span: query?.span ?? null });
        }),
        kv.watch(CONFIG, (_key, value) => {
          config = value ?? {};
          sync();
        }),
      );
      follow('gst/*/status', statuses, () => {});
      follow('gst/*/devices', lists, () => {
        publishDevices();
        sync();
      });
      follow(`gst/*/capture/${ID}/status`, captures, changed);
      await Promise.all(offs.map((off) => off.ready));
      publishDevices();
      changed();
    },

    /** The files of a running recording stay open: another process of this backend takes it over (`start`), and the engine closes them when the extension is off. */
    async stop() {
      offs.forEach((off) => off());
      clearTimeout(lingering);
      clearInterval(seeing);
      if (recording) await seen();
      else {
        closed = true;
        await Promise.race([writing?.then(sync) ?? sync(), delay(1000)]);
      }
      clearTimeout(retrying);
    },
  };
}
