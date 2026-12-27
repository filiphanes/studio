#!/usr/bin/env node
/**
 * The Node tests, as fast as this machine can run them reliably:
 *
 *   node test/run.mjs [node --test options] [files or folders]      HUB_BIN=… another hub build (default dist/studio-agent)
 *
 * Without files it is the whole suite. The tests get the hub's modules by name (sdk/node/names.js), as a backend does.
 * Tests that run the media engine measure real time (frames a second, gaps, delays), so their files go two at a time. All the
 * others mostly wait, and go beside them on half the cores.
 */
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = fileURLToPath(new URL('../', import.meta.url));
const ENGINE = /gst-host|gst-inspect|config\/ext\/gst|GST_/; // what a file that runs the media engine mentions
const LIMIT_MS = 300_000; // of one test: one that hangs fails, and with --test-force-exit its file ends

const named = process.argv.slice(2).filter((arg) => !arg.startsWith('-') && fs.existsSync(arg));
const options = process.argv.slice(2).filter((arg) => !named.includes(arg));
const inside = (p) => path.relative(ROOT, path.resolve(p));
const files = named.length
  ? named.flatMap((p) => (fs.statSync(p).isDirectory() ? fs.globSync('**/*.test.mjs', { cwd: p }).map((f) => inside(path.join(p, f))) : [inside(p)])).sort()
  : fs.globSync(['test/*.test.mjs', 'ext/*/test/*.test.mjs'], { cwd: ROOT }).sort();
const usesEngine = (file) => file.startsWith(path.join('ext', 'gst')) || ENGINE.test(fs.readFileSync(path.join(ROOT, file), 'utf8'));
const engine = files.filter(usesEngine);
const others = files.filter((file) => !engine.includes(file));

/** Runs the files; `live` shows the output as it comes, otherwise it is kept. Resolves to { ok, output }. */
function run(list, concurrency, live) {
  if (!list.length) return Promise.resolve({ ok: true, output: '' });
  return new Promise((resolve, reject) => {
    const args = ['--import', './sdk/node/names.js', '--test', `--test-concurrency=${concurrency}`, `--test-timeout=${LIMIT_MS}`, '--test-force-exit', ...options, ...list];
    const proc = spawn(process.execPath, args, { cwd: ROOT, stdio: ['ignore', live ? 'inherit' : 'pipe', 'inherit'] });
    let output = '';
    proc.stdout?.setEncoding('utf8').on('data', (d) => (output += d));
    proc.once('error', reject);
    proc.once('close', (code) => resolve({ ok: code === 0, output }));
  });
}

const started = Date.now();
const [a, b] = await Promise.all([run(others, Math.max(3, Math.floor(os.availableParallelism() / 2)), true), run(engine, 2, false)]);
if (b.output) process.stdout.write(`\nThe files that run the media engine:\n${b.output}`);
console.log(`\n${files.length} files in ${Math.round((Date.now() - started) / 1000)} s: ${a.ok && b.ok ? 'passed' : 'FAILED'}`);
process.exitCode = a.ok && b.ok ? 0 : 1;
