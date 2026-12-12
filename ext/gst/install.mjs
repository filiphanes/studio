#!/usr/bin/env node
/**
 * Build the gst-host engine and install it into ext/gst/bin/<goos>-<goarch>/gst-host[.exe]:
 *
 *   node ext/gst/install.mjs
 *   node ext/gst/install.mjs --target darwin-arm64   what the release tool runs (must be this machine's platform)
 *
 * The release tool (core/release) builds it this way for the macOS release, so a Mac show machine needs only
 * Homebrew's GStreamer, not Rust or the build here.
 * Runs `cargo build --release` in engine/ (the build output stays in engine/.target/, gitignored),
 * then copies the binary into place as a *.tmp file first and renames it, so the hub's extension
 * watcher never sees a half-copied executable. Needs Rust (rustup) 1.92+ and GStreamer 1.24+ with its
 * development files; see ext/gst/README.md for the per-OS setup.
 */
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
const engine = path.join(here, 'engine');

// rustup is keg-only on Homebrew and cargo lives in ~/.cargo/bin with a manual rustup install: put
// both in front of PATH when they exist instead of assuming the caller's shell is set up.
const pathEnv = process.env.PATH ?? '';
const rustBins = ['/opt/homebrew/opt/rustup/bin', path.join(os.homedir(), '.cargo', 'bin')].filter((dir) => fs.existsSync(path.join(dir, 'cargo')));
const env = { ...process.env, PATH: [...rustBins, pathEnv].join(path.delimiter) };

const GOOS = { darwin: 'darwin', linux: 'linux', win32: 'windows' }[process.platform];
const GOARCH = { x64: 'amd64', arm64: 'arm64' }[process.arch];
if (!GOOS || !GOARCH) {
  console.error(`gst-host is not built for ${process.platform}-${process.arch} (supported: darwin-arm64, linux-amd64, linux-arm64, windows-amd64)`);
  process.exit(1);
}
// The release tool (core/release) names the platform it packs; gst-host builds only for this machine.
const targetArg = process.argv.indexOf('--target');
if (targetArg > 0 && process.argv[targetArg + 1] !== `${GOOS}-${GOARCH}`) {
  console.error(`gst-host for ${process.argv[targetArg + 1]} is built on a ${process.argv[targetArg + 1]} machine (this one is ${GOOS}-${GOARCH})`);
  process.exit(1);
}

// ── preflight ──
// Fail with the OS command to run, before cargo prints a linker error. The engine needs GStreamer 1.24+ with
// development files; the runtime tools (gst-inspect-1.0) name the optional plugins that graphs use.
const HINTS = {
  darwin: 'brew install gstreamer rustup && rustup-init (see ext/gst/README.md)',
  linux: 'sudo apt install libgstreamer1.0-dev libgstreamer-plugins-base1.0-dev libgstreamer-plugins-bad1.0-dev libgstrtspserver-1.0-dev gstreamer1.0-tools gstreamer1.0-plugins-{base,good,bad,ugly} gstreamer1.0-libav gstreamer1.0-nice mesa-vulkan-drivers (see ext/gst/README.md)',
  windows: 'install the GStreamer MSVC runtime + devel MSI and set PKG_CONFIG_PATH=%GSTREAMER_1_0_ROOT_MSVC_X86_64%lib\\pkgconfig (see ext/gst/README.md)',
};
const hint = HINTS[GOOS] ?? 'see ext/gst/README.md';
const preflightOnly = process.argv.includes('--preflight');
const problems = [];
const warnings = [];

/** `spawnSync` with env, text output. */
const run = (command, args) => spawnSync(command, args, { env, encoding: 'utf8' });

const pkg = run('pkg-config', ['--modversion', 'gstreamer-1.0']);
if (pkg.error || pkg.status !== 0) {
  problems.push(`GStreamer development files (pkg-config gstreamer-1.0): ${(pkg.stderr ?? pkg.error?.message ?? '').trim() || 'not found'}`);
} else {
  const version = (pkg.stdout ?? '').trim();
  const [major, minor] = version.split('.').map(Number);
  if (!(major > 1 || (major === 1 && minor >= 24))) problems.push(`GStreamer ${version} is older than 1.24`);
}

