/**
 * Media channels backend. A channel is an instance (`channel.media.<ch>`): a user-named player whose
 * transport is state. Clients — the Media panel, rundown cues, control surfaces, `nats kv put` — write the
 * channel's parameters; this backend applies each write and keeps the read-only output
 * `media.<ch>.live` consistent, which OGraf source links and renderer pages consume. It owns no sources,
 * targets or files.
 *
 * Instances (KV, persisted)
 *   channel.media.<ch>   { name, kind: any|image|video|audio, order? }
 * Parameters (KV `media.<ch>.<param>`; a write is a take — the live record is the state, a parameter is the
 * last write)
 *   file      "url"     take the item: start it from the beginning, unblank, unpause (the trim is reset)
 *   paused    bool      pause (commits the position) / resume (re-anchors the origin; at the out point:
 *                       restart from the in point)
 *   blank     bool      true = stopped and hidden (commits the position); false = play
 *   position  seconds   seek
 *   loop      bool      volume 0–100      speed 0.25–4 (keeps the visible playhead)
 *   in, out   seconds   trim of the item on air (0 = none)
 *   duration  seconds   learned metadata of the item on air (the panel's probe)
 * Output (KV, read-only)
 *   media.<ch>.live        { file, title, itemKind, blank, paused, position, startedAt, start, end, loop, volume,
 *                            speed, duration } — position is the base at startedAt (hub ms); players derive
 *                            elapsed from both and the hub clock.
 * Actions  action.media.playPause | stop | restart   (arg: { channel } or the channel id)
 * Events   event.media.error (a rejected write or a failed take; `address` names the parameter)
 */
import { MEDIA_CHANNEL_KINDS, MEDIA_DEFAULTS, mediaElapsed, mediaEnded, mediaKindOfFile, mediaTitle, mediaVisible } from '../../public/media-channel.js';

const PARAMS = ['file', 'paused', 'blank', 'position', 'loop', 'volume', 'speed', 'in', 'out', 'duration'];

const slug = (value) =>
  String(value ?? '')
    .normalize('NFD')
    .replace(/\p{M}/gu, '')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 40) || 'channel';
const channelSlug = (value) => {
  const base = slug(value);
  return /^\d+$/.test(base) ? `layer-${base}` : base;
};

const num = (value, fallback = 0) => {
  if (value == null || value === '') return fallback;
  const n = Number(value);
  return Number.isFinite(n) ? n : fallback;
};
const clamp = (value, min, max) => Math.min(max, Math.max(min, value));

const decodedTitle = (file) => {
  const raw = mediaTitle(file);
  try {
    return decodeURIComponent(raw);
  } catch {
    return raw;
  }
};

/** The old `config.media.channels` list (or manifest config.channels) → instance records { id: { name, kind, order } }. */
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
  const { kv, config, createPresenter, log, warn, bus, params, actions } = ctx;
  const now = () => (typeof bus?.now === 'function' ? bus.now() : Date.now());

  const channels = new Map(); // channel id → { p, name, kind }
  let queue = Promise.resolve();
  let stopped = false;

  async function makeChannel(id) {
    const p = await createPresenter({ id: `media.${id}`, idle: { ...MEDIA_DEFAULTS }, blank: false, derive: (live) => ({ visible: mediaVisible(live) }) });
    // Records saved before the origin existed keep their committed position; anchor it now.
    if (p.live?.file && !p.live.blank && !p.live.paused && !(Number(p.live.startedAt) > 0)) p.update({ startedAt: now() });
    return p;
  }

  const channelOf = (key) => {
    const id = key.split('.')[1];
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
    params.on(`media.*.${name}`, (value, meta) => {
      if (meta.initial || meta.deleted) return;
      handlers[name](channelOf(meta.key), value);
    });
  }

  // ── channels: migrate, seed, follow ──
  await ctx.channels.ready();
  const legacy = await kv.get('config.media.channels').catch(() => null);
  if (Array.isArray(legacy)) {
    for (const [id, rec] of Object.entries(channelRecords(legacy))) {
      if (!ctx.channels.get(id)) await ctx.channels.put(id, rec).catch((err) => warn(`migrate channel ${id}: ${err.message}`));
    }
    await kv.delete('config.media.channels');
    log(`migrated ${legacy.length} media channel(s) from config.media.channels to channel.media.*`);
  }
  const seed = Array.isArray(config.channels) && config.channels.length ? config.channels : [{ id: 'program', name: 'Program', kind: 'any' }];
  await ctx.channels.seed(channelRecords(seed));

  async function sync(id, rec) {
    if (stopped) return;
    const entry = channels.get(id);
    if (rec === undefined) {
      if (!entry) return;
      entry.p.stop();
      channels.delete(id);
      // A removed channel takes its output and parameters with it.
      await Promise.allSettled([kv.delete(`media.${id}.live`), ...PARAMS.map((name) => kv.delete(`media.${id}.${name}`))]);
      return;
    }
    const name = String(rec?.name ?? id).slice(0, 60) || id;
    const kind = MEDIA_CHANNEL_KINDS.includes(rec?.kind) ? rec.kind : 'any';
    if (entry) Object.assign(entry, { name, kind });
    else channels.set(id, { p: await makeChannel(id), name, kind });
  }
  // watch() replays the current channels first, so this also brings up the existing channels.
  const offInstances = ctx.channels.watch((id, rec) => {
    queue = queue.then(() => sync(id, rec)).catch((err) => warn(`media channel ${id}: ${err.message}`));
  });
  await new Promise((r) => setTimeout(r, 0));
  await queue;

  // ── actions: relative changes, each one or more parameter writes ──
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
      if (!l.blank && !l.paused && !mediaEnded(l, now())) await params.set(`media.${id}.paused`, true);
      else if (l.blank) await params.set(`media.${id}.blank`, false);
      else await params.set(`media.${id}.paused`, false);
    },
    async stop(arg) {
      const { id, l } = target(arg);
      if (l.file) await params.set(`media.${id}.blank`, true);
    },
    async restart(arg) {
      const { id, l } = target(arg);
      if (!l.file) throw new Error('choose a media file');
      // Seek while held, then play: the item starts from its in point without a visible jump.
      await params.set(`media.${id}.position`, Math.max(0, num(l.start)));
      await params.set(`media.${id}.paused`, false);
      await params.set(`media.${id}.blank`, false);
    },
  };
  await actions.registerAll(run); // keys and input: the manifest's "actions"
  await ctx.cues.register({
    id: 'media',
    title: 'Media',
    i18n: { sk: { title: 'Médiá' } },
    icon: 'media',
    address: 'media.program.file',
    value: '',
    match: 'media.>',
    order: 30,
  });

  log(`media channels: ${[...channels.values()].map((c) => c.name).join(', ') || 'none'}`);

  return async () => {
    stopped = true;
    offInstances?.();
    await queue.catch(() => {});
    for (const entry of channels.values()) entry.p.stop();
    channels.clear();
  };
}
