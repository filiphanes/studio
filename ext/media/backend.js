/**
 * Media channels backend. A channel is `channel/media/<ch>`; clients write `media/<ch>/<param>` and this
 * backend applies each take and keeps the read-only `media/<ch>/live` record for OGraf links and renderers.
 * Commands: media/@command/take|playPause|stop|restart. Events: event/media/error. Requests: media/@suggest.
 * Keys and playback semantics: ext/media/README.md.
 */
import { fail } from '@studio/codes';
import { RECORDINGS, channelAccepts, mediaElapsed, mediaEnded, mediaKindOfFile, mediaTitle, mediaVisible } from '@studio/media-channel';
import { defaultsFor } from '@studio/schema-registry';
import { idFrom } from '@studio/keyexpr';
import { clamp, fold, hubNow } from '@studio/util';
import { attachOnline } from './online-backend.js';

/** How long a listing of the media store answers searches (a change of the store drops it sooner). */
const LIBRARY_MS = 10_000;
const KIND_ICONS = { image: 'media', video: 'play', audio: 'lyrics' };

const channelSlug = (value) => idFrom(value, [], { max: 40, fallback: 'channel', numericPrefix: 'layer' });

const num = (value, fallback = 0) => {
  if (value == null || value === '') return fallback;
  const n = Number(value);
  return Number.isFinite(n) ? n : fallback;
};

const decodedTitle = (file) => {
  const raw = mediaTitle(file);
  try {
    return decodeURIComponent(raw);
  } catch {
    return raw;
  }
};

/** The manifest's config.channels list → channel records { id: { name, kind, order } }. */
function channelRecords(list, kinds) {
  const out = {};
  (Array.isArray(list) ? list : []).forEach((c, i) => {
    const name = String(c?.name ?? '').trim().slice(0, 60);
    const id = channelSlug(c?.id || name);
    if (!id || out[id]) return;
    out[id] = { name: name || id, kind: kinds.includes(c?.kind) ? c.kind : 'any', order: i };
  });
  return out;
}

