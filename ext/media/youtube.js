/**
 * YouTube metadata, search and media downloads through `yt-dlp` (and `ffmpeg` for audio and video).
 * Every child runs with an argument array and a timeout: no shell, no unbounded output, no internet at playback.
 * Search and playlist listings use yt-dlp's flat listing, which is fast; a single video resolves fully so a live
 * stream is marked before it ever reaches a download job.
 */
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import path from 'node:path';
import { fail } from '@studio/codes';
import { uniqueItemKey } from './online.js';

const VIDEO_ID = /^[A-Za-z0-9_-]{11}$/;
const MAX_STDOUT = 32 * 1024 * 1024;
const TAIL = 64 * 1024;

const text = (value) => (typeof value === 'string' ? value.replace(/\s+/g, ' ').trim() : '');

function httpsUrl(value) {
  try {
    const url = new URL(String(value ?? '').trim());
    return url.protocol === 'https:' ? url.href : '';
  } catch {
    return '';
  }
}

/** Whether yt-dlp's metadata says the video is live, upcoming or otherwise not downloadable yet. */
export function isYouTubeLive(entry) {
  const status = String(entry?.live_status ?? '').toLowerCase();
  return entry?.is_live === true || status === 'is_live' || status === 'is_upcoming';
}

function thumbnailOf(entry, id) {
  if (VIDEO_ID.test(id)) return `https://i.ytimg.com/vi/${id}/hqdefault.jpg`;
  return httpsUrl(entry?.thumbnail) || '';
}

function durationMsOf(entry) {
  const seconds = Number(entry?.duration);
  return Number.isFinite(seconds) && seconds > 0 ? Math.round(seconds * 1000) : 0;
}

/** One yt-dlp entry as an item of a source, without its unique `key`. */
export function youtubeItem(entry) {
  const id = String(entry?.id ?? '').trim();
  if (!VIDEO_ID.test(id)) return null;
  const title = text(entry?.title).slice(0, 500) || `YouTube ${id}`;
  const artist = (text(entry?.channel) || text(entry?.uploader) || text(entry?.creator) || text(entry?.artist)).slice(0, 500);
  return {
    key: '',
    id,
    title,
    artist,
    durationMs: durationMsOf(entry),
    thumbnail: thumbnailOf(entry, id),
    pageUrl: `https://www.youtube.com/watch?v=${id}`,
    live: isYouTubeLive(entry),
    formats: {},
  };
}

function itemsOf(entries, maxItems, seen = new Set()) {
  const items = [];
  for (const entry of Array.isArray(entries) ? entries : []) {
    if (items.length >= maxItems) break;
    const item = youtubeItem(entry);
    if (!item) continue;
    item.key = uniqueItemKey(`youtube:${item.id}`, seen);
    items.push(item);
  }
  return items;
}

/** A single resolved YouTube video as a source. */
export function buildYouTubeVideoSource(video, { rawInput = '', url = '', now = Date.now } = {}) {
  const item = youtubeItem(video);
  if (!item) throw fail('failed', 'YouTube did not return video metadata');
  item.key = `youtube:${item.id}`;
  const canonical = `https://www.youtube.com/watch?v=${item.id}`;
  return {
    query: String(rawInput || canonical).slice(0, 2000),
    url: canonical.slice(0, 2000),
    kind: 'video',
    title: item.title,
    subtitle: item.artist,
    thumbnail: item.thumbnail,
    updatedAt: Math.round(Number(now()) || 0),
    items: [item],
  };
}

/** A flat playlist listing as a source. */
export function buildYouTubePlaylistSource(playlist, { rawInput = '', url = '', maxItems = 100, now = Date.now } = {}) {
  const items = itemsOf(playlist?.entries, maxItems);
  const canonical = url || `https://www.youtube.com/playlist?list=${encodeURIComponent(String(playlist?.id ?? ''))}`;
  const title = (text(playlist?.title) || 'YouTube playlist').slice(0, 500);
  const subtitle = text(playlist?.channel ?? playlist?.uploader ?? playlist?.creator).slice(0, 500);
  const thumbnail = (httpsUrl(playlist?.thumbnail) || items[0]?.thumbnail || '').slice(0, 2000);
  return {
    query: String(rawInput || canonical).slice(0, 2000),
    url: String(canonical).slice(0, 2000),
    kind: 'playlist',
    title,
    subtitle,
    thumbnail,
    updatedAt: Math.round(Number(now()) || 0),
    items,
  };
}

