/** Small helpers shared by the displays backend modules. */
import { execFile } from 'node:child_process';
import fs from 'node:fs';
import { promisify } from 'node:util';

export const execFileAsync = promisify(execFile);

export const CONFIG_KEY = 'config.displays.plan';
export const STATUS_KEY = 'displays.status';

export const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

export const exists = (file) => {
  try {
    fs.accessSync(file, process.platform === 'win32' ? fs.constants.F_OK : fs.constants.X_OK);
    return true;
  } catch {
    return false;
  }
};

export const tail = (lines, n = 12) => lines.slice(-n).join('\n');
export const fileId = (id) => String(id ?? '').replace(/[^a-z0-9_-]/gi, '-').slice(0, 40) || 'window';
export const isObject = (value) => !!value && typeof value === 'object' && !Array.isArray(value);
