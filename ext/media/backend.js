/**
 * Media channels backend. A channel is a presenter-like live record that the Media panel drives
 * and OGraf source links consume. It owns no sources, targets or files: the user connects an OGraf
 * source field to `media.<channel>.live` values in the Inspector, and OGraf applies them.
 *
 * KV
 *   config.media.channels  [{ id, name, kind }]   user-named channels (persisted)
 *   media.<id>.live        { file, title, itemKind, blank, paused, position, startedAt, start, end, loop, volume, speed, duration }
 *                          position is the base at startedAt (hub ms); players derive elapsed from both.
 * Bus
 *   media.<id>.cmd.go|play|playPause|pause|stop|seek|loop|volume|speed|trim|restart|duration
 */
import { MEDIA_CHANNEL_KINDS, MEDIA_DEFAULTS, mediaElapsed, mediaEnded, mediaKindOfFile, mediaTitle } from '../../public/media-channel.js';
import { actions as actionDefs } from './actions.js';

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
const truthy = (value) => value === true || value === 'true' || value === 1 || value === '1';

function normalizeChannels(list) {
  const seen = new Set();
  const out = [];
  for (const c of Array.isArray(list) ? list : []) {
    const name = String(c?.name ?? '').trim().slice(0, 60);
    const id = channelSlug(c?.id || name);
    if (!id || seen.has(id)) continue;
    seen.add(id);
    out.push({ id, name: name || id, kind: MEDIA_CHANNEL_KINDS.includes(c?.kind) ? c.kind : 'any' });
  }
  return out;
}

