/**
 * Online media, part of the Media extension: resolve YouTube and Pexels links, search them, and download
 * audio, video and images into the shared media store (`files/ograf/media/`), where they are media files like any other.
 *
 * Parameters (read-only, written only here)
 *   media/job/<id>      ephemeral download jobs (queued, running, done, error), removed from storage on start
 * Commands
 *   media/@command/resolve        { input } → { kind, title, subtitle, url, …, items }
 *   media/@command/search         { query, limit? } → the same (YouTube)
 *   media/@command/searchPexels   { query, limit? } → the same (Pexels photos and videos)
 *   media/@command/download       { url, format, height? } → job id (queued; progress through media/job/<id>)
 *
 * An answer goes to who asked and is kept nowhere, so two stations never replace each other's results. An item's `formats`
 * names what the store has of it already (`{ file, name }`, by the name a download gets). `url` is an item's `pageUrl`: one that
 * was in an answer is remembered, any other is resolved first. `height` is the most lines of a video, `videoHeight` without it.
 *
 * Downloads are explicit. YouTube uses `yt-dlp` and `ffmpeg`; Pexels streams its photo or video file directly. Uploads go
 * through the hub's /files API so they join the shared library and replicate; playback never touches the internet.
 */
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import http from 'node:http';
import https from 'node:https';
import os from 'node:os';
import path from 'node:path';
import { Readable, Transform } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { fail } from '@studio/codes';
import {
  FORMATS,
  JOB_PREFIX,
  clampInt,
  errorText,
  formatExtension,
  formatsForItem,
  isUrlLike,
  mediaFilename,
  parsePexelsInput,
  parseYouTubeInput,
  uniqueMediaName,
} from './online.js';
import { createPexels } from './pexels.js';
import { createYouTube, parseProgressLine } from './youtube.js';

const THROTTLE_MS = 250;
const MAX_SOURCE_ITEMS = 200;
const REMEMBERED = 1000; // items of the last answers, for their downloads

const contentTypeFor = (format) => (format === 'video' ? 'video/mp4' : format === 'image' ? 'image/jpeg' : 'audio/mpeg');

