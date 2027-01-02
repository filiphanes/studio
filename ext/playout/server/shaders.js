/**
 * The files of the shader inputs (../isf.js): the ones that come with playout (`/ext/playout/shaders/…`) and those of the show
 * (`/files/<extension>/…`, uploaded in the Inspector). A file is read once and again when it changes; until it has been, and while
 * a changed one is being read, `files` has what was there before, so a picture on air stays.
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { filesUrlPath, resolveWithin } from '@studio/node/files';
import { parseIsf } from '../isf.js';

const OWN = fileURLToPath(new URL('../shaders/', import.meta.url));
const OWN_URL = '/ext/playout/shaders/';
const MAX_BYTES = 512 * 1024;

/** What a new shader input shows. */
export const FIRST_SHADER = `${OWN_URL}flow.fs`;

/** The shaders that come with playout, `[{ name, url }]`. */
export const includedShaders = () =>
  fs
    .readdirSync(OWN)
    .filter((file) => file.endsWith('.fs'))
    .sort()
    .map((file) => ({ name: file, url: OWN_URL + file }));

/** `root` is this agent's files folder, and `fileUrl(rel)` the agent's address of a file that another one holds. */
export function createShaders({ root, fileUrl, onChange }) {
  const files = new Map(); // url → { isf } | { error }
  const reading = new Map(); // url → the promise of the read under way

  async function text(url) {
    if (url.startsWith(OWN_URL)) return fs.promises.readFile(resolveWithin(OWN, decodeURIComponent(url.slice(OWN_URL.length))), 'utf8');
    const rel = filesUrlPath(url);
    if (!rel || rel === url) throw new Error(`${url} is not a file of this show`);
    const local = resolveWithin(path.resolve(root), rel);
    if (fs.existsSync(local)) {
      if (fs.statSync(local).size > MAX_BYTES) throw new Error('the file is too big for a shader');
      return fs.promises.readFile(local, 'utf8');
    }
    const answer = fileUrl(rel) ? await fetch(fileUrl(rel), { signal: AbortSignal.timeout(10_000) }) : null;
    if (!answer?.ok) throw new Error(`the file ${rel} does not exist`);
    return answer.text();
  }

  /** What `url` holds, `{ isf }` or `{ error }`; read when it has not been, or `again`. */
  function read(url, { again = false } = {}) {
    if (files.has(url) && !again) return Promise.resolve(files.get(url));
    let job = again ? null : reading.get(url);
    if (!job) {
      job = text(url)
        .then((source) => ({ isf: parseIsf(source) }))
        .catch((err) => ({ error: err.code === 'ENOENT' ? `the file ${url} does not exist` : err.message }))
        .then((result) => {
          if (reading.get(url) !== job) return reading.get(url) ?? result; // a newer read took over
          reading.delete(url);
          files.set(url, result);
          onChange();
          return result;
        });
      reading.set(url, job);
    }
    return job;
  }

  return {
    files,
    read,
    /** Reads a file again that has changed: `event/<extension>/file`. */
    changed(extension, { path: rel = '', from = '' } = {}) {
      for (const url of files.keys()) {
        const own = filesUrlPath(url);
        if ([rel, from].some((p) => p && (own === `${extension}/${p}` || own?.startsWith(`${extension}/${p}/`)))) void read(url, { again: true });
      }
    },
  };
}
