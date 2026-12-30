/**
 * Pexels photo and video search and metadata through the Pexels API v1.
 * Search and links return the same source shape as YouTube (`youtube.js`); a download is a direct media file
 * (photo or chosen MP4), which the Online backend streams into the shared media store without yt-dlp or ffmpeg.
 */
import { fail } from '@studio/codes';
import { parsePexelsInput, uniqueItemKey } from './online.js';

const DEFAULT_BASE = 'https://api.pexels.com';

const text = (value) => (typeof value === 'string' ? value.replace(/\s+/g, ' ').trim() : '');

function mediaUrl(value) {
  try {
    const url = new URL(String(value ?? '').trim());
    return url.protocol === 'https:' || url.protocol === 'http:' ? url.href : '';
  } catch {
    return '';
  }
}

const canonicalPage = (type, id) => `https://www.pexels.com/${type}/${id}/`;

function titleFromPage(pageUrl, id) {
  try {
    const url = new URL(String(pageUrl ?? ''));
    const parts = url.pathname.split('/').filter(Boolean);
    let last = parts.at(-1) ?? '';
    try {
      last = decodeURIComponent(last);
    } catch {
      /* keep the encoded text */
    }
    const clean = last
      .replace(new RegExp(`(?:^|-)${String(id)}\\/?$`), '')
      .replace(/[-_]+/g, ' ')
      .replace(/\s+/g, ' ')
      .trim();
    if (!clean) return '';
    return `${clean[0].toUpperCase()}${clean.slice(1)}`.slice(0, 500);
  } catch {
    return '';
  }
}

const validId = (value) => {
  const id = String(value ?? '').trim();
  return /^\d{1,12}$/.test(id) ? id : '';
};