export async function activate(ctx) {
  const { config, createPresenter, log, bus, params, commands, manifest } = ctx;
  const properties = manifest?.properties ?? {};
  const channelKinds = properties['channel/media/*']?.properties?.kind?.enum ?? [];
  const streamSchema = properties['media/*/stream'] ?? {};
  const streams = streamSchema.enum ?? [];
  const streamDefault = streamSchema.default;
  const live = properties['media/*/live'] ?? {};
  const liveDefaults = defaultsFor(live, manifest ?? {});
  const volumeSchema = live.properties?.volume ?? {};
  const speedSchema = live.properties?.speed ?? {};
  const now = () => hubNow(bus);

  const channels = new Map(); // channel id → { p, name, kind }

  async function makeChannel(id) {
    const p = await createPresenter({ id: `media/${id}`, idle: { ...liveDefaults }, blank: false, derive: (live) => ({ visible: mediaVisible(live) }) });
    // Records saved before the origin existed keep their committed position; anchor it now.
    if (p.live?.file && !p.live.blank && !p.live.paused && !(Number(p.live.startedAt) > 0)) p.update({ startedAt: now() });
    return p;
  }

  const channelOf = (key) => {
    const id = key.split('/')[1];
    const entry = channels.get(id);
    if (!entry) throw fail('not-found', `unknown media channel "${id}"`);
    return entry.p;
  };

  // Elapsed is derived from one origin on the shared clock. Writes that move the playhead commit the
  // current position and re-anchor startedAt; a speed change only shifts the origin. Players and the
  // progress bar compute the same value, with no feedback reports and no echo.
  const begin = (patch = {}) => ({ ...patch, startedAt: now() });
  // What starts to play does so a moment from now, the same one for every page: each has the clip ready on its frame by
  // then (public/media-follower.js). Until then the playhead stands at `position`.
  const START_DELAY = clamp(num(config.startDelayMs, 150), 0, 2000);
  const start = (patch = {}) => ({ ...patch, startedAt: now() + START_DELAY });
  const hold = (p, patch = {}) => begin({ position: mediaElapsed(p.live, now()), ...patch });
  const needFile = (p) => {
    if (!p.live?.file) throw fail('invalid', 'choose a media file');
  };
  const play = (p) => {
    needFile(p);
    // A finished item rests at its out point: Play starts it again from the trim-in, as the media
    // graphics do at the end of a video.
    if (mediaEnded(p.live, now())) return p.update(start({ position: Math.max(0, num(p.live.start)), blank: false, paused: false }));
    if (!p.live.blank && !p.live.paused) return; // already running on the same origin
    p.update(start({ position: mediaElapsed(p.live, now()), blank: false, paused: false }));
  };

  // The file a `take` is putting on a channel and the way into it: the write of the file itself carries only the address.
  // The next file of the channel uses it up, whichever it is.
  const ways = new Map(); // channel id → { file, transition }

  // Parameters. A value replayed at startup (initial) is already reflected in the restored live record.
  const handlers = {
    file(p, value, id) {
      const file = String(value ?? '').trim();
      if (!file) throw fail('invalid', 'choose a media file');
      const itemKind = mediaKindOfFile(file);
      if (!itemKind) throw fail('invalid', `unknown media type: ${file}`);
      const way = ways.get(id);
      ways.delete(id);
      p.update((itemKind === 'image' ? begin : start)({ file, title: decodedTitle(file).slice(0, 120), itemKind, duration: liveDefaults.duration, blank: liveDefaults.blank, paused: liveDefaults.paused, position: liveDefaults.position, start: liveDefaults.start, end: liveDefaults.end, speed: liveDefaults.speed, transition: way?.file === file ? way.transition : liveDefaults.transition }));
    },
    paused(p, value) {
      if (!value) return play(p);
      needFile(p);
      if (p.live.blank || p.live.paused) return;
      p.update(hold(p, { paused: true }));
    },
    blank(p, value) {
      if (!value) return play(p);
      if (!p.live?.file || p.live.blank) return;
      p.update(hold(p, { blank: true, paused: false }));
    },
    position(p, value) {
      p.update((p.live?.blank || p.live?.paused ? begin : start)({ position: Math.max(0, num(value)) }));
    },
    loop(p, value) {
      p.update({ loop: !!value });
    },
    stream(p, value) {
      const stream = value ?? streamDefault;
      if (!streams.includes(stream)) throw fail('invalid', `stream is one of ${streams.join(', ')}`);
      p.update({ stream });
    },
    volume(p, value) {
      p.update({ volume: clamp(num(value, volumeSchema.default), volumeSchema.minimum, volumeSchema.maximum) });
    },
    // A speed change keeps the committed seek point and shifts the origin instead, so the playhead does
    // not jump when the rate changes. Keep the *visible* position, not the unclamped run time: after a loop
    // wrap or the out point the raw progress is past the window.
    speed(p, value) {
      const next = clamp(num(value, speedSchema.default), speedSchema.minimum, speedSchema.maximum);
      const l = p.live ?? {};
      const t = now();
      const origin = Number(l.startedAt);
      const base = Math.max(0, num(l.position));
      const advanced = l.blank || l.paused || !Number.isFinite(origin) || origin <= 0 ? 0 : Math.max(0, mediaElapsed(l, t) - base);
      p.update({ speed: next, startedAt: origin > t ? origin : t - (advanced * 1000) / next });
    },
    // Trim points do not move the origin, except that what is before the in point goes on from there. In and out are separate parameters (a panel writes both when a
    // marker moves); an out point at or before the in point simply means "no out point" (mediaLimit).
    in(p, value) {
      const from = Math.max(0, num(value));
      const l = p.live ?? {};
      if (!l.file || mediaElapsed({ ...l, start: 0, end: 0, duration: 0 }, now()) >= from) return p.update({ start: from });
      p.update((l.blank || l.paused ? begin : start)({ start: from, position: from }));
    },
    out(p, value) {
      p.update({ end: Math.max(0, num(value)) });
    },
    // Metadata learned by the panel after the take (the poster probe) lets every consumer hold the
    // playhead at the file's real end instead of running past it.
    duration(p, value) {
      if (!p.live?.file) return;
      const d = Math.max(0, num(value));
      if (!(d > 0) || Math.abs(num(p.live.duration) - d) < 0.05) return;
      p.update({ duration: d });
    },
  };
  for (const [name, handler] of Object.entries(handlers)) {
    params.on(
      `media/*/${name}`,
      (value, meta) => {
        if (meta.initial || meta.deleted) return;
        handler(channelOf(meta.key), value, meta.key.split('/')[1]);
      },
      { check: (_value, meta) => void (meta.deleted || channelOf(meta.key)) },
    );
  }

  // ── channels: seed, follow ──
  const seed = Array.isArray(config.channels) && config.channels.length ? config.channels : [{ id: 'program', name: 'Program', kind: 'any' }];
  params.seedChannels(channelRecords(seed, channelKinds));

  // One change at a time; a removed channel's keys (media/<id>/…) are deleted by the SDK.
  params.on('channel/media/*', async (rec, { key }) => {
    const id = key.split('/')[2];
    const entry = channels.get(id);
    if (rec === undefined) {
      if (!entry) return;
      entry.p.stop();
      channels.delete(id);
      return;
    }
    const name = String(rec?.name ?? id).slice(0, 60) || id;
    const kind = channelKinds.includes(rec?.kind) ? rec.kind : 'any';
    if (entry) Object.assign(entry, { name, kind });
    else channels.set(id, { p: await makeChannel(id), name, kind });
  });

  // ── commands: relative changes, each one or more parameter writes ──
  const target = (arg) => {
    const id = typeof arg === 'string' ? arg : (arg?.channel ?? arg?.value);
    const entry = channels.get(id);
    if (!entry) throw fail('not-found', id ? `unknown media channel "${id}"` : 'no media channel given');
    return { id, l: entry.p.live ?? {} };
  };
  const run = {
    async take({ channel, file, transition = null }) {
      const { id } = target(channel);
      const url = String(file ?? '').trim();
      if (!mediaKindOfFile(url)) throw fail('invalid', url ? `unknown media type: ${url}` : 'choose a media file');
      ways.set(id, { file: url, transition: transition && transition.style !== 'cut' && transition.duration > 0 ? transition : null });
      await params.set(`media/${id}/file`, url);
    },
    async playPause(arg) {
      const { id, l } = target(arg);
      if (!l.file) throw fail('invalid', 'choose a media file');
      if (!l.blank && !l.paused && !mediaEnded(l, now())) await params.set(`media/${id}/paused`, true);
      else if (l.blank) await params.set(`media/${id}/blank`, false);
      else await params.set(`media/${id}/paused`, false);
    },
    async stop(arg) {
      const { id, l } = target(arg);
      if (l.file) await params.set(`media/${id}/blank`, true);
    },
    async restart(arg) {
      const { id, l } = target(arg);
      if (!l.file) throw fail('invalid', 'choose a media file');
      // Seek while held, then play: the item starts from its in point without a visible jump.
      await params.set(`media/${id}/position`, Math.max(0, num(l.start)));
      await params.set(`media/${id}/paused`, false);
      await params.set(`media/${id}/blank`, false);
    },
  };
  await commands.registerAll(run); // keys and input: the manifest's "commands"

  // ── media/@suggest: the shared media store's files by name, for a field that takes one (`x-ui.suggest`) ──
  // Listed through the hub, which knows the files of every agent of the show, not only this machine's.
  const store = ctx.files.in('ograf');
  const listFolder = async (dir) => {
    const entries = await store.list(dir).catch((err) => {
      if (err.status === 404) return []; // no media yet, or a folder deleted meanwhile
      throw err;
    });
    const nested = await Promise.all(entries.filter((x) => x.type === 'dir').map((x) => listFolder(x.path)));
    const folder = dir.replace(/^media\/?/, '');
    const own = entries.flatMap((x) => {
      const kind = x.type === 'file' ? mediaKindOfFile(x.name) : null;
      return kind ? [{ url: x.url, name: x.name, folder, kind, mtime: Number(x.mtime) || 0, words: fold(`${folder} ${x.name}`), key: fold(x.name) }] : [];
    });
    return [...own, ...nested.flat()];
  };
  let library = null; // { at, files: Promise }
  const libraryFiles = () => {
    if (!library || Date.now() - library.at > LIBRARY_MS) {
      const entry = { at: Date.now(), files: listFolder('media') };
      library = entry;
      entry.files.catch(() => library === entry && (library = null)); // a failed listing is not kept
    }
    return library.files;
  };
  store.onChange(() => (library = null));
  bus.serve('media/@suggest', async ({ q = '', limit = 12, address = '' } = {}) => {
    const text = String(q ?? '').trim();
    const words = fold(text).split(/\s+/).filter(Boolean);
    // One recording is dozens of files: they are found by name and folder, and leave the list of the newest to the rest.
    const matches = text.startsWith('/files/') ? (f) => f.url.startsWith(text) : (f) => (words.length ? words.every((w) => f.words.includes(w)) : f.folder.split('/')[0] !== RECORDINGS);
    const kind = channels.get(/^media\/([^/]+)\/file$/.exec(String(address ?? ''))?.[1])?.kind; // only what the channel plays
    const rank = (f) => (f.key.startsWith(words[0]) ? 0 : 1);
    // A search puts names that start with it first; with nothing searched for, the newest files come first.
    const order = words.length ? (a, b) => rank(a) - rank(b) : (a, b) => b.mtime - a.mtime;
    return {
      items: (await libraryFiles())
        .filter((f) => channelAccepts(kind, f.kind) && matches(f))
        .sort((a, b) => order(a, b) || a.name.localeCompare(b.name, undefined, { numeric: true }) || a.folder.localeCompare(b.folder))
        .slice(0, clamp(num(limit, 12), 1, 50))
        .map((f) => ({ value: f.url, label: f.name, hint: f.folder, title: f.url, icon: KIND_ICONS[f.kind] })),
    };
  });

  const online = await attachOnline(ctx);
  await params.start(); // brings up the channels
  await online.afterStart();
  log(`media channels: ${[...channels.values()].map((c) => c.name).join(', ') || 'none'}`);
  return async () => {
    await online.cleanup();
  };
}
