/** Small helpers shared by the browser-windows backend modules. */
import { execFile } from 'node:child_process';
import fs from 'node:fs';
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

import { isObj } from '../../../public/util.js';

export const tail = (lines, n = 12) => lines.slice(-n).join('\n');
export const fileId = (id) => String(id ?? '').replace(/[^a-z0-9_-]/gi, '-').slice(0, 40) || 'window';
