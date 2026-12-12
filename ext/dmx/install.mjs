#!/usr/bin/env node
/**
 * Build the dmx-host backend and install it into ext/dmx/bin/<goos>-<goarch>/dmx-host:
 *
 *   node ext/dmx/install.mjs
 *   node ext/dmx/install.mjs --target darwin-amd64   another architecture of this OS (macOS only: clang -arch)
 *
 * The release tool (core/release) runs it with --target for every release target, so releases carry the binary.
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

const HOST_GOOS = { darwin: 'darwin', linux: 'linux' }[process.platform];
const HOST_GOARCH = { x64: 'amd64', arm64: 'arm64' }[process.arch];
const targetArg = process.argv.indexOf('--target');
const target = targetArg > 0 ? process.argv[targetArg + 1] : `${HOST_GOOS}-${HOST_GOARCH}`;
const [GOOS, GOARCH] = String(target ?? '').split('-');
const SUPPORTED = ['darwin-arm64', 'darwin-amd64', 'linux-amd64', 'linux-arm64'];
if (!HOST_GOOS || !SUPPORTED.includes(target)) {
  console.error(`dmx-host is not built for ${target} on ${process.platform}-${process.arch} (supported: ${SUPPORTED.join(', ')})`);
  process.exit(1);
}
// The other architecture of the host OS: clang cross-compiles between the macOS ones (-arch); Linux builds natively.
const cross = GOOS !== HOST_GOOS || GOARCH !== HOST_GOARCH;
if (cross && !(GOOS === 'darwin' && HOST_GOOS === 'darwin')) {
  console.error(`dmx-host for ${target} is built on a ${target} machine (cross-compiling is for the macOS architectures only)`);
  process.exit(1);
}
// A cross build, or one for a set oldest macOS (MACOSX_DEPLOYMENT_TARGET, which the release tool sets and clang and
// cmake read), gets build folders of its own: make tracks files, not flags, so objects of another build are never reused.
const minMacos = GOOS === 'darwin' ? process.env.MACOSX_DEPLOYMENT_TARGET : undefined;
const flavor = [cross && target, minMacos && `macos${minMacos}`].filter(Boolean).join('-');
const makeVars = [
  ...(cross ? [`ARCH_FLAGS=-arch ${{ amd64: 'x86_64', arm64: 'arm64' }[GOARCH]}`] : []),
  ...(flavor ? [`B=.build/${flavor}`, `ZP_BLD=.deps/zenoh-pico-build-${flavor}`, `ZP_PFX=.deps/zenoh-pico-${flavor}`] : []),
];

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
const build = spawnSync('make', ['-j', jobs, ...makeVars], { cwd: engine, stdio: 'inherit' });
if (build.error) {
  console.error(`cannot run make: ${build.error.message}`);
  process.exit(1);
}
if (build.status !== 0) process.exit(build.status ?? 1);

// ── install ──
const src = path.join(engine, '.build', ...(flavor ? [flavor] : []), 'dmx-host');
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