export async function attachOnline(ctx) {
  const { params, commands, events, files, config, env, bus, log, warn } = ctx;
  const now = () => {
    const t = Number(bus.now());
    return Number.isFinite(t) && t > 0 ? Math.round(t) : 0;
  };
  const maxItems = clampInt(config.maxItems, 1, MAX_SOURCE_ITEMS, 100);
  const searchLimit = clampInt(config.searchLimit, 1, 50, 12);
  const maxJobs = clampInt(config.maxJobs, 1, 200, 50);
  const maxConcurrent = clampInt(config.maxConcurrent, 1, 8, 1);
  const timeoutMs = clampInt(config.timeoutMs, 1000, 120_000, 20_000);
  const downloadTimeoutMs = clampInt(config.downloadTimeoutMs, 10_000, 3_600_000, 900_000);
  const uploadTimeoutMs = clampInt(config.uploadTimeoutMs, 5000, 3_600_000, 600_000);
  const maxFileMb = clampInt(config.maxFileMb, 1, 8192, 2048);
  const maxFileBytes = maxFileMb * 1024 * 1024;
  const videoHeight = clampInt(config.videoHeight, 144, 2160, 720);
  const ytDlp = String(config.ytDlp ?? '').trim() || String(env.STUDIO_YTDLP ?? '').trim() || 'yt-dlp';
  const ffmpeg = String(config.ffmpeg ?? '').trim() || String(env.STUDIO_FFMPEG ?? '').trim() || 'ffmpeg';
  const pexelsApiKey = String(config.pexelsApiKey ?? '').trim() || String(env.STUDIO_PEXELS_API_KEY ?? '').trim() || '';
  const pexelsApiBase = String(env.STUDIO_PEXELS_API_URL ?? '').trim() || 'https://api.pexels.com';
  const hubBase = String(env.STUDIO_HTTP_URL ?? '').trim().replace(/\/+$/, '');
  const store = files.in('ograf');
  const yt = createYouTube({ ytDlp, ffmpeg, timeoutMs, downloadTimeoutMs, envPath: env.PATH ?? process.env.PATH ?? '' });
  const px = createPexels({ apiKey: pexelsApiKey, baseUrl: pexelsApiBase, timeoutMs });

  const jobs = new Map(); // id → job (record fields plus private _ fields)
  const queue = [];
  const activePromises = new Set();
  const reserved = new Map(); // lowercase filename → Set<jobId>
  const tempDirs = new Set();
  const shutdown = new AbortController();
  let running = 0;
  let seq = 0;
  let stopped = false;
  const items = new Map(); // page url → item, the oldest first

  const jobKey = (id) => `${JOB_PREFIX}${id}`;

  function jobRecord(job) {
    return {
      id: job.id,
      itemId: job.itemId,
      format: job.format,
      title: job.title,
      status: job.status,
      progress: job.progress,
      stage: job.stage,
      error: job.error,
      file: job.file,
      createdAt: job.createdAt,
      updatedAt: job.updatedAt,
    };
  }

  function publishNow(job) {
    if (stopped) return Promise.resolve();
    if (job._timer) {
      clearTimeout(job._timer);
      job._timer = null;
    }
    job._lastAt = performance.now();
    const snapshot = jobRecord(job);
    const write = job._chain.then(() => params.set(jobKey(job.id), snapshot));
    job._chain = write.catch((err) => {
      if (!stopped) warn(`online: job ${job.id}: ${err.message}`);
    });
    return write;
  }

  function publishSoon(job) {
    if (stopped) return;
    const wait = THROTTLE_MS - (performance.now() - job._lastAt);
    if (wait <= 0) {
      publishNow(job).catch(() => {});
      return;
    }
    if (job._timer) return;
    job._timer = setTimeout(() => {
      job._timer = null;
      publishNow(job).catch(() => {});
    }, wait);
    job._timer.unref?.();
  }

  function setStage(job, stage, progress = job.progress) {
    job.stage = stage;
    job.progress = Math.max(0, Math.min(100, Math.round(Number(progress) || 0)));
    job.updatedAt = now();
    publishSoon(job);
  }

  function reserveName(job, name) {
    const key = name.toLowerCase();
    let holders = reserved.get(key);
    if (!holders) reserved.set(key, (holders = new Set()));
    holders.add(job.id);
    if (!job._reserved) job._reserved = new Set();
    job._reserved.add(key);
  }

  function releaseReservations(job) {
    for (const key of job._reserved ?? []) {
      const holders = reserved.get(key);
      if (!holders) continue;
      holders.delete(job.id);
      if (!holders.size) reserved.delete(key);
    }
    job._reserved = null;
  }

  /** The files at the top of the media store, where downloads go: name → address. */
  async function mediaFiles() {
    try {
      return new Map((await store.list('media')).filter((entry) => entry.type === 'file').map((entry) => [entry.name, entry.url]));
    } catch (err) {
      if (err?.status === 404) return new Map();
      throw fail('failed', `cannot list the media folder: ${err?.message ?? err}`);
    }
  }

  /** Stream a body to the hub files API under `media/<name>`; resolves with its `{ path, size, sha256, url }`. */
  function putStream(name, body, { length = null, contentType = 'application/octet-stream', maxBytes = maxFileBytes, uploadTimeout = uploadTimeoutMs, onBytes = null } = {}) {
    if (!hubBase) return Promise.reject(fail('failed', 'STUDIO_HTTP_URL is not set; cannot upload to the hub files API'));
    let url;
    try {
      url = new URL(`${hubBase}/files/ograf/media/${encodeURIComponent(name)}`);
    } catch {
      return Promise.reject(fail('failed', `invalid hub URL "${hubBase}"`));
    }
    if (Number.isFinite(length) && length > maxBytes) {
      return Promise.reject(fail('too-large', `file is larger than ${maxFileMb} MB`));
    }
    const lib = url.protocol === 'https:' ? https : http;
    const iterator = body && typeof body[Symbol.asyncIterator] === 'function' ? body[Symbol.asyncIterator]() : null;
    if (!iterator) return Promise.reject(fail('failed', 'upload body is not readable'));
    const stopBody = () => {
      try {
        const r = iterator.return?.();
        r?.catch?.(() => {});
      } catch {
        /* body already closed */
      }
    };
    return new Promise((resolve, reject) => {
      let done = false;
      let timer = null;
      const cleanup = () => {
        if (timer) clearTimeout(timer);
        shutdown.signal.removeEventListener('abort', onAbort);
      };
      const finish = (fn, value) => {
        if (done) return;
        done = true;
        cleanup();
        if (fn === reject) stopBody();
        fn(value);
      };
      const onAbort = () => {
        req.destroy();
        finish(reject, fail('failed', 'download cancelled'));
      };
      const req = lib.request(
        url,
        {
          method: 'PUT',
          headers: {
            'content-type': contentType,
            ...(Number.isFinite(length) && length > 0 ? { 'content-length': String(length) } : {}),
          },
        },
        (res) => {
          let raw = '';
          res.setEncoding('utf8');
          res.on('data', (chunk) => {
            raw = (raw + chunk).slice(0, 65_536);
          });
          res.on('end', () => {
            const status = res.statusCode ?? 0;
            let data = null;
            try {
              data = JSON.parse(raw);
            } catch {
              /* not JSON */
            }
            if (status >= 200 && status < 300) {
              if (!data || typeof data !== 'object') return finish(reject, fail('failed', 'the hub returned an invalid file reply'));
              finish(resolve, data);
              return;
            }
            const message = typeof data?.error === 'string' ? data.error : `upload failed (${status})`;
            const code = status === 413 ? 'too-large' : status === 404 ? 'not-found' : status === 403 ? 'read-only' : status === 409 ? 'exists' : 'failed';
            finish(reject, fail(code, message));
          });
          res.on('error', (err) => finish(reject, fail('failed', `upload reply failed: ${err.message}`)));
        },
      );
      req.on('error', (err) => {
        if (done) return;
        if (shutdown.signal.aborted) return finish(reject, fail('failed', 'download cancelled'));
        finish(reject, fail('failed', `cannot upload to the hub: ${err.message}`));
      });
      timer = setTimeout(() => {
        req.destroy();
        finish(reject, fail('timeout', `upload timed out after ${Math.round(uploadTimeout / 1000)} s`));
      }, Math.max(1000, uploadTimeout));
      timer.unref?.();
      shutdown.signal.addEventListener('abort', onAbort, { once: true });
      if (shutdown.signal.aborted) {
        onAbort();
        return;
      }
      (async () => {
        let sent = 0;
        try {
          for (;;) {
            if (done) return;
            const next = await iterator.next();
            if (next.done) break;
            if (done) return;
            const raw = next.value;
            const chunk = Buffer.isBuffer(raw) ? raw : typeof raw === 'string' ? Buffer.from(raw) : Buffer.from(raw);
            sent += chunk.length;
            if (sent > maxBytes) {
              req.destroy();
              finish(reject, fail('too-large', `file is larger than ${maxFileMb} MB`));
              return;
            }
            if (!req.write(chunk)) {
              await new Promise((res, rej) => {
                const onDrain = () => {
                  req.off('error', onError);
                  req.off('close', onClose);
                  res();
                };
                const onError = (err) => {
                  req.off('drain', onDrain);
                  req.off('close', onClose);
                  rej(err);
                };
                const onClose = () => {
                  req.off('drain', onDrain);
                  req.off('error', onError);
                  rej(new Error('upload closed'));
                };
                req.once('drain', onDrain);
                req.once('error', onError);
                req.once('close', onClose);
              });
            }
            if (done) return;
            try {
              onBytes?.(sent);
            } catch {
              /* a progress listener must not break the upload */
            }
          }
          if (!done) req.end();
        } catch (err) {
          if (done) return;
          req.destroy();
          finish(reject, err?.code ? err : fail('failed', `upload body failed: ${err?.message ?? err}`));
        }
      })();
    });
  }

  async function runYtDlpJob(job) {
    const { _item: item, format } = job;
    if (!item.id || !/^[A-Za-z0-9_-]{11}$/.test(item.id)) throw fail('invalid', 'invalid YouTube video id');
    const url = `https://www.youtube.com/watch?v=${item.id}`;
    setStage(job, 'downloading', 5);
    const dir = await fsp.mkdtemp(path.join(os.tmpdir(), 'studio-online-'));
    tempDirs.add(dir);
    job._dir = dir;
    try {
      let processed = false;
      const result = await yt.download({
        url,
        format,
        height: job._height,
        dir,
        timeout: downloadTimeoutMs,
        onLine: (line) => {
          const p = parseProgressLine(line);
          if (!p) return;
          if (p.stage === 'processing') {
            processed = true;
            setStage(job, 'processing', Math.max(job.progress, 85));
          } else if (p.stage === 'downloading' && !processed && p.percent != null) {
            const progress = Math.max(job.progress, Math.min(80, Math.round(5 + p.percent * 0.75)));
            setStage(job, 'downloading', progress);
          }
        },
      });
      if (stopped) throw fail('failed', 'download cancelled');
      const st = await fsp.stat(result.path);
      if (st.size > maxFileBytes) throw fail('too-large', `file is larger than ${maxFileMb} MB`);
      const expectedExt = formatExtension(format);
      if (path.extname(result.path).slice(1).toLowerCase() !== expectedExt) {
        throw fail('failed', `yt-dlp produced an unexpected file type (${path.basename(result.path)})`);
      }
      setStage(job, 'uploading', 85);
      const reply = await putStream(job._name, fs.createReadStream(result.path), {
        length: st.size,
        contentType: contentTypeFor(format),
        maxBytes: maxFileBytes,
        uploadTimeout: uploadTimeoutMs,
        onBytes: (sent) => {
          if (!st.size) return;
          const pct = Math.min(99, 85 + Math.floor((sent / st.size) * 14));
          setStage(job, 'uploading', pct);
        },
      });
      return { reply, name: job._name, size: reply.size ?? st.size };
    } finally {
      tempDirs.delete(dir);
      job._dir = null;
      await fsp.rm(dir, { recursive: true, force: true }).catch(() => {});
    }
  }

  /** Stream a media URL into a local file; resolves with its byte size. Progress gets (received, expected). */
  async function fetchToFile(url, file, { timeout = downloadTimeoutMs, maxBytes = maxFileBytes, onProgress = null } = {}) {
    const controller = new AbortController();
    let timedOut = false;
    const timer = setTimeout(() => {
      timedOut = true;
      controller.abort();
    }, Math.max(1000, timeout));
    timer.unref?.();
    const onShutdown = () => controller.abort();
    shutdown.signal.addEventListener('abort', onShutdown, { once: true });
    let res = null;
    try {
      res = await fetch(url, { redirect: 'follow', signal: controller.signal });
      if (!res.ok) {
        res.body?.cancel?.().catch?.(() => {});
        const code = res.status === 404 ? 'not-found' : res.status === 403 ? 'unsupported' : 'failed';
        throw fail(code, `Pexels download failed (${res.status})`);
      }
      if (!res.body) throw fail('failed', 'Pexels returned an empty reply');
      const headerLength = Number(res.headers.get('content-length'));
      const expected = Number.isFinite(headerLength) && headerLength > 0 ? headerLength : 0;
      if (expected > maxBytes) throw fail('too-large', `file is larger than ${maxFileMb} MB`);
      let received = 0;
      const limiter = new Transform({
        transform(chunk, _encoding, callback) {
          received += chunk.length;
          if (received > maxBytes) {
            callback(fail('too-large', `file is larger than ${maxFileMb} MB`));
            return;
          }
          try {
            onProgress?.(received, expected);
          } catch {
            /* a progress listener must not break the download */
          }
          callback(null, chunk);
        },
      });
      await pipeline(Readable.fromWeb(res.body), limiter, fs.createWriteStream(file));
      if (received <= 0) throw fail('failed', 'Pexels returned an empty file');
      return received;
    } catch (err) {
      if (err?.code) throw err;
      if (timedOut) throw fail('timeout', `Pexels download timed out after ${Math.round(timeout / 1000)} s`);
      if (shutdown.signal.aborted) throw fail('failed', 'download cancelled');
      throw fail('failed', `cannot download from Pexels: ${err?.message ?? err}`);
    } finally {
      clearTimeout(timer);
      shutdown.signal.removeEventListener('abort', onShutdown);
    }
  }

  async function runPexelsJob(job) {
    const { format } = job;
    setStage(job, 'downloading', 5);
    const dir = await fsp.mkdtemp(path.join(os.tmpdir(), 'studio-online-'));
    tempDirs.add(dir);
    job._dir = dir;
    try {
      const file = path.join(dir, `${format}.${formatExtension(format)}`);
      await fetchToFile(job._downloadUrl, file, {
        timeout: downloadTimeoutMs,
        maxBytes: maxFileBytes,
        onProgress: (received, expected) => {
          if (!expected) return;
          const progress = Math.max(job.progress, Math.min(80, Math.round(5 + (received / expected) * 75)));
          if (progress > job.progress) setStage(job, 'downloading', progress);
        },
      });
      if (stopped) throw fail('failed', 'download cancelled');
      const st = await fsp.stat(file);
      if (st.size > maxFileBytes) throw fail('too-large', `file is larger than ${maxFileMb} MB`);
      setStage(job, 'uploading', 85);
      const reply = await putStream(job._name, fs.createReadStream(file), {
        length: st.size,
        contentType: job._contentType || contentTypeFor(format),
        maxBytes: maxFileBytes,
        uploadTimeout: uploadTimeoutMs,
        onBytes: (sent) => {
          if (!st.size) return;
          const pct = Math.min(99, 85 + Math.floor((sent / st.size) * 14));
          setStage(job, 'uploading', pct);
        },
      });
      return { reply, name: job._name, size: reply.size ?? st.size };
    } finally {
      tempDirs.delete(dir);
      job._dir = null;
      await fsp.rm(dir, { recursive: true, force: true }).catch(() => {});
    }
  }

  async function executeJob(job) {
    try {
      if (stopped) return;
      job.status = 'running';
      job.error = '';
      job.updatedAt = now();
      const taken = await mediaFiles();
      if (stopped) return;
      const name = uniqueMediaName(mediaFilename(job._item, job.format), [...taken.keys(), ...reserved.keys()]);
      job._name = name;
      reserveName(job, name);
      setStage(job, 'downloading', 2);
      await publishNow(job);
      const uploaded = job._source === 'pexels' ? await runPexelsJob(job) : await runYtDlpJob(job);
      if (stopped) return;
      job.status = 'done';
      job.stage = 'done';
      job.progress = 100;
      job.error = '';
      job.file = uploaded.reply.url;
      job.updatedAt = now();
      await publishNow(job);
    } catch (err) {
      if (stopped) return;
      const message = errorText(err);
      const error = err instanceof Error ? err : fail('failed', message);
      job.status = 'error';
      job.stage = 'failed';
      job.error = message;
      job.file = '';
      job.updatedAt = now();
      await publishNow(job).catch(() => {});
      try {
        events.error('error', error, { address: jobKey(job.id), data: { id: job.id, itemId: job.itemId, format: job.format } });
      } catch {
        /* reporting must not end the job runner */
      }
      warn(`online: job ${job.id} (${job.format} ${job.itemId}) failed: ${message}`);
    } finally {
      if (job._timer) {
        clearTimeout(job._timer);
        job._timer = null;
      }
      releaseReservations(job);
    }
  }

  function pump() {
    while (!stopped && running < maxConcurrent && queue.length) {
      const job = queue.shift();
      if (!jobs.has(job.id) || job.status !== 'queued') continue;
      running++;
      let promise;
      promise = executeJob(job).finally(() => {
        running--;
        activePromises.delete(promise);
        pump();
      });
      activePromises.add(promise);
    }
  }

  function finishedJobs() {
    return [...jobs.values()]
      .filter((job) => job.status === 'done' || job.status === 'error')
      .sort((a, b) => a.createdAt - b.createdAt || a.id.localeCompare(b.id));
  }

  async function ensureCapacity() {
    while (jobs.size >= maxJobs) {
      const oldest = finishedJobs()[0];
      if (!oldest) throw fail('busy', `too many downloads in progress (limit ${maxJobs})`);
      jobs.delete(oldest.id);
      if (oldest._timer) {
        clearTimeout(oldest._timer);
        oldest._timer = null;
      }
      try {
        await params.delete(jobKey(oldest.id));
      } catch (err) {
        warn(`online: cannot remove finished job ${oldest.id}: ${err.message}`);
      }
    }
  }

  // ── commands ──────────────────────────────────────────────────────
  /** What a link or a search gave, for who asked: each item with the files the store has of it. */
  async function answer(source) {
    const files = await mediaFiles();
    const found = source.items.map((item) => {
      const formats = {};
      for (const format of formatsForItem(item)) {
        const name = mediaFilename(item, format);
        if (files.has(name)) formats[format] = { file: files.get(name), name };
      }
      return { ...item, formats };
    });
    for (const item of found) {
      items.delete(item.pageUrl);
      items.set(item.pageUrl, item);
    }
    for (const url of items.keys()) {
      if (items.size <= REMEMBERED) break;
      items.delete(url);
    }
    return { ...source, items: found };
  }

  /** The item of a page: one that was in an answer, else what its link resolves to. */
  async function itemAt(url) {
    if (!items.has(url)) {
      const source = await commandResolve({ input: url });
      if (source.items.length !== 1) throw fail('invalid', 'a download takes the link of one item');
      return source.items[0];
    }
    return items.get(url);
  }

  async function commandResolve({ input }) {
    const raw = String(input ?? '').trim();
    if (!raw) throw fail('invalid', 'a link is required');
    const ytRef = parseYouTubeInput(raw);
    if (ytRef) {
      let source;
      if (ytRef.type === 'video') {
        source = await yt.resolveVideo(ytRef, { rawInput: raw, now });
      } else if (ytRef.type === 'playlist') {
        source = await yt.resolvePlaylist(ytRef, { maxItems, rawInput: raw, now });
      } else {
        throw fail('unsupported', 'unsupported YouTube link');
      }
      return answer(source);
    }
    const pxRef = parsePexelsInput(raw);
    if (pxRef) {
      const source = pxRef.type === 'photo' ? await px.resolvePhoto(pxRef, { rawInput: raw, now }) : await px.resolveVideo(pxRef, { rawInput: raw, now });
      return answer(source);
    }
    if (!isUrlLike(raw)) throw fail('invalid', 'resolve takes a YouTube or Pexels link');
    throw fail('unsupported', 'only YouTube and Pexels links are supported');
  }

  async function commandSearch({ query, limit }) {
    const q = String(query ?? '').trim();
    if (!q) throw fail('invalid', 'a search query is required');
    const n = clampInt(limit ?? searchLimit, 1, 50, searchLimit);
    const source = await yt.search(q, { limit: n, now });
    return answer(source);
  }

  async function commandSearchPexels({ query, limit }) {
    const q = String(query ?? '').trim();
    if (!q) throw fail('invalid', 'a search query is required');
    const n = clampInt(limit ?? searchLimit, 1, 50, searchLimit);
    const source = await px.search(q, { limit: n, now });
    return answer(source);
  }

  async function commandDownload({ url, format, height }) {
    if (stopped) throw fail('busy', 'the extension is shutting down');
    if (!FORMATS.includes(format)) throw fail('invalid', `unknown format "${format}"`);
    const raw = String(url ?? '').trim();
    let item;
    let direct = null;
    let source = 'youtube';
    if (parsePexelsInput(raw)) {
      direct = await px.downloadFor(raw, { format, height: height ?? videoHeight, now });
      item = direct.item;
      source = 'pexels';
    } else {
      item = await itemAt(raw);
      if (item.live) throw fail('unsupported', 'live streams cannot be downloaded');
      if (!formatsForItem(item).includes(format)) {
        throw fail('unsupported', `"${format}" is not available for this item`);
      }
    }
    const active = [...jobs.values()].find(
      (job) => job.itemId === item.key && job.format === format && (job.status === 'queued' || job.status === 'running'),
    );
    if (active) return active.id;
    if (source === 'youtube') await yt.ensureTools();
    await ensureCapacity();
    const createdAt = now();
    const id = `job-${createdAt.toString(36)}-${(++seq).toString(36)}`;
    const job = {
      id,
      itemId: item.key,
      format,
      title: String(item.title ?? '').slice(0, 500),
      status: 'queued',
      progress: 0,
      stage: 'queued',
      error: '',
      file: '',
      createdAt,
      updatedAt: createdAt,
      _source: source,
      _downloadUrl: direct?.url ?? '',
      _contentType: direct?.contentType ?? '',
      _item: {
        id: item.id,
        title: item.title,
        artist: item.artist,
        pageUrl: item.pageUrl,
      },
      _height: height ?? videoHeight,
      _name: '',
      _reserved: null,
      _timer: null,
      _lastAt: 0,
      _chain: Promise.resolve(),
    };
    jobs.set(id, job);
    try {
      await publishNow(job);
    } catch (err) {
      jobs.delete(id);
      throw err;
    }
    if (stopped) {
      jobs.delete(id);
      throw fail('busy', 'the extension is shutting down');
    }
    queue.push(job);
    pump();
    return id;
  }

  await commands.registerAll({
    resolve: commandResolve,
    search: commandSearch,
    searchPexels: commandSearchPexels,
    download: commandDownload,
  });

  return {
    /** Called after params.start(): clear jobs a previous run left, then announce what is available. */
    async afterStart() {
      for (const [key] of params.entries(JOB_PREFIX)) {
        try {
          await params.delete(key);
        } catch (err) {
          warn(`online: cannot clear stale job ${key}: ${err.message}`);
        }
      }
      log(`online: up (yt-dlp: ${ytDlp}, ffmpeg: ${ffmpeg}, pexels: ${pexelsApiKey ? 'on' : 'off'}, max ${maxItems} items, ${maxConcurrent} concurrent downloads)`);
    },

    async cleanup() {
      if (stopped) return;
      stopped = true;
      shutdown.abort();
      yt.cancelAll();
      for (const job of jobs.values()) {
        if (job._timer) {
          clearTimeout(job._timer);
          job._timer = null;
        }
      }
      let timer = null;
      await Promise.race([
        Promise.allSettled([...activePromises]),
        new Promise((resolve) => {
          timer = setTimeout(resolve, 1000);
          timer.unref?.();
        }),
      ]);
      if (timer) clearTimeout(timer);
      await Promise.allSettled([...tempDirs].map((dir) => fsp.rm(dir, { recursive: true, force: true }).catch(() => {})));
      tempDirs.clear();
    },
  };
}