/** A flat search listing as a source. */
export function buildYouTubeSearchSource(playlist, { query = '', maxItems = 12, now = Date.now } = {}) {
  const q = String(query ?? '').trim().slice(0, 500);
  const items = itemsOf(playlist?.entries, maxItems);
  return {
    query: q,
    url: '',
    kind: 'search',
    title: q || 'YouTube search',
    subtitle: '',
    thumbnail: (items[0]?.thumbnail || '').slice(0, 2000),
    updatedAt: Math.round(Number(now()) || 0),
    items,
  };
}

/** Parse one yt-dlp progress line into a stage and a percent (0..100), or null when it says neither. */
export function parseProgressLine(line) {
  const s = String(line ?? '');
  const dl = /^\[download\]\s+(\d+(?:\.\d+)?)%/.exec(s);
  if (dl) {
    const percent = Math.max(0, Math.min(100, Number(dl[1])));
    return { stage: 'downloading', percent: Number.isFinite(percent) ? percent : null };
  }
  if (/^\[(?:ExtractAudio|Merger|VideoConvertor|FixupM3u8|Convert|Metadata|EmbedThumbnail|SplitChapters)\]/i.test(s)) {
    return { stage: 'processing', percent: null };
  }
  return null;
}

/** The last useful line of yt-dlp's output, without the `ERROR:` prefix. */
function errorLine(result) {
  const combined = `${result?.stderr ?? ''}\n${result?.stdout ?? ''}`;
  const lines = combined
    .split(/\r?\n|\r/)
    .map((line) => line.trim())
    .filter(Boolean);
  const error = [...lines].reverse().find((line) => /^ERROR:/i.test(line));
  const picked = error ? error.replace(/^ERROR:\s*/i, '') : (lines.at(-1) ?? '');
  return picked.replace(/\s+/g, ' ').trim().slice(0, 500) || 'yt-dlp failed';
}

/** Map a failed yt-dlp run to a bus error code and readable message. */
export function youtubeError(result, what = 'yt-dlp') {
  const combined = `${result?.stderr ?? ''}\n${result?.stdout ?? ''}`.toLowerCase();
  const message = errorLine(result);
  if (/unsupported url|is not a valid url|invalid url/.test(combined)) return fail('unsupported', message);
  if (
    /video unavailable|this video is unavailable|private video|video is private|has been removed|removed by the uploader|does not exist|not found|incomplete youtube id|this video is not available|playlist .* unavailable|http error 404/.test(
      combined,
    )
  ) {
    return fail('not-found', message);
  }
  if (/incomplete youtube id|unsupported url|is not a valid url/.test(combined)) return fail('unsupported', message);
  return fail('failed', message || `${what} failed`);
}

function commandName(name, fallback) {
  const s = String(name ?? '').trim();
  return s || fallback;
}

/** Find an executable by absolute/relative path or on PATH. */
export async function resolveExecutable(command, envPath = process.env.PATH ?? '') {
  const name = String(command ?? '').trim();
  if (!name) return null;
  const isPath = name.includes('/') || name.includes('\\');
  const candidates = [];
  if (isPath) candidates.push(path.resolve(name));
  else {
    for (const dir of String(envPath).split(path.delimiter)) {
      if (!dir) continue;
      candidates.push(path.join(dir, name));
      if (process.platform === 'win32' && !path.extname(name)) {
        for (const ext of String(process.env.PATHEXT ?? '.EXE;.CMD;.BAT;.COM').split(';').filter(Boolean)) candidates.push(path.join(dir, name + ext));
      }
    }
  }
  for (const candidate of candidates) {
    try {
      const st = await fsp.stat(candidate);
      if (!st.isFile()) continue;
      await fsp.access(candidate, fs.constants.X_OK);
      return candidate;
    } catch {
      /* try the next one */
    }
  }
  return null;
}

