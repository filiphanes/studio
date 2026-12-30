/** Small helpers shared by the browser-windows backend modules. */
import { execFile } from 'node:child_process';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import { promisify } from 'node:util';

export const execFileAsync = promisify(execFile);

/** One machine's live state: its displays, browsers and windows (written by its own instance). */
export const statusKey = (machine) => `browser-windows/${machine}/status`;

export const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

export const exists = (file) => {
  try {
    fs.accessSync(file, process.platform === 'win32' ? fs.constants.F_OK : fs.constants.X_OK);
    return true;
  } catch {
    return false;
  }
};

import { isObj } from '@studio/util';

export const tail = (lines, n = 12) => lines.slice(-n).join('\n');
export const fileId = (id) => String(id ?? '').replace(/[^a-z0-9_-]/gi, '-').slice(0, 40) || 'window';

/** Tracks a spawned browser process in `runner.items` and reports its exit once, removing its profile then. */
export function trackChild(runner, item, child, profile, extra = {}) {
  const runtime = { child, profile, stderr: [], stopping: false, finished: false, ...extra };
  runner.items.set(item.id, runtime);
  const finish = (info) => {
    if (runtime.stopping || runtime.finished) return;
    runtime.finished = true;
    runner.items.delete(item.id);
    fsp.rm(runtime.profile, { recursive: true, force: true }).catch(() => {});
    runner.onExit?.(item.id, info);
  };
  child.stderr.setEncoding('utf8');
  child.stderr.on('data', (chunk) => {
    for (const line of chunk.split('\n')) if (line.trim()) runtime.stderr.push(line);
    if (runtime.stderr.length > 40) runtime.stderr.splice(0, runtime.stderr.length - 40);
  });
  child.once('error', (err) => finish({ error: err.message, code: null }));
  child.once('exit', (code, signal) => finish({ code, signal, stderr: tail(runtime.stderr) }));
  return runtime;
}