const inspect = run('gst-inspect-1.0', ['--version']);
if (inspect.error || inspect.status !== 0) {
  warnings.push('gst-inspect-1.0 is not on PATH: runtime plugins cannot be checked (install gstreamer1.0-tools / the GStreamer tools)');
} else {
  const text = `${inspect.stdout ?? ''}${inspect.stderr ?? ''}`;
  const version = /GStreamer\s+(\d+)\.(\d+)/.exec(text);
  if (version) {
    const [major, minor] = [Number(version[1]), Number(version[2])];
    if (!(major > 1 || (major === 1 && minor >= 24))) problems.push(`GStreamer runtime ${major}.${minor} is older than 1.24`);
  }
  const needed = ['glvideomixer', 'glshader', 'videoconvert', 'audioconvert', 'audioresample', 'level', 'jpegenc', 'srtsink', 'rtph264pay'];
  const missing = needed.filter((name) => {
    const check = run('gst-inspect-1.0', [name]);
    return check.error || check.status !== 0;
  });
  if (missing.length) warnings.push(`missing runtime elements: ${missing.join(', ')} (the graphs that use them fail; install the plugins-base/good/bad packages for your OS)`);
}

for (const message of problems) console.error(`✖ ${message}`);
for (const message of warnings) console.warn(`⚠ ${message}`);
if (problems.length) {
  console.error(`\nInstall GStreamer 1.24+ with its development files:\n  ${hint}`);
  process.exit(1);
}
if (preflightOnly) {
  console.log(`preflight ok: GStreamer ${(pkg.stdout ?? '').trim()}, ${warnings.length ? `${warnings.length} warning(s)` : 'all checked elements present'}`);
  process.exit(0);
}

// The engine's rust-version is the floor (gst-plugin-stromdsp needs 1.92), and cargo
// only reports it after it has started; check it first so the message names the version to install.
const RUST_VERSION = /^rust-version\s*=\s*"([^"]+)"/m.exec(fs.readFileSync(path.join(engine, 'Cargo.toml'), 'utf8'))?.[1];

/** [major, minor, patch] out of `rustc --version` (`rustc 1.100.1 (…)`), or null. */
function parseRustcVersion(text) {
  const match = /\brustc\s+(\d+)\.(\d+)(?:\.(\d+))?/.exec(text);
  return match && [Number(match[1]), Number(match[2]), Number(match[3] ?? 0)];
}

function olderThan(have, required) {
  for (let i = 0; i < 3; i++) {
    if (have[i] !== required[i]) return have[i] < required[i];
  }
  return false;
}

const rustc = spawnSync('rustc', ['--version'], { env, encoding: 'utf8' });
if (rustc.error) {
  console.error(`cannot run rustc: ${rustc.error.message} (install rustup, see ext/gst/README.md)`);
  process.exit(1);
}
const required = RUST_VERSION && parseRustcVersion(`rustc ${RUST_VERSION}`);
const have = parseRustcVersion(rustc.stdout ?? '');
if (rustc.status !== 0 || !have) {
  console.error(`cannot read the rustc version (${(rustc.stderr ?? rustc.stdout ?? '').trim() || `exit ${rustc.status}`}); install rustup, see ext/gst/README.md`);
  process.exit(1);
}
if (required && olderThan(have, required)) {
  console.error(`gst-host needs Rust ${RUST_VERSION} or newer (gst-plugin-stromdsp requires it), but this rustc is ${have.join('.')}: run rustup update stable (see ext/gst/README.md)`);
  process.exit(1);
}

const build = spawnSync('cargo', ['build', '--release'], { cwd: engine, env, stdio: 'inherit' });
if (build.error) {
  console.error(`cannot run cargo: ${build.error.message} (install rustup, see ext/gst/README.md)`);
  process.exit(1);
}
if (build.status !== 0) process.exit(build.status ?? 1);

const exe = GOOS === 'windows' ? 'gst-host.exe' : 'gst-host';
const src = path.join(engine, '.target', 'release', exe);
const dir = path.join(here, 'bin', `${GOOS}-${GOARCH}`);
const dest = path.join(dir, exe);
if (!fs.existsSync(src)) {
  console.error(`cargo did not produce ${src}`);
  process.exit(1);
}

fs.mkdirSync(dir, { recursive: true });
const tmp = `${dest}.tmp`;
fs.copyFileSync(src, tmp);
fs.chmodSync(tmp, 0o755);
fs.renameSync(tmp, dest);
console.log(`installed ${path.relative(here, dest)}`);