/** Everything the Online backend needs from yt-dlp and ffmpeg. */
export function createYouTube({
  ytDlp = 'yt-dlp',
  ffmpeg = 'ffmpeg',
  timeoutMs = 20_000,
  downloadTimeoutMs = 900_000,
  envPath = process.env.PATH ?? '',
  spawnImpl = spawn,
} = {}) {
  const ytCommand = commandName(ytDlp, 'yt-dlp');
  const ffCommand = commandName(ffmpeg, 'ffmpeg');
  const children = new Set();

  async function locateYt() {
    const found = await resolveExecutable(ytCommand, envPath);
    if (!found) {
      throw fail('unsupported', `yt-dlp is not installed or not found ("${ytCommand}"); install yt-dlp or set config.ytDlp / STUDIO_YTDLP`);
    }
    return found;
  }

  async function locateFfmpeg() {
    const found = await resolveExecutable(ffCommand, envPath);
    if (!found) {
      throw fail('unsupported', `ffmpeg is not installed or not found ("${ffCommand}"); it is required for audio and video downloads (set config.ffmpeg / STUDIO_FFMPEG)`);
    }
    return found;
  }

  /** Both tools, or a clear `unsupported` error naming the missing one. */
  async function ensureTools() {
    const yt = await locateYt();
    const ff = await locateFfmpeg();
    return { ytDlp: yt, ffmpeg: ff };
  }

  function killChild(child) {
    try {
      child.kill('SIGKILL');
    } catch {
      /* already gone */
    }
  }

  /** Spawn yt-dlp and resolve `{ code, stdout, stderr }`; rejects on timeout, spawn error or output cap. */
  function run(command, args, { timeout = timeoutMs, collect = true, onLine = null, maxStdout = MAX_STDOUT } = {}) {
    return new Promise((resolve, reject) => {
      let child;
      try {
        child = spawnImpl(command, args, { stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true });
      } catch (err) {
        reject(spawnFailed(err, command));
        return;
      }
      children.add(child);
      let settled = false;
      let timedOut = false;
      let out = '';
      let err = '';
      let pending = '';
      let stdoutBytes = 0;
      let killedForSize = false;
      let timer = null;

      const cleanup = () => {
        if (timer) clearTimeout(timer);
        children.delete(child);
      };
      const finish = (fn, value) => {
        if (settled) return;
        settled = true;
        cleanup();
        fn(value);
      };
      const line = (raw) => {
        const s = raw.replace(/\r$/, '');
        if (onLine) {
          try {
            onLine(s);
          } catch {
            /* a listener must not break the pipe */
          }
        }
      };
      const drain = (chunk) => {
        const s = String(chunk);
        let start = 0;
        for (let i = 0; i < s.length; i++) {
          const ch = s[i];
          if (ch === '\n' || ch === '\r') {
            pending += s.slice(start, i);
            if (pending) line(pending);
            pending = '';
            if (ch === '\r' && s[i + 1] === '\n') i++;
            start = i + 1;
          }
        }
        pending += s.slice(start);
      };

      timer = setTimeout(() => {
        if (settled) return;
        timedOut = true;
        try {
          child.kill('SIGTERM');
        } catch {
          /* ignore */
        }
        setTimeout(() => !settled && killChild(child), 1000).unref?.();
      }, Math.max(1000, timeout));
      timer.unref?.();

      child.stdout?.on('data', (chunk) => {
        if (settled) return;
        const s = String(chunk);
        if (collect) {
          stdoutBytes += Buffer.byteLength(s);
          if (stdoutBytes > maxStdout) {
            killedForSize = true;
            killChild(child);
            return;
          }
          out += s;
        } else {
          out = (out + s).slice(-TAIL);
        }
        if (onLine) drain(chunk);
      });
      child.stderr?.on('data', (chunk) => {
        if (settled) return;
        err = (err + String(chunk)).slice(-TAIL);
      });
      child.on('error', (e) => {
        if (settled) return;
        finish(reject, spawnFailed(e, command));
      });
      child.on('close', (code, signal) => {
        if (settled) return;
        if (pending && onLine) line(pending);
        pending = '';
        if (killedForSize) {
          finish(reject, fail('failed', 'yt-dlp output was too large'));
          return;
        }
        if (timedOut) {
          finish(reject, fail('timeout', `yt-dlp timed out after ${Math.round(timeout / 1000)} s`));
          return;
        }
        finish(resolve, { code: code ?? (signal ? 1 : 0), signal: signal ?? null, stdout: out, stderr: err });
      });
    });
  }

  function spawnFailed(err, command) {
    if (err?.code === 'ENOENT') {
      return fail('unsupported', `yt-dlp is not installed or not found ("${command}"); install yt-dlp or set config.ytDlp / STUDIO_YTDLP`);
    }
    return fail('failed', `cannot start yt-dlp: ${err?.message ?? err}`);
  }

  async function json(args, { timeout = timeoutMs } = {}) {
    const exe = await locateYt();
    const result = await run(exe, args, { timeout, collect: true });
    if (result.code !== 0) throw youtubeError(result);
    const raw = result.stdout.trim();
    if (!raw) throw fail('failed', 'yt-dlp returned no data');
    try {
      return JSON.parse(raw);
    } catch {
      throw fail('failed', 'yt-dlp returned invalid JSON');
    }
  }

  return {
    /** Resolve a parsed single-video link (`{ id, url }`) into a source record. */
    async resolveVideo(ref, { rawInput = '', now = Date.now } = {}) {
      const url = `https://www.youtube.com/watch?v=${ref.id}`;
      const data = await json(['--dump-single-json', '--skip-download', '--no-playlist', '--no-warnings', '--no-color', '--', url]);
      if (data && Array.isArray(data.entries) && !data.id) {
        const entry = data.entries.find((e) => e && e.id === ref.id) ?? data.entries[0];
        if (!entry) throw fail('not-found', 'YouTube video not found');
        return buildYouTubeVideoSource(entry, { rawInput, url, now });
      }
      return buildYouTubeVideoSource(data, { rawInput, url, now });
    },

    /** Resolve a parsed playlist link into a source record, capped at `maxItems`. */
    async resolvePlaylist(ref, { maxItems = 100, rawInput = '', now = Date.now } = {}) {
      const limit = Math.max(1, Math.min(200, Math.trunc(Number(maxItems) || 100)));
      const url = `https://www.youtube.com/playlist?list=${encodeURIComponent(ref.id)}`;
      const data = await json(['--dump-single-json', '--flat-playlist', '--skip-download', '--playlist-end', String(limit), '--no-warnings', '--no-color', '--', url]);
      if (data && data._type !== 'playlist' && data.id) {
        // A link that turned out to be one video: keep it as a one-item playlist.
        const items = itemsOf([data], limit);
        const item = items[0];
        return {
          query: String(rawInput || url).slice(0, 2000),
          url: url.slice(0, 2000),
          kind: 'playlist',
          title: (item?.title || 'YouTube playlist').slice(0, 500),
          subtitle: (item?.artist || '').slice(0, 500),
          thumbnail: (item?.thumbnail || '').slice(0, 2000),
          updatedAt: Math.round(Number(now()) || 0),
          items,
        };
      }
      return buildYouTubePlaylistSource(data, { rawInput, url, maxItems: limit, now });
    },

    /** Search YouTube (`ytsearchN:query`), returning a `search` source record. */
    async search(query, { limit = 12, now = Date.now } = {}) {
      const q = String(query ?? '').trim().slice(0, 500);
      if (!q) throw fail('invalid', 'search query is required');
      const n = Math.max(1, Math.min(50, Math.trunc(Number(limit) || 12)));
      const data = await json(['--dump-single-json', '--flat-playlist', '--skip-download', '--playlist-end', String(n), '--no-warnings', '--no-color', '--', `ytsearch${n}:${q}`]);
      return buildYouTubeSearchSource(data, { query: q, maxItems: n, now });
    },

    /** The capability check for audio and video downloads (clear error when either tool is missing). */
    ensureTools,

    /**
     * Download a YouTube URL as `audio` (mp3) or `video` (mp4, at most `height` lines) into `dir`.
     * Returns `{ path, size, name }`; throws a mapped error when yt-dlp fails or the stream is live.
     */
    async download({ url, format, height: most = 720, dir, onLine = null, timeout = downloadTimeoutMs } = {}) {
      if (format !== 'audio' && format !== 'video') throw fail('invalid', `unknown download format "${format}"`);
      const { ytDlp: exe, ffmpeg: ff } = await ensureTools();
      const height = Math.max(144, Math.min(2160, Math.trunc(Number(most) || 720)));
      const stem = format;
      const ext = format === 'video' ? 'mp4' : 'mp3';
      const formatArgs =
        format === 'video'
          ? [
              '-f',
              `bv*[ext=mp4][height<=${height}]+ba[ext=m4a]/b[ext=mp4]/bv*[ext=mp4]+ba/b[ext=mp4]/bv*+ba/b`,
              '--merge-output-format',
              'mp4',
            ]
          : ['-f', 'bestaudio/best', '-x', '--audio-format', 'mp3', '--audio-quality', '0'];
      const args = [
        '--newline',
        '--progress',
        '--no-warnings',
        '--no-color',
        '--no-playlist',
        '--match-filter',
        '!is_live',
        '--ffmpeg-location',
        ff,
        ...formatArgs,
        '-P',
        dir,
        '-o',
        `${stem}.%(ext)s`,
        '--',
        url,
      ];
      const result = await run(exe, args, { timeout, collect: false, onLine });
      if (result.code !== 0) {
        const combined = `${result.stderr}\n${result.stdout}`.toLowerCase();
        if (/does not pass filter|is_live|live stream|skipped/.test(combined) && /live|filter|skipped/.test(combined)) {
          const line = errorLine(result);
          if (/is_live|live stream|does not pass filter|skipped/.test(line.toLowerCase()) || /does not pass filter|is_live/.test(combined)) {
            throw fail('unsupported', 'live YouTube streams cannot be downloaded');
          }
        }
        throw youtubeError(result, 'download');
      }
      let files = [];
      try {
        files = (await fsp.readdir(dir, { withFileTypes: true })).filter((e) => e.isFile()).map((e) => e.name);
      } catch {
        files = [];
      }
      const expected = `${stem}.${ext}`;
      let name = files.find((f) => f === expected);
      if (!name) {
        const combined = `${result.stderr}\n${result.stdout}`.toLowerCase();
        if (/does not pass filter|is_live|has been skipped|skipped/.test(combined)) {
          throw fail('unsupported', 'live YouTube streams cannot be downloaded');
        }
        const others = files.filter((f) => f.startsWith(`${stem}.`) && !/\.(?:part|ytdl|temp[^.]*)$/i.test(f));
        if (others.length === 1) {
          const other = others[0];
          if (path.extname(other).slice(1).toLowerCase() === ext) name = other;
        }
      }
      if (!name) throw fail('failed', `yt-dlp did not produce a ${format} file`);
      const file = path.join(dir, name);
      let st;
      try {
        st = await fsp.stat(file);
      } catch {
        throw fail('failed', `yt-dlp produced no readable file`);
      }
      if (!st.isFile() || st.size <= 0) throw fail('failed', 'yt-dlp produced an empty file');
      return { path: file, size: st.size, name };
    },

    /** Stop every child (backend shutdown). */
    cancelAll() {
      for (const child of [...children]) killChild(child);
      children.clear();
    },
  };
}