export async function activate(ctx) {
  const { kv, config, createPresenter, log, warn, bus } = ctx;
  const now = () => (typeof bus?.now === 'function' ? bus.now() : Date.now());
  for (const def of actionDefs) await ctx.actions.register(def);

  const listKey = 'config.media.channels';
  const presenters = new Map(); // channel id → { presenter, name }
  let channels = [];
  let syncQueue = Promise.resolve();
  let stopped = false;

  async function makePresenter(channel) {
    const id = `media.${channel.id}`;
    let self = null;
    const command = (patch) => {
      if (!self) return;
      self.update(patch);
    };
    // Elapsed is derived from one origin on the shared clock. Commands that move the playhead
    // commit the current position and re-anchor startedAt; a speed change only shifts the origin.
    // Players and the progress bar compute the same value, with no feedback reports and no echo.
    const elapsed = () => mediaElapsed(self?.live, now());
    const begin = (patch = {}) => ({ ...patch, startedAt: now(), updated: Date.now() });
    const hold = (patch = {}) => begin({ position: elapsed(), ...patch });
    const valueOf = (d) => (typeof d === 'object' && d ? d.value : d);
    // A command sent without a payload arrives as '' (NATS empty payload). Number('') is 0, which
    // used to make a bare `media.<channel>.cmd.pause`/`.stop` jump the playhead to the start.
    // Treat it as "not given" so those commands keep the position they captured.
    const givenPosition = (d) => {
      const value = typeof d === 'object' && d ? (d.position ?? d.value) : d;
      if (value == null || value === '') return null;
      const n = Number(value);
      return Number.isFinite(n) ? Math.max(0, n) : null;
    };

    const go = (d) => {
      const value = typeof d === 'string' ? { file: d } : d && typeof d === 'object' ? d : {};
      const file = String(value.file ?? value.value ?? '').trim();
      if (!file) throw new Error('choose a media file');
      const itemKind = value.itemKind ?? value.kind ?? mediaKindOfFile(file);
      if (!itemKind) throw new Error('unknown media type');
      command(begin({
        file,
        title: String(value.title ?? mediaTitle(file)).slice(0, 120),
        itemKind,
        duration: Math.max(0, num(value.duration)),
        blank: false,
        paused: false,
        position: 0,
        start: 0,
        end: 0,
      }));
    };
    const stop = (d) => {
      const position = givenPosition(d);
      command(hold({ blank: true, paused: false, ...(position == null ? {} : { position }) }));
    };
    const pause = (d) => {
      if (!self?.live?.file) throw new Error('choose a media file');
      if (self.live.blank) return;
      const position = givenPosition(d);
      command(hold({ paused: true, ...(position == null ? {} : { position }) }));
    };
    const play = () => {
      if (!self?.live?.file) throw new Error('choose a media file');
      // A finished item rests at its out point: Play starts it again from the trim-in, as the
      // media graphics do at the end of a video.
      if (mediaEnded(self.live, now())) {
        command(begin({ position: Math.max(0, num(self.live.start)), blank: false, paused: false }));
        return;
      }
      if (!self.live.blank && !self.live.paused) return; // already running on the same origin
      command(hold({ blank: false, paused: false }));
    };
    const playPause = () => {
      if (!self?.live?.file) throw new Error('choose a media file');
      const l = self.live;
      if (!l.blank && !l.paused && !mediaEnded(l, now())) return pause();
      return play();
    };
    const seek = (d) => {
      const position = givenPosition(d);
      if (position == null) return;
      command(begin({ position }));
    };
    const p = await createPresenter({
      id,
      idle: { ...MEDIA_DEFAULTS },
      commands: {
        go,
        play,
        playPause,
        pause,
        stop,
        seek,
        loop: (d) => {
          const value = valueOf(d);
          if (value == null || value === '') return;
          command({ loop: truthy(value), updated: Date.now() });
        },
        volume: (d) => {
          const value = valueOf(d);
          if (value == null || value === '') return;
          command({ volume: clamp(num(value, 100), 0, 100), updated: Date.now() });
        },
        // A speed change keeps the committed seek point and shifts the origin instead, so the
        // playhead does not jump when the rate changes. Trim points do not affect elapsed at all.
        speed: (d) => {
          const value = valueOf(d);
          if (value == null || value === '') return;
          const next = clamp(num(value, 1), 0.25, 4);
          const l = self?.live ?? {};
          const t = now();
          const origin = Number(l.startedAt);
          // Keep the *visible* position, not the unclamped run time: after a loop wrap or the out
          // point the raw progress is past the window and would make the playhead jump on a speed
          // change. `position` stays the base; only the distance advanced from it is re-anchored.
          const base = Math.max(0, num(l.position));
          const advanced = l.blank || l.paused || !Number.isFinite(origin) || origin <= 0 ? 0 : Math.max(0, mediaElapsed(l, t) - base);
          command({ speed: next, startedAt: t - (advanced * 1000) / next, updated: Date.now() });
        },
        trim: (d) => {
          if (!d || typeof d !== 'object') return;
          if (d.start === undefined && d.in === undefined && d.end === undefined && d.out === undefined) return;
          let start = Math.max(0, num(d.start ?? d.in));
          let end = Math.max(0, num(d.end ?? d.out));
          if (end && end < start) [start, end] = [end, start];
          command({ start, end, updated: Date.now() });
        },
        // Metadata learned by the panel after the take (the poster probe) lets every consumer hold
        // the playhead at the file's real end instead of running past it.
        duration: (d) => {
          if (!self?.live?.file) return;
          const raw = typeof d === 'object' && d ? (d.duration ?? d.value) : d;
          if (raw == null || raw === '') return;
          const value = Math.max(0, num(raw));
          if (!(value > 0) || Math.abs(num(self.live.duration) - value) < 0.05) return;
          command({ duration: value, updated: Date.now() });
        },
        restart: () => {
          if (!self?.live?.file) throw new Error('choose a media file');
          command(begin({ position: Math.max(0, num(self.live.start)), blank: false, paused: false }));
        },
      },
    });
    self = p;
    // Records saved before the origin existed keep their committed position; anchor it now.
    if (p.live?.file && !p.live.blank && !p.live.paused && !(Number(p.live.startedAt) > 0)) p.update({ startedAt: now() });
    p.start();
    return p;
  }

  async function syncChannels(list) {
    if (stopped) return;
    const next = normalizeChannels(list);
    if (Array.isArray(list) && JSON.stringify(list) !== JSON.stringify(next)) {
      // Keep the shared list in the same normalized form the presenters and OGraf use.
      await kv.put(listKey, next).catch(() => {});
    }
    const nextIds = new Set(next.map((c) => c.id));
    for (const [id, row] of [...presenters]) {
      if (nextIds.has(id)) {
        const channel = next.find((c) => c.id === id);
        if (channel && row.name !== channel.name) {
          // Keep the live record; recreate the presenter so the channel name is current.
          row.presenter.stop();
          presenters.delete(id);
        }
      } else {
        row.presenter.stop();
        presenters.delete(id);
        kv.delete(`media.${id}.live`).catch(() => {});
      }
    }
    channels = next;
    for (const channel of channels) {
      if (presenters.has(channel.id)) continue;
      try {
        const presenter = await makePresenter(channel);
        presenters.set(channel.id, { presenter, name: channel.name });
      } catch (err) {
        warn(`media channel ${channel.id}: ${err.message}`);
      }
    }
  }

  const queueSync = (list) => {
    syncQueue = syncQueue.then(() => syncChannels(list)).catch((err) => warn(`media channels: ${err.message}`));
    return syncQueue;
  };

  const stored = await kv.get(listKey).catch(() => null);
  const seed = normalizeChannels(Array.isArray(stored) ? stored : Array.isArray(config.channels) && config.channels.length ? config.channels : [{ id: 'program', name: 'Program', kind: 'any' }]);
  if (!Array.isArray(stored)) await kv.put(listKey, seed).catch((err) => warn(`seed channels: ${err.message}`));
  await queueSync(Array.isArray(stored) ? stored : seed);

  const offChannels = kv.watch(listKey, (_k, value) => {
    if (Array.isArray(value)) queueSync(value);
  });
  // Operator actions carry the channel the invoking panel is showing; the backend does the work.
  const offActions = ctx.bus.subscribe('actions.media.*', (d, subject) => {
    const id = subject.slice('actions.media.'.length);
    const entry = presenters.get(d?.channel ?? d?.value);
    if (!entry) return;
    const p = entry.presenter;
    try {
      if (id === 'playPause') {
        if (!p.live?.file) return;
        p.run('playPause').catch((err) => warn(`actions.media.${id}: ${err.message}`));
      } else if (id === 'stop') {
        if (!p.live?.file) return;
        p.run('stop').catch((err) => warn(`actions.media.${id}: ${err.message}`));
      } else if (id === 'restart') {
        p.run('restart').catch((err) => warn(`actions.media.${id}: ${err.message}`));
      } else if (['go', 'seek', 'trim', 'loop', 'volume', 'speed', 'duration'].includes(id)) {
        // Value commands: the invoking panel forwards { channel, … } (the payload the cmd subjects take).
        p.run(id, d).catch((err) => warn(`actions.media.${id}: ${err.message}`));
      }
    } catch (err) {
      warn(`actions.media.${id}: ${err.message}`);
    }
  });
  log(`media channels: ${channels.map((c) => c.name).join(', ') || 'none'}`);

  return async () => {
    stopped = true;
    offChannels?.();
    offActions?.();
    for (const [id] of [...presenters]) {
      presenters.get(id)?.presenter.stop();
      presenters.delete(id);
    }
    await syncQueue.catch(() => {});
  };
}
