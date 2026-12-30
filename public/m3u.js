/**
 * Extended M3U playlists (`.m3u`, `.m3u8`), the format VLC, OBS's VLC source and most players write:
 *
 *   #EXTM3U
 *   #EXTINF:8,Welcome        ← the item's length in seconds (-1 or none: an image takes the player's default,
 *   welcome.jpg                 a video or audio file its own length) and an optional title
 *   #EXTINF:42.5,Intro
 *   clips/intro.mp4          ← relative to the playlist file, or an absolute path or URL
 *
 * Import-mapped as `@studio/m3u`. Only the file format: its length is @studio/sequence.
 */
import { pathOf } from './util.js';

const PLAYLIST_EXT = new Set(['m3u', 'm3u8']);
// Paths resolve on a placeholder origin, so this works for site-relative URLs in Node too.
const ORIGIN = 'http://playlist.invalid';
/** `ref` resolved against `base` (a file's own URL); a site-relative result stays site-relative. */
export const resolveUrl = (ref, base) => {
  const u = new URL(ref, new URL(base || '/', ORIGIN));
  return u.origin === ORIGIN ? u.pathname + u.search + u.hash : u.href;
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
      if (m) {
        const duration = Number(m[1]);
        info = { duration: duration > 0 ? duration : null, title: (m[2] ?? '').trim() };
      }
      continue;
    }
    items.push({ url: resolveUrl(line, playlistUrl), title: info?.title || '', duration: info?.duration ?? null });
    info = null;
  }
  return items;
}
