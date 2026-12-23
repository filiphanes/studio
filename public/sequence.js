/**
 * Playing a playlist file as a timeline: a rundown file (@studio/rundown-format) or an M3U playlist (@studio/m3u)
 * as a sequence of images and videos, each item's length, and where a timeline started at a known moment is now.
 *
 * A rundown's cues carry per-cue timing (`continue`: `end` plays the cue's length, `follow` its wait, `manual` holds
 * until the next step), per-cue and default transitions, and `loop`. A graphic plays the cues whose `media` (written
 * by the Rundown, see the format) is an image or video and skips the rest; the Rundown's engine plays every cue on
 * the server.
 *
 * Import-mapped as `@studio/sequence`: the OGraf Playlist graphic plays both, the Media panel shows a playlist's
 * length. Pure functions, no DOM: the timeline is computed, never measured, so every renderer window lands on the
 * same item from the same origin and the hub clock.
 */
import { mediaKindOfFile } from './media-channel.js';
import { isM3uFile, parseM3u, resolveUrl } from './m3u.js';
import { DEFAULT_TRANSITION_MS, isRundownFile, parseRundown, wayInto } from './rundown-format.js';
import { pathOf } from './util.js';

/** The length an image gets when neither the playlist nor the player names one (seconds). */
export const DEFAULT_IMAGE_SECONDS = 5;
export { DEFAULT_TRANSITION_MS };
const MIN_SECONDS = 0.04; // one frame: a zero length must not stall a timeline walk

const msOf = (v) => (v === '' || v == null || !Number.isFinite(Number(v)) ? null : Math.max(0, Number(v)));

/** Whether a file name or URL is something the playlist graphic plays: a rundown file or an M3U playlist. */
export const isPlaylistFile = (name) => isRundownFile(name) || isM3uFile(name);

/** What an item shows: 'image' | 'video' | 'audio' (an unknown extension plays as video). */
export const kindOfItem = (item) => mediaKindOfFile(item?.url) ?? 'video';

/**
 * A rundown record (as its file has it) as a playable sequence → `{ name, loop, transition, transitionDuration,
 * items }`, the items being `[{ url, title, duration, hold, follow, transition, transitionDuration }]`: the enabled
 * cues whose `media` is an image or video, resolved against the file's URL. `duration` is the cue's own length
 * (null: the file's; a picture in a group that plays by itself takes the group's hold); `hold` a cue that waits for the next step; `follow` the seconds a `follow` cue waits.
 */
export function sequenceOf(record, url = '/') {
  const items = [];
  const cues = Array.isArray(record?.items) ? record.items : [];
  const groups = new Map(cues.filter((cue) => cue?.group).map((cue) => [cue.id, cue]));
  for (const cue of cues) {
    const group = groups.get(cue?.parent);
    if (!cue || cue.enabled === false || group?.enabled === false) continue;
    const media = typeof cue.media === 'string' ? cue.media.trim() : '';
    const kind = media ? mediaKindOfFile(media) : null;
    if (kind !== 'image' && kind !== 'video') continue;
    const plays = group?.group === 'playlist'; // its subcues go on by themselves
    const cont = plays ? 'end' : cue.continue === 'end' || cue.continue === 'follow' ? cue.continue : 'manual';
    items.push({
      url: resolveUrl(media, url),
      title: typeof cue.title === 'string' ? cue.title : '',
      duration: Number(cue.duration) > 0 ? Number(cue.duration) : plays && kind === 'image' && Number(group.hold) > 0 ? Number(group.hold) : null,
      hold: cont === 'manual',
      follow: cont === 'follow' ? (msOf(cue.postWait) ?? 0) / 1000 : null,
      ...wayInto(cue, group),
    });
  }
  return {
    name: typeof record?.name === 'string' ? record.name : '',
    loop: record?.loop === true,
    ...wayInto(record),
    items,
  };
}

/**
 * Each item's length in seconds: Infinity for an item that holds (a rundown cue that waits for the next step), a
 * `follow` item's wait, the playlist's own length, else an image's `imageSeconds`, else what `probe(url)` reads from
 * the file (a video, audio), else `imageSeconds` again. `probe` may be async; the result is a Promise then.
 */
