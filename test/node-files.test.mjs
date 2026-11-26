import assert from 'node:assert/strict';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { backendFiles } from '../sdk/node/files.js';

test('files: path and url stay inside the extension folder', () => {
  const root = path.join(os.tmpdir(), 'studio-node-files-');
  const files = backendFiles('demo', { root });

  assert.equal(files.url('sub/hello world.txt'), '/files/demo/sub/hello%20world.txt');
  assert.equal(files.url(''), '/files/demo/');
  assert.equal(files.path('sub/hello.txt'), path.join(root, 'demo', 'sub', 'hello.txt'));

  assert.throws(() => files.path('../outside.txt'), /invalid path/);
  assert.throws(() => files.url('.hidden/secret'), /invalid path/);
});