/** The MP4 files of a Pexels video entry, with what is needed to choose one by height. */
export function pexelsVideoFiles(video) {
  const files = [];
  for (const raw of Array.isArray(video?.video_files) ? video.video_files : []) {
    const link = mediaUrl(raw?.link);
    if (!link) continue;
    const fileType = text(raw?.file_type).toLowerCase();
    if (fileType && !fileType.startsWith('video/mp4')) continue;
    if (!fileType && !/\.mp4(?:$|[?#])/i.test(link)) continue;
    const height = Math.trunc(Number(raw?.height));
    const width = Math.trunc(Number(raw?.width));
    files.push({
      link,
      fileType: fileType || 'video/mp4',
      quality: text(raw?.quality),
      height: Number.isFinite(height) && height > 0 ? height : 0,
      width: Number.isFinite(width) && width > 0 ? width : 0,
    });
  }
  return files;
}

/** The best MP4 file at most `maxHeight` lines, else the smallest file there is (or null). */
export function choosePexelsVideoFile(files, maxHeight = 720) {
  const list = (Array.isArray(files) ? files : []).filter((file) => file?.link);
  if (!list.length) return null;
  const limit = Math.max(144, Math.min(2160, Math.trunc(Number(maxHeight) || 720)));
  const fits = list.filter((file) => file.height > 0 && file.height <= limit).sort((a, b) => b.height - a.height || b.width - a.width);
  if (fits.length) return fits[0];
  const above = list.filter((file) => file.height > 0).sort((a, b) => a.height - b.height || a.width - b.width);
  return above[0] ?? list[0];
}

const ITEM_META = new WeakMap(); // item → { type, image?, files? } (not part of the shared source schema)

/** One Pexels photo as an item of a source, without its unique `key`. */
export function pexelsPhotoItem(photo) {
  const id = validId(photo?.id);
  if (!id) return null;
  const title = text(photo?.alt).slice(0, 500) || titleFromPage(photo?.url, id) || `Pexels photo ${id}`;
  const artist = text(photo?.photographer).slice(0, 500);
  const thumbnail = mediaUrl(photo?.src?.medium) || mediaUrl(photo?.src?.large) || mediaUrl(photo?.src?.small) || mediaUrl(photo?.src?.tiny) || '';
  const preview = mediaUrl(photo?.src?.large) || mediaUrl(photo?.src?.large2x) || mediaUrl(photo?.src?.original) || thumbnail;
  const image = mediaUrl(photo?.src?.original) || mediaUrl(photo?.src?.large2x) || preview;
  const item = {
    key: '',
    id,
    title,
    artist,
    durationMs: 0,
    thumbnail: thumbnail.slice(0, 2000),
    pageUrl: (mediaUrl(photo?.url) || canonicalPage('photo', id)).slice(0, 2000),
    live: false,
    formats: {},
    provider: 'pexels',
    kind: 'image',
    preview: preview.slice(0, 2000),
  };
  ITEM_META.set(item, { type: 'photo', image });
  return item;
}

/** One Pexels video as an item of a source, without its unique `key`. */
export function pexelsVideoItem(video) {
  const id = validId(video?.id);
  if (!id) return null;
  const title = text(video?.alt).slice(0, 500) || text(video?.title).slice(0, 500) || titleFromPage(video?.url, id) || `Pexels video ${id}`;
  const artist = text(video?.user?.name).slice(0, 500);
  const seconds = Number(video?.duration);
  const thumbnail = mediaUrl(video?.image) || mediaUrl(video?.video_pictures?.[0]?.picture) || '';
  const files = pexelsVideoFiles(video);
  const preview = choosePexelsVideoFile(files, 720)?.link || '';
  const item = {
    key: '',
    id,
    title,
    artist,
    durationMs: Number.isFinite(seconds) && seconds > 0 ? Math.round(seconds * 1000) : 0,
    thumbnail: thumbnail.slice(0, 2000),
    pageUrl: (mediaUrl(video?.url) || canonicalPage('video', id)).slice(0, 2000),
    live: false,
    formats: {},
    provider: 'pexels',
    kind: 'video',
    preview: preview.slice(0, 2000),
  };
  ITEM_META.set(item, { type: 'video', files });
  return item;
}

function itemKeyBase(item) {
  return item.kind === 'image' ? `pexels:photo:${item.id}` : `pexels:video:${item.id}`;
}

/** Photos and videos interleaved, capped at `maxItems`, with unique keys. */
function interleaveItems(photos, videos, maxItems) {
  const seen = new Set();
  const photoItems = [];
  for (const photo of Array.isArray(photos) ? photos : []) {
    if (photoItems.length >= maxItems) break;
    const item = pexelsPhotoItem(photo);
    if (!item) continue;
    item.key = uniqueItemKey(itemKeyBase(item), seen);
    photoItems.push(item);
  }
  const videoItems = [];
  for (const video of Array.isArray(videos) ? videos : []) {
    if (videoItems.length >= maxItems) break;
    const item = pexelsVideoItem(video);
    if (!item) continue;
    item.key = uniqueItemKey(itemKeyBase(item), seen);
    videoItems.push(item);
  }
  const items = [];
  for (let i = 0; items.length < maxItems && (i < photoItems.length || i < videoItems.length); i++) {
    if (i < photoItems.length) items.push(photoItems[i]);
    if (items.length < maxItems && i < videoItems.length) items.push(videoItems[i]);
  }
  return items;
}

/** A Pexels photo search as a source. */
export function buildPexelsPhotoSource(photo, { rawInput = '', now = Date.now } = {}) {
  const item = pexelsPhotoItem(photo);
  if (!item) throw fail('failed', 'Pexels did not return photo metadata');
  item.key = itemKeyBase(item);
  const url = item.pageUrl || canonicalPage('photo', item.id);
  return {
    query: String(rawInput || url).slice(0, 2000),
    url: url.slice(0, 2000),
    kind: 'photo',
    title: item.title,
    subtitle: item.artist,
    thumbnail: item.thumbnail,
    updatedAt: Math.round(Number(now()) || 0),
    items: [item],
  };
}

/** A Pexels video link as a one-item source. */
export function buildPexelsVideoSource(video, { rawInput = '', now = Date.now } = {}) {
  const item = pexelsVideoItem(video);
  if (!item) throw fail('failed', 'Pexels did not return video metadata');
  item.key = itemKeyBase(item);
  const url = item.pageUrl || canonicalPage('video', item.id);
  return {
    query: String(rawInput || url).slice(0, 2000),
    url: url.slice(0, 2000),
    kind: 'video',
    title: item.title,
    subtitle: item.artist,
    thumbnail: item.thumbnail,
    updatedAt: Math.round(Number(now()) || 0),
    items: [item],
  };
}

/** A Pexels search (photos and videos) as a source. */
export function buildPexelsSearchSource(photos, videos, { query = '', maxItems = 12, now = Date.now } = {}) {
  const q = String(query ?? '').trim().slice(0, 500);
  const limit = Math.max(1, Math.min(200, Math.trunc(Number(maxItems) || 12)));
  const items = interleaveItems(photos, videos, limit);
  return {
    query: q,
    url: '',
    kind: 'search',
    title: q || 'Pexels search',
    subtitle: '',
    thumbnail: (items[0]?.thumbnail || '').slice(0, 2000),
    updatedAt: Math.round(Number(now()) || 0),
    items,
  };
}

/** Everything the Online backend needs from Pexels. */
export function createPexels({ apiKey = '', timeoutMs = 20_000, baseUrl = DEFAULT_BASE, fetchImpl = fetch } = {}) {
  const key = String(apiKey ?? '').trim();
  const base = String(baseUrl || DEFAULT_BASE).trim().replace(/\/+$/, '');
  const known = new Map(); // "photo:<id>" / "video:<id>" → { item, type, image?, files? }

  function ensureKey() {
    if (!key) {
      throw fail('unsupported', 'Pexels API key is not set; set config.pexelsApiKey or STUDIO_PEXELS_API_KEY');
    }
  }

  function remember(item) {
    const meta = ITEM_META.get(item);
    if (!meta) return;
    known.set(`${meta.type}:${item.id}`, { item, ...meta });
  }

  function rememberSource(source) {
    for (const item of source.items ?? []) remember(item);
    return source;
  }

  async function request(path, params, what = 'item') {
    ensureKey();
    let url;
    try {
      url = new URL(`${base}${path}`);
    } catch {
      throw fail('failed', `invalid Pexels API URL "${base}"`);
    }
    for (const [name, value] of Object.entries(params ?? {})) {
      if (value !== undefined && value !== null && value !== '') url.searchParams.set(name, String(value));
    }
    let res;
    try {
      res = await fetchImpl(url.href, {
        headers: { Authorization: key, Accept: 'application/json' },
        signal: AbortSignal.timeout(Math.max(1000, timeoutMs)),
      });
    } catch (err) {
      if (err?.name === 'TimeoutError' || err?.name === 'AbortError') {
        throw fail('timeout', `Pexels did not answer within ${Math.round(timeoutMs / 1000)} s`);
      }
      throw fail('failed', `cannot reach Pexels: ${err?.message ?? err}`);
    }
    if (!res.ok) {
      let detail = '';
      try {
        const body = await res.json();
        detail = typeof body?.error === 'string' ? body.error.replace(/\s+/g, ' ').trim().slice(0, 300) : '';
      } catch {
        /* not JSON */
      }
      if (res.status === 401 || res.status === 403) {
        throw fail('unsupported', `Pexels rejected the API key${detail ? `: ${detail}` : ''}; set config.pexelsApiKey / STUDIO_PEXELS_API_KEY`);
      }
      if (res.status === 429) throw fail('busy', `Pexels rate limit reached${detail ? `: ${detail}` : ''}; try again later`);
      if (res.status === 404) throw fail('not-found', detail || `Pexels ${what} not found`);
      throw fail('failed', `Pexels request failed (${res.status})${detail ? `: ${detail}` : ''}`);
    }
    try {
      return await res.json();
    } catch {
      throw fail('failed', 'Pexels returned invalid JSON');
    }
  }

  /** Search Pexels photos and videos, interleaved, returning a `search` source record. */
  async function search(query, { limit = 12, now = Date.now } = {}) {
    const q = String(query ?? '').trim().slice(0, 500);
    if (!q) throw fail('invalid', 'search query is required');
    const n = Math.max(1, Math.min(50, Math.trunc(Number(limit) || 12)));
    ensureKey();
    const [photos, videos] = await Promise.all([
      request('/v1/search', { query: q, per_page: n, page: 1 }, 'search'),
      request('/videos/search', { query: q, per_page: n, page: 1 }, 'search'),
    ]);
    const source = buildPexelsSearchSource(photos?.photos, videos?.videos, { query: q, maxItems: n, now });
    return rememberSource(source);
  }

  /** Resolve a parsed Pexels photo link (`{ id }`) into a source record. */
  async function resolvePhoto(ref, { rawInput = '', now = Date.now } = {}) {
    const id = validId(ref?.id);
    if (!id) throw fail('invalid', 'invalid Pexels photo id');
    const photo = await request(`/v1/photos/${encodeURIComponent(id)}`, null, 'photo');
    const source = buildPexelsPhotoSource(photo, { rawInput: rawInput || canonicalPage('photo', id), now });
    return rememberSource(source);
  }

  /** Resolve a parsed Pexels video link (`{ id }`) into a source record. */
  async function resolveVideo(ref, { rawInput = '', now = Date.now } = {}) {
    const id = validId(ref?.id);
    if (!id) throw fail('invalid', 'invalid Pexels video id');
    const video = await request(`/videos/videos/${encodeURIComponent(id)}`, null, 'video');
    const source = buildPexelsVideoSource(video, { rawInput: rawInput || canonicalPage('video', id), now });
    return rememberSource(source);
  }

  /** The item behind a Pexels page URL, resolving it first when it was not in an answer yet. */
  async function itemOf(input, { now = Date.now } = {}) {
    const ref = parsePexelsInput(input);
    if (!ref) throw fail('unsupported', 'not a Pexels photo or video link');
    const idKey = `${ref.type}:${ref.id}`;
    if (!known.has(idKey)) {
      if (ref.type === 'photo') await resolvePhoto(ref, { rawInput: String(input), now });
      else await resolveVideo(ref, { rawInput: String(input), now });
    }
    return known.get(idKey) ?? null;
  }

  /**
   * What to download for a Pexels page URL in one format: `{ item, url, contentType }`.
   * A photo needs `image` (its original) and a video `video` (the best MP4 at most `height` lines).
   */
  async function downloadFor(input, { format, height = 720, now = Date.now } = {}) {
    const ref = parsePexelsInput(input);
    if (!ref) throw fail('unsupported', 'not a Pexels photo or video link');
    const entry = await itemOf(input, { now });
    if (!entry) throw fail('not-found', 'Pexels item not found');
    if (format === 'image') {
      if (entry.type !== 'photo') throw fail('unsupported', `"${format}" is not available for this item`);
      if (!entry.image) throw fail('unsupported', 'Pexels photo has no downloadable file');
      return { item: entry.item, url: entry.image, contentType: 'image/jpeg' };
    }
    if (format === 'video') {
      if (entry.type !== 'video') throw fail('unsupported', `"${format}" is not available for this item`);
      const file = choosePexelsVideoFile(entry.files, height);
      if (!file) throw fail('unsupported', 'Pexels video has no downloadable file');
      return { item: entry.item, url: file.link, contentType: file.fileType || 'video/mp4' };
    }
    throw fail('unsupported', `"${format}" is not available for this item`);
  }

  return { search, resolvePhoto, resolveVideo, itemOf, downloadFor };
}
