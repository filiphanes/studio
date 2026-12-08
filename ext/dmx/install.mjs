#!/usr/bin/env node
/**
 * Build the dmx-host backend and install it into ext/dmx/bin/<goos>-<goarch>/dmx-host:
 *
 *   node ext/dmx/install.mjs
 *
 * Downloads the pinned zenoh-pico source release into engine/.deps/ (checked against its sha256), then runs
 * `make` in engine/ (zenoh-pico is built once with cmake as a static library; objects go to engine/.build/,
 * both gitignored), and copies the binary into place as a *.tmp file first and renames it, so the hub's
 * extension watcher never sees a half-copied executable. Needs a C compiler (clang), make, cmake and tar.
 */
import { spawnSync } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
const engine = path.join(here, 'engine');
const deps = path.join(engine, '.deps');

// zenoh-pico must speak the hub router's protocol: the router is Zenoh 1.10.2.
const ZENOH_PICO = {
  version: '1.10.2',
  url: 'https://github.com/eclipse-zenoh/zenoh-pico/archive/refs/tags/1.10.2.tar.gz',
  sha256: 'e862b5faecdc97c1c35de2c38fe4125887dccd582bd975352bf67e1a900fcb19',
};

const GOOS = { darwin: 'darwin', linux: 'linux' }[process.platform];
const GOARCH = { x64: 'amd64', arm64: 'arm64' }[process.arch];
if (!GOOS || !GOARCH) {
  console.error(`dmx-host is not built for ${process.platform}-${process.arch} (supported: darwin-arm64, darwin-amd64, linux-amd64, linux-arm64)`);
  process.exit(1);
}

const HINTS = {
  darwin: 'xcode-select --install && brew install cmake',
  linux: 'sudo apt install clang make cmake',
};
const missing = ['make', 'cmake', 'tar', process.env.CC || 'clang'].filter((tool) => {
  const r = spawnSync(tool, ['--version'], { encoding: 'utf8' });
  return r.error || r.status !== 0;
});
if (missing.length) {
  console.error(`✖ missing build tools: ${missing.join(', ')}\n  ${HINTS[GOOS]}`);
  process.exit(1);
}

fs.mkdirSync(deps, { recursive: true });
const tag = path.join(deps, 'CACHEDIR.TAG');
if (!fs.existsSync(tag)) fs.writeFileSync(tag, 'Signature: 8a477f597d28d172789f06886806bc55\n# zenoh-pico download and build (ext/dmx/install.mjs)\n');

const sha256 = (file) => crypto.createHash('sha256').update(fs.readFileSync(file)).digest('hex');

// ── zenoh-pico source ──
const srcDir = path.join(deps, `zenoh-pico-${ZENOH_PICO.version}`);
if (!fs.existsSync(path.join(srcDir, 'CMakeLists.txt'))) {
  const tarball = path.join(deps, `zenoh-pico-${ZENOH_PICO.version}.tar.gz`);
  if (!fs.existsSync(tarball) || sha256(tarball) !== ZENOH_PICO.sha256) {
    console.log(`downloading zenoh-pico ${ZENOH_PICO.version}`);
    const res = await fetch(ZENOH_PICO.url);
    if (!res.ok) {
      console.error(`cannot download ${ZENOH_PICO.url}: HTTP ${res.status}`);
      process.exit(1);
    }
    const tmp = `${tarball}.tmp`;
    fs.writeFileSync(tmp, Buffer.from(await res.arrayBuffer()));
    const got = sha256(tmp);
    if (got !== ZENOH_PICO.sha256) {
      fs.rmSync(tmp, { force: true });
      console.error(`zenoh-pico ${ZENOH_PICO.version}: sha256 mismatch (got ${got}, want ${ZENOH_PICO.sha256})`);
      process.exit(1);
    }
    fs.renameSync(tmp, tarball);
  }
  const untar = spawnSync('tar', ['-xzf', tarball, '-C', deps], { stdio: 'inherit' });
  if (untar.status !== 0) {
    console.error('cannot extract the zenoh-pico source');
    process.exit(1);
  }
}

// ── build ──
const jobs = String(Math.max(1, (await import('node:os')).availableParallelism?.() ?? 4));
const build = spawnSync('make', ['-j', jobs], { cwd: engine, stdio: 'inherit' });
if (build.error) {
  console.error(`cannot run make: ${build.error.message}`);
  process.exit(1);
}
if (build.status !== 0) process.exit(build.status ?? 1);

// ── install ──
const src = path.join(engine, '.build', 'dmx-host');
const dir = path.join(here, 'bin', `${GOOS}-${GOARCH}`);
const dest = path.join(dir, 'dmx-host');
if (!fs.existsSync(src)) {
  console.error(`make did not produce ${src}`);
  process.exit(1);
}
fs.mkdirSync(dir, { recursive: true });
const tmp = `${dest}.tmp`;
fs.copyFileSync(src, tmp);
fs.chmodSync(tmp, 0o755);
fs.renameSync(tmp, dest);
console.log(`installed ${path.relative(here, dest)}`);
