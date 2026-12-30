/**
 * Shared, browser-safe helpers of the Media extension: links, names and display formatting.
 * No Node imports live here: the panel imports this module too.
 */

export const JOB_PREFIX = 'media/job/';
export const FORMATS = Object.freeze(['audio', 'video', 'image']);
/** Whether a download job is queued or running. */
export const isJobActive = (job) => job?.status === 'queued' || job?.status === 'running';
const YOUTUBE_FORMATS = Object.freeze(['audio', 'video']);
/** The most lines a downloaded video may have; YouTube and Pexels give the best they have up to that. */
export const VIDEO_HEIGHTS = Object.freeze([2160, 1440, 1080, 720, 480, 360]);

const VIDEO_ID = /^[A-Za-z0-9_-]{11}$/;
const PLAYLIST_ID = /^[A-Za-z0-9_-]{6,128}$/;

export const clampInt = (value, min, max, fallback) => {
  const n = Number(value);
  if (!Number.isFinite(n)) return fallback;
  return Math.min(max, Math.max(min, Math.trunc(n)));
};

/** An http(s) URL, accepting a bare host/path such as `youtube.com/watch?v=…`. */
function webUrl(input) {
  let s = String(input ?? '').trim();
  if (!s || /\s/.test(s)) return null;
  if (!/^[a-z][a-z0-9+.-]*:/i.test(s)) {
    if (/^(?:[a-z0-9-]+\.)+[a-z]{2,}(?:[/?#]|$)/i.test(s)) s = `https://${s}`;
    else return null;
  }
  try {
    const url = new URL(s);
    return url.protocol === 'http:' || url.protocol === 'https:' ? url : null;
  } catch {
    return null;
  }
}

/** Whether operator input is best treated as a link (so Resolve runs) rather than a search query. */
export function isUrlLike(input) {
  const s = String(input ?? '').trim();
  if (!s) return false;
  if (/^[a-z][a-z0-9+.-]*:\/\//i.test(s)) return true;
  return /^(?:www\.)?[a-z0-9-]+(?:\.[a-z0-9-]+)+(?:[/?#]|$)/i.test(s);
}

/** A YouTube video or playlist link. Null for anything else, including live-stream URLs on other hosts. */
export function parseYouTubeInput(input) {
  const u = webUrl(input);
  if (!u) return null;
  let host = u.hostname.toLowerCase().replace(/^www\./, '').replace(/^m\./, '').replace(/^music\./, '');
  if (host === 'youtube-nocookie.com') host = 'youtube.com';
  let parts;
  try {
    parts = u.pathname.split('/').filter(Boolean).map((part) => decodeURIComponent(part));
  } catch {
    return null;
  }
  const video = (id) => {
    if (!VIDEO_ID.test(String(id ?? ''))) return null;
    return { type: 'video', id, url: `https://www.youtube.com/watch?v=${id}` };
  };
  const playlist = (id) => {
    if (!PLAYLIST_ID.test(String(id ?? ''))) return null;
    return { type: 'playlist', id, url: `https://www.youtube.com/playlist?list=${id}` };
  };
  if (host === 'youtu.be') return video(parts[0]);
  if (host !== 'youtube.com') return null;
  const list = u.searchParams.get('list');
  if (parts[0] === 'watch') {
    const v = u.searchParams.get('v');
    if (v != null) return video(v.trim());
    if (list != null) return playlist(list.trim());
    return null;
  }
  if (parts[0] === 'playlist') return playlist(list?.trim());
  if (['shorts', 'live', 'embed', 'v', 'e'].includes(parts[0])) {
    if (parts[0] === 'embed' && parts[1] === 'videoseries') return playlist(list?.trim());
    return video(parts[1]);
  }
  return null;
}

/** A Pexels photo or video page link. Null for anything else, including Pexels search pages. */
export function parsePexelsInput(input) {
  const u = webUrl(input);
  if (!u) return null;
  const host = u.hostname.toLowerCase().replace(/^www\./, '').replace(/^m\./, '');
  if (host !== 'pexels.com') return null;
  let parts;
  try {
    parts = u.pathname.split('/').filter(Boolean).map((part) => decodeURIComponent(part));
  } catch {
    return null;
  }
  // Pexels may put a language in front of the section (/en-us/photo/…, /cs/video/…).
  if (parts.length > 1 && /^[a-z]{2}(?:-[a-z]{2})?$/i.test(parts[0])) parts = parts.slice(1);
  const section = parts[0]?.toLowerCase();
  if (section !== 'photo' && section !== 'video') return null;
  const rest = parts.slice(1);
  if (!rest.length) return null;
  const lastSegment = rest[rest.length - 1];
  const tail = /(?:^|-)(\d{1,12})$/.exec(lastSegment)?.[1];
  const id = tail ?? (/^\d{1,12}$/.test(rest[0]) ? rest[0] : null);
  if (!id) return null;
  const type = section === 'photo' ? 'photo' : 'video';
  return { type, id, url: `https://www.pexels.com/${type}/${id}/` };
}

/** A key unique within one source (duplicate tracks in a playlist get `#2`, `#3` …). */
export function uniqueItemKey(base, seen = new Set()) {
  let key = base;
  let n = 2;
  while (seen.has(key)) key = `${base}#${n++}`;
  seen.add(key);
  return key;
}

export function formatExtension(format) {
  if (format === 'video') return 'mp4';
  if (format === 'image') return 'jpg';
  return 'mp3';
}

/** Formats that can be downloaded for an item. Live streams have none, and Pexels photos only images. */
export function formatsForItem(item) {
  if (!item || item.live) return [];
  if (item.kind === 'image') return ['image'];
  if (item.provider === 'pexels') return ['video'];
  return [...YOUTUBE_FORMATS];
}

function trimUtf8(text, maxBytes) {
  const enc = new TextEncoder();
  if (enc.encode(text).length <= maxBytes) return text;
  let out = '';
  let bytes = 0;
  for (const ch of text) {
    const n = enc.encode(ch).length;
    if (bytes + n > maxBytes) break;
    out += ch;
    bytes += n;
  }
  return out;
}

/** A filename-safe single path segment, at most `maxBytes` UTF-8 bytes. */
export function sanitizeFilenamePart(text, maxBytes = 180) {
  let s = String(text ?? '')
    .normalize('NFC')
    .replace(/[\u0000-\u001f\u007f<>:"/\\|?*]+/g, ' ')
    .replace(/\s+/g, ' ')
    .replace(/^[.\s]+|[.\s]+$/g, '');
  s = trimUtf8(s, maxBytes).replace(/[.\s]+$/g, '');
  if (!s) s = 'media';
  if (/^(?:con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\.|$)/i.test(s)) s = `_${s}`;
  return s.replace(/[.\s]+$/g, '') || 'media';
}

/** The default name of an item's local file in `files/ograf/media/`. */
export function mediaFilename(item, format) {
  const artist = sanitizeFilenamePart(item?.artist ?? '', 60);
  const title = sanitizeFilenamePart(item?.title ?? '', 120);
  const base = sanitizeFilenamePart(artist && artist !== 'media' ? `${artist} - ${title}` : title, 180);
  const tail = `.${formatExtension(format)}`;
  const room = Math.max(1, 240 - new TextEncoder().encode(tail).length);
  const stem = trimUtf8(base, room).replace(/[.\s]+$/g, '') || 'media';
  return `${stem}${tail}`;
}

/** `desired`, or `stem (2).ext`, `stem (3).ext` … not in `taken` (case-insensitive). */
export function uniqueMediaName(desired, taken = []) {
  const lower = new Set([...taken].map((name) => String(name).toLowerCase()));
  if (!lower.has(String(desired).toLowerCase())) return desired;
  const dot = desired.lastIndexOf('.');
  const stem = dot > 0 ? desired.slice(0, dot) : desired;
  const ext = dot > 0 ? desired.slice(dot) : '';
  for (let i = 2; i < 100000; i++) {
    const suffix = ` (${i})${ext}`;
    const room = Math.max(1, 240 - new TextEncoder().encode(suffix).length);
    const candidate = `${trimUtf8(stem, room).replace(/[.\s]+$/g, '') || 'media'}${suffix}`;
    if (!lower.has(candidate.toLowerCase())) return candidate;
  }
  return `${stem} (${Date.now()})${ext}`;
}

/** `3:34`, or `1:02:03` for an hour or more. Empty when unknown. */
export function formatDuration(ms) {
  const n = Number(ms);
  if (!Number.isFinite(n) || n <= 0) return '';
  const total = Math.round(n / 1000);
  const h = Math.floor(total / 3600);
  const m = Math.floor((total % 3600) / 60);
  const s = total % 60;
  const ss = String(s).padStart(2, '0');
  return h > 0 ? `${h}:${String(m).padStart(2, '0')}:${ss}` : `${m}:${ss}`;
}

/** A human-readable error text for job records and event payloads. */
export function errorText(err) {
  const text = String(err?.message ?? err ?? 'download failed').replace(/\s+/g, ' ').trim();
  return text.slice(0, 1000) || 'download failed';
}
