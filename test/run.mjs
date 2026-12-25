#!/usr/bin/env node
/**
 * The whole Node suite, as fast as this machine can run it reliably:
 *
 *   node test/run.mjs [node --test options]      HUB_BIN=… another hub build (default dist/studio-agent)
 *
 * Tests that run the media engine measure real time (frames a second, gaps, delays), so their files go two at a time. All the
 * others mostly wait, and go beside them on half the cores. `node --test test ext/<id>/test` runs every file alike, which
 * is fine for a few of them.
 */
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = fileURLToPath(new URL('../', import.meta.url));
const ENGINE = /gst-host|gst-inspect|config\/ext\/gst|GST_/; // what a file that runs the media engine mentions
const LIMIT_MS = 300_000; // of one test: one that hangs fails, and with --test-force-exit its file ends

const files = fs.globSync(['test/*.test.mjs', 'ext/*/test/*.test.mjs'], { cwd: ROOT }).sort();
const usesEngine = (file) => file.startsWith(path.join('ext', 'gst')) || ENGINE.test(fs.readFileSync(path.join(ROOT, file), 'utf8'));
const engine = files.filter(usesEngine);
const others = files.filter((file) => !engine.includes(file));

/** Runs the files; `live` shows the output as it comes, otherwise it is kept. Resolves to { ok, output }. */
function run(list, concurrency, live) {
  return new Promise((resolve, reject) => {
    const args = ['--test', `--test-concurrency=${concurrency}`, `--test-timeout=${LIMIT_MS}`, '--test-force-exit', ...process.argv.slice(2), ...list];
    const proc = spawn(process.execPath, args, { cwd: ROOT, stdio: ['ignore', live ? 'inherit' : 'pipe', 'inherit'] });
    let output = '';
    proc.stdout?.setEncoding('utf8').on('data', (d) => (output += d));
    proc.once('error', reject);
    proc.once('close', (code) => resolve({ ok: code === 0, output }));
  });
}

const started = Date.now();
const [a, b] = await Promise.all([run(others, Math.max(3, Math.floor(os.availableParallelism() / 2)), true), run(engine, 2, false)]);
process.stdout.write(`\nThe files that run the media engine:\n${b.output}`);
console.log(`\n${files.length} files in ${Math.round((Date.now() - started) / 1000)} s: ${a.ok && b.ok ? 'passed' : 'FAILED'}`);
process.exitCode = a.ok && b.ok ? 0 : 1;