export function itemDurations(items, { imageSeconds = DEFAULT_IMAGE_SECONDS, probe = null } = {}) {
  const fallback = Number(imageSeconds) > 0 ? Number(imageSeconds) : DEFAULT_IMAGE_SECONDS;
  const own = (item) =>
    item?.hold
      ? Infinity
      : item?.follow != null
        ? Number(item.follow)
        : Number(item?.duration) > 0
          ? Number(item.duration)
          : kindOfItem(item) === 'image' || !probe
            ? fallback
            : null;
  const list = (items ?? []).map(own);
  if (list.every((d) => d != null)) return list.map((d) => Math.max(MIN_SECONDS, d));
  return Promise.all(
    list.map(async (d, i) => {
      if (d != null) return Math.max(MIN_SECONDS, d);
      const probed = Number(await probe(items[i].url).catch(() => 0));
      return Math.max(MIN_SECONDS, probed > 0 ? probed : fallback);
    }),
  );
}

/**
 * Where a timeline is at `now` (hub ms): it was at item `anchor.index` from `anchor.at` (hub ms) and has played on
 * through `durations` (seconds) since, wrapping when `loop`. → `{ index, offset, start, end, ended }`: the item,
 * the seconds into it, when it began and ends (hub ms; `end` null once a non-looping list holds its last item, and
 * for an item that holds: an Infinity duration). Null for an empty list.
 */
export function positionAt(durations, anchor = {}, now = 0, { loop = true } = {}) {
  const n = durations?.length ?? 0;
  if (!n) return null;
  const ms = durations.map((d) => Math.max(MIN_SECONDS, Number(d) || 0) * 1000);
  const total = ms.reduce((a, b) => a + b, 0);
  let i = Math.trunc(Number(anchor.index) || 0);
  i = loop ? ((i % n) + n) % n : Math.min(n - 1, Math.max(0, i));
  let start = anchor.at != null && Number.isFinite(Number(anchor.at)) ? Number(anchor.at) : now;
  let elapsed = Math.max(0, now - start);
  // A long-running loop skips its whole cycles at once instead of walking them.
  if (loop && elapsed > total) {
    const cycles = Math.floor(elapsed / total) - 1;
    if (cycles > 0) {
      start += cycles * total;
      elapsed -= cycles * total;
    }
  }
  for (;;) {
    if (elapsed < ms[i]) return { index: i, offset: elapsed / 1000, start, end: Number.isFinite(ms[i]) ? start + ms[i] : null, ended: false };
    if (!loop && i === n - 1) return { index: i, offset: ms[i] / 1000, start, end: null, ended: true };
    elapsed -= ms[i];
    start += ms[i];
    i = (i + 1) % n;
  }
}

/** The total length of the items in seconds (see itemDurations), as a Promise; 0 when an item holds (no end). */
export async function playlistSeconds(items, opts) {
  const total = (await itemDurations(items, opts)).reduce((a, b) => a + b, 0);
  return Number.isFinite(total) ? total : 0;
}

/** A playlist's name: its file name without `.m3u` / `.m3u8` / `.rundown.json`. */
export const playlistTitle = (name) => String(name ?? '').replace(/\.(m3u8?|rundown\.json)$/i, '');

/**
 * Fetch and read a playlist file (M3U or rundown) → `{ name, loop, transition, transitionDuration, items }`; an M3U
 * names no loop or transitions (null: the player's own settings).
 */
export async function loadSequence(url, { fetch: get = globalThis.fetch } = {}) {
  const res = await get(url, { cache: 'no-store' });
  if (!res.ok) throw new Error(`${res.status} ${res.statusText}`);
  const text = await res.text();
  if (isRundownFile(url)) {
    const record = parseRundown(text);
    if (!record) throw new Error('not a rundown file');
    return sequenceOf(record, url);
  }
  return { name: playlistTitle(pathOf(url).split('/').pop()), loop: null, transition: null, transitionDuration: null, items: parseM3u(text, url) };
}

/** Fetch and read a playlist file's items (see loadSequence). */
export const loadPlaylist = async (url, opts) => (await loadSequence(url, opts)).items;
