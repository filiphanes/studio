/**
 * A playlist file as a list of images and videos: a rundown file (@studio/rundown-format) or an M3U playlist
 * (@studio/m3u), and how long it lasts. Import-mapped as `@studio/sequence`; the Library reads playlists with it.
 */
import { mediaKindOfFile } from './media-channel.js';
import { parseM3u, resolveUrl } from './m3u.js';
import { isRundownFile, parseRundown } from './rundown-format.js';

/** The length an image gets when neither the playlist nor the player names one (seconds). */
export const DEFAULT_IMAGE_SECONDS = 5;

const secondsOf = (v) => {
  if (v === '' || v == null) return null;
  const n = Number(v);
  return Number.isFinite(n) ? Math.max(0, n) : null;
};

/**
 * The images and videos of a rundown record (as its file has it) → `[{ url, title, duration, hold, follow }]`: the enabled
 * cues whose `media` is one, resolved against the file's URL. `duration` is the cue's own length (null: the file's; a
 * picture in a group that plays by itself takes the group's hold); `hold` a cue that waits for GO; `follow` the seconds a
 * `follow` cue waits.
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
    const cueDuration = Number(cue.duration);
    const groupHold = Number(group?.hold);
    items.push({
      url: resolveUrl(media, url),
      title: typeof cue.title === 'string' ? cue.title : '',
      duration: cueDuration > 0 ? cueDuration : plays && kind === 'image' && groupHold > 0 ? groupHold : null,
      hold: cont === 'manual',
      follow: cont === 'follow' ? secondsOf(cue.postWait) ?? 0 : null,
    });
  }
  return items;
}

/**
 * The total length of the items in seconds; 0 when one holds (no end). An item lasts its `follow` wait, its own length,
 * else an image DEFAULT_IMAGE_SECONDS and a video what `probe(url)` reads from the file.
 */
export async function playlistSeconds(items, { probe = async () => 0 } = {}) {
  if (items.some((item) => item.hold)) return 0;
  const lengths = await Promise.all(
    items.map(async (item) => {
      if (item.follow != null) return Number(item.follow);
      const duration = Number(item.duration);
      if (duration > 0) return duration;
      const probed = mediaKindOfFile(item.url) === 'image' ? 0 : Number(await probe(item.url).catch(() => 0));
      return probed > 0 ? probed : DEFAULT_IMAGE_SECONDS;
    }),
  );
  return lengths.reduce((a, b) => a + b, 0);
}

/** A playlist's name: its file name without `.m3u` / `.m3u8` / `.rundown.json`. */
export const playlistTitle = (name) => String(name ?? '').replace(/\.(m3u8?|rundown\.json)$/i, '');

/** Fetch and read a playlist file (M3U or rundown) → its items. */
export async function loadPlaylist(url, { fetch: get = globalThis.fetch } = {}) {
  const res = await get(url, { cache: 'no-store' });
  if (!res.ok) throw new Error(`${res.status} ${res.statusText}`);
  const text = await res.text();
  if (!isRundownFile(url)) return parseM3u(text, url);
  const record = parseRundown(text);
  if (!record) throw new Error('not a rundown file');
  return sequenceOf(record, url);
}
