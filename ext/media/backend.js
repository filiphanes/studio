/**
 * Media channels backend. A channel is `channel/media/<ch>`; clients write `media/<ch>/<param>` and this
 * backend applies each take and keeps the read-only `media/<ch>/live` record for OGraf links and renderers.
 * Commands: media/@command/playPause|stop|restart. Events: event/media/error.
 * Keys and playback semantics: ext/media/README.md.
 */
import { MEDIA_CHANNEL_KINDS, MEDIA_DEFAULTS, mediaElapsed, mediaEnded, mediaKindOfFile, mediaTitle, mediaVisible } from '../../public/media-channel.js';
import { idFrom } from '../../public/keyexpr.js';
import { clamp, hubNow } from '../../public/util.js';

const PARAMS = ['file', 'paused', 'blank', 'position', 'loop', 'volume', 'speed', 'in', 'out', 'duration'];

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
function channelRecords(list) {
  const out = {};
  (Array.isArray(list) ? list : []).forEach((c, i) => {
    const name = String(c?.name ?? '').trim().slice(0, 60);
    const id = channelSlug(c?.id || name);
    if (!id || out[id]) return;
    out[id] = { name: name || id, kind: MEDIA_CHANNEL_KINDS.includes(c?.kind) ? c.kind : 'any', order: i };
  });
  return out;
}

export async function activate(ctx) {
  const { config, createPresenter, log, bus, params, commands } = ctx;
  const now = () => hubNow(bus);

  const channels = new Map(); // channel id → { p, name, kind }

  async function makeChannel(id) {
    const p = await createPresenter({ id: `media/${id}`, idle: { ...MEDIA_DEFAULTS }, blank: false, derive: (live) => ({ visible: mediaVisible(live) }) });
    // Records saved before the origin existed keep their committed position; anchor it now.
    if (p.live?.file && !p.live.blank && !p.live.paused && !(Number(p.live.startedAt) > 0)) p.update({ startedAt: now() });
    return p;
  }

  const channelOf = (key) => {
    const id = key.split('/')[1];
    const entry = channels.get(id);
    if (!entry) throw new Error(`unknown media channel "${id}"`);
    return entry.p;
  };

  // Elapsed is derived from one origin on the shared clock. Writes that move the playhead commit the
  // current position and re-anchor startedAt; a speed change only shifts the origin. Players and the
  // progress bar compute the same value, with no feedback reports and no echo.
  const begin = (patch = {}) => ({ ...patch, startedAt: now() });
  const hold = (p, patch = {}) => begin({ position: mediaElapsed(p.live, now()), ...patch });
  const needFile = (p) => {
    if (!p.live?.file) throw new Error('choose a media file');
  };
  const play = (p) => {
    needFile(p);
    // A finished item rests at its out point: Play starts it again from the trim-in, as the media
    // graphics do at the end of a video.
    if (mediaEnded(p.live, now())) return p.update(begin({ position: Math.max(0, num(p.live.start)), blank: false, paused: false }));
    if (!p.live.blank && !p.live.paused) return; // already running on the same origin
    p.update(hold(p, { blank: false, paused: false }));
  };

  // Parameters. A value replayed at startup (initial) is already reflected in the restored live record.
  const handlers = {
    file(p, value) {
      const file = String(value ?? '').trim();
      if (!file) throw new Error('choose a media file');
      const itemKind = mediaKindOfFile(file);
      if (!itemKind) throw new Error(`unknown media type: ${file}`);
      p.update(begin({ file, title: decodedTitle(file).slice(0, 120), itemKind, duration: 0, blank: false, paused: false, position: 0, start: 0, end: 0 }));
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
      p.update(begin({ position: Math.max(0, num(value)) }));
    },
    loop(p, value) {
      p.update({ loop: !!value });
    },
    volume(p, value) {
      p.update({ volume: clamp(num(value, 100), 0, 100) });
    },
    // A speed change keeps the committed seek point and shifts the origin instead, so the playhead does
    // not jump when the rate changes. Keep the *visible* position, not the unclamped run time: after a loop
    // wrap or the out point the raw progress is past the window.
    speed(p, value) {
      const next = clamp(num(value, 1), 0.25, 4);
      const l = p.live ?? {};
      const t = now();
      const origin = Number(l.startedAt);
      const base = Math.max(0, num(l.position));
      const advanced = l.blank || l.paused || !Number.isFinite(origin) || origin <= 0 ? 0 : Math.max(0, mediaElapsed(l, t) - base);
      p.update({ speed: next, startedAt: t - (advanced * 1000) / next });
    },
    // Trim points do not move the origin. In and out are separate parameters (a panel writes both when a
    // marker moves); an out point at or before the in point simply means "no out point" (mediaLimit).
    in(p, value) {
      p.update({ start: Math.max(0, num(value)) });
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
  for (const name of PARAMS) {
    params.on(
      `media/*/${name}`,
      (value, meta) => {
        if (meta.initial || meta.deleted) return;
        handlers[name](channelOf(meta.key), value);
      },
      { check: (_value, meta) => void (meta.deleted || channelOf(meta.key)) },
    );
  }

  // ── channels: seed, follow ──
  await ctx.channels.ready();
  const seed = Array.isArray(config.channels) && config.channels.length ? config.channels : [{ id: 'program', name: 'Program', kind: 'any' }];
  await ctx.channels.seed(channelRecords(seed));

  // ctx.channels runs this one change at a time; a removed channel's keys (media/<id>/…) are deleted by the SDK.
  async function sync(id, rec) {
    const entry = channels.get(id);
    if (rec === undefined) {
      if (!entry) return;
      entry.p.stop();
      channels.delete(id);
      return;
    }
    const name = String(rec?.name ?? id).slice(0, 60) || id;
    const kind = MEDIA_CHANNEL_KINDS.includes(rec?.kind) ? rec.kind : 'any';
    if (entry) Object.assign(entry, { name, kind });
    else channels.set(id, { p: await makeChannel(id), name, kind });
  }
  // watch() replays the current channels first, so this also brings up the existing channels.
  await ctx.channels.watch(sync).ready;

  // ── commands: relative changes, each one or more parameter writes ──
  const target = (arg) => {
    const id = typeof arg === 'string' ? arg : (arg?.channel ?? arg?.value);
    const entry = channels.get(id);
    if (!entry) throw new Error(id ? `unknown media channel "${id}"` : 'no media channel given');
    return { id, l: entry.p.live ?? {} };
  };
  const run = {
    async playPause(arg) {
      const { id, l } = target(arg);
      if (!l.file) throw new Error('choose a media file');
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
      if (!l.file) throw new Error('choose a media file');
      // Seek while held, then play: the item starts from its in point without a visible jump.
      await params.set(`media/${id}/position`, Math.max(0, num(l.start)));
      await params.set(`media/${id}/paused`, false);
      await params.set(`media/${id}/blank`, false);
    },
  };
  await commands.registerAll(run); // keys and input: the manifest's "commands"

  log(`media channels: ${[...channels.values()].map((c) => c.name).join(', ') || 'none'}`);
}
