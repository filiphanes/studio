/**
 * Extended M3U playlists (`.m3u`, `.m3u8`), the format VLC, OBS's VLC source and most players read and write:
 *
 *   #EXTM3U
 *   #EXTINF:8,Welcome        ← the item's length in seconds (-1 or none: an image takes the player's default,
 *   welcome.jpg                 a video or audio file its own length) and an optional title
 *   #EXTINF:42.5,Intro
 *   clips/intro.mp4          ← relative to the playlist file, or an absolute path or URL
 *
 * Import-mapped as `@studio/m3u`. Only the file format: playing one is @studio/sequence.
 */
const PLAYLIST_EXT = new Set(['m3u', 'm3u8']);

const pathOf = (name) => String(name ?? '').split(/[?#]/)[0];
// Paths resolve on a placeholder origin, so this works for site-relative URLs in Node too.
const ORIGIN = 'http://playlist.invalid';
/** `ref` resolved against `base` (a file's own URL); a site-relative result stays site-relative. */
export const resolveUrl = (ref, base) => {
  const u = new URL(ref, new URL(base || '/', ORIGIN));
  return u.origin === ORIGIN ? u.pathname + u.search + u.hash : u.href;
};
const dirOf = (url) => pathOf(url).replace(/[^/]*$/, '');
const decode = (s) => {
  try {
    return decodeURIComponent(s);
  } catch {
    return s;
  }
};

/** Whether a file name or URL is an M3U playlist (`.m3u`, `.m3u8`). */
export const isM3uFile = (name) => PLAYLIST_EXT.has(pathOf(name).split('.').pop()?.toLowerCase() ?? '');

/**
 * The items of an M3U text → `[{ url, title, duration }]`. `url` is resolved against the playlist's own URL
 * (site-relative stays site-relative); `duration` is seconds, or null when the playlist does not name one.
 */
export function parseM3u(text, playlistUrl = '/') {
  const items = [];
  let info = null;
  for (const raw of String(text ?? '').replace(/^﻿/, '').split(/\r?\n/)) {
    const line = raw.trim();
    if (!line) continue;
    if (line.startsWith('#')) {
      const m = /^#EXTINF:\s*(-?[\d.]+)[^,]*(?:,(.*))?$/i.exec(line);
      if (m) info = { duration: Number(m[1]) > 0 ? Number(m[1]) : null, title: (m[2] ?? '').trim() };
      continue;
    }
    items.push({ url: resolveUrl(line, playlistUrl), title: info?.title || '', duration: info?.duration ?? null });
    info = null;
  }
  return items;
}

/**
 * Items → M3U text. A file in the playlist's folder (or below it) is written relative to it, readable (not
 * percent-encoded), so the folder can move as a whole; anything else keeps its absolute path or URL.
 */
export function serializeM3u(items, playlistUrl = '/') {
  const base = dirOf(playlistUrl);
  const lines = ['#EXTM3U'];
  for (const item of items ?? []) {
    const url = String(item?.url ?? '').trim();
    if (!url) continue;
    const d = Number(item.duration);
    const seconds = d > 0 ? Number(d.toFixed(3)) : -1;
    const title = String(item.title ?? '').replace(/[\r\n]+/g, ' ').trim();
    lines.push(`#EXTINF:${seconds},${title}`);
    lines.push(base && url.startsWith(base) && !/^[a-z][\w+.-]*:/i.test(url) ? decode(url.slice(base.length)) : url);
  }
  return `${lines.join('\n')}\n`;
}
