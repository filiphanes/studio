/**
 * Installs the vendored npm packages into public/vendor/node_modules (not tracked in git):
 *
 *   node public/vendor/fetch.mjs
 *
 * zenoh-ts and the packages it reaches at run time, unmodified, at the pinned versions and integrity hashes below,
 * straight from the npm registry. Only these: zenoh-ts' other dependencies (eslint, tslog, uuid, base64-arraybuffer)
 * are not imported by its dist/ and would only bloat what the hub serves and a release embeds. A package already
 * installed at its pinned version is left alone, so running it again is cheap.
 *
 * To update: change a version, run with the old integrity (the error prints the new one), paste it, run again, then
 * `node public/vendor/esm/build.mjs` for the browser shims.
 */
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import zlib from 'node:zlib';
import { fileURLToPath } from 'node:url';

const PACKAGES = [
  ['@eclipse-zenoh/zenoh-ts', '1.10.2', 'sha512-fa0P6N5jnQojzLNP8tXbB9tET2VT3Ol/jsvawlFLb+EQONkpHdFuos1sXWF3MStBYl0fKL0I6bYldENg5GmJgg=='],
  ['@thi.ng/checks', '3.11.1', 'sha512-S64V2nAPA0Y66VwpJdi3fdwv4xP9G7M13nvQWzp6YTERsnusI6FtihbxhENt/DQ/k+iP+aVSsy+LgtqwkFvvag=='],
  ['@thi.ng/errors', '2.6.17', 'sha512-momw7wo3EXes1wa6Smckr+l4BaJi/h+E67R3furYOBjQpciie1OgoTa43PXPb1POsuWxynkEF8OCnQgreE8twg=='],
  ['@thi.ng/leb128', '3.1.94', 'sha512-MNpWK3qnRJ7aUYB0qghtlm0uY4ULBWAPKcezqTMDAX+HVmGqONllhebTjgxmueCljKBqpJMugybnOO99cn5wCg=='],
  ['channel-ts', '0.1.2', 'sha512-cI/XiDF+jB0v95Xup8xlM7k93lT3xwPl0WdjEZ9w9aUMf5N+3GQevspK2EDYfMyxcKcXdN1F6PDpuYRpUfaZmg=='],
  ['typed-duration', '2.0.0', 'sha512-XTOtfRR/l2hkCjFANwqu/IdLq17jBPts49tnxXc+Oc2ewngECupdu4FEH2H9hQHginRfOXCZ39tb9+pVcBlTcQ=='],
];

const root = path.join(path.dirname(fileURLToPath(import.meta.url)), 'node_modules');
const registry = (process.env.npm_config_registry || 'https://registry.npmjs.org').replace(/\/$/, '');

function installedVersion(dir) {
  try {
    return JSON.parse(fs.readFileSync(path.join(dir, 'package.json'), 'utf8')).version;
  } catch {
    return null;
  }
}

/** The regular files of a gzipped npm tarball (ustar, with pax long names), `package/` stripped. */
function* untar(tgz) {
  const buf = zlib.gunzipSync(tgz);
  const str = (o, n) => buf.toString('utf8', o, o + n).replace(/\0.*$/s, '');
  let paxPath = null;
  for (let off = 0; off + 512 <= buf.length; ) {
    if (buf[off] === 0) break; // end of archive
    const size = parseInt(str(off + 124, 12).trim() || '0', 8);
    const type = String.fromCharCode(buf[off + 156] || 48);
    const prefix = str(off + 345, 155);
    const name = paxPath ?? (prefix ? `${prefix}/${str(off, 100)}` : str(off, 100));
    const body = buf.subarray(off + 512, off + 512 + size);
    off += 512 + Math.ceil(size / 512) * 512;
    if (type === 'x') {
      paxPath = /(?:^|\n)\d+ path=([^\n]*)\n/.exec(body.toString('utf8'))?.[1] ?? null;
      continue;
    }
    paxPath = null;
    if (type !== '0' && type !== '\0') continue; // only regular files
    const rel = name.split('/').slice(1).join('/'); // npm packs everything under one top folder (usually package/)
    if (!rel || rel.split('/').some((s) => s === '..' || s === '')) throw new Error(`bad path in tarball: ${name}`);
    yield [rel, body];
  }
}

let fetched = 0;
for (const [name, version, integrity] of PACKAGES) {
  const dir = path.join(root, ...name.split('/'));
  if (installedVersion(dir) === version) continue;
  const url = `${registry}/${name}/-/${name.split('/').pop()}-${version}.tgz`;
  const res = await fetch(url);
  if (!res.ok) throw new Error(`${url}: HTTP ${res.status}`);
  const tgz = Buffer.from(await res.arrayBuffer());
  const actual = `sha512-${crypto.createHash('sha512').update(tgz).digest('base64')}`;
  if (actual !== integrity) throw new Error(`${name}@${version}: integrity mismatch\n  expected ${integrity}\n  actual   ${actual}`);
  fs.rmSync(dir, { recursive: true, force: true });
  for (const [rel, body] of untar(tgz)) {
    const file = path.join(dir, rel);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, body);
  }
  console.log(`vendored ${name}@${version}`);
  fetched++;
}
if (!fetched) console.log('vendored packages are up to date');
