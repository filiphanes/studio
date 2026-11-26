import assert from 'node:assert/strict';
import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { backendFiles } from '../sdk/node/files.js';

test('files: read is local disk I/O — Buffer, encoding, path check, 404', async (t) => {
  const root = await fsp.mkdtemp(path.join(os.tmpdir(), 'studio-node-files-'));
  t.after(() => fsp.rm(root, { recursive: true, force: true }));
  const dir = path.join(root, 'demo');
  await fsp.mkdir(path.join(dir, 'sub'), { recursive: true });
  await fsp.writeFile(path.join(dir, 'sub', 'hello.txt'), 'hello');
  await fsp.writeFile(path.join(dir, 'raw.bin'), Buffer.from([0, 1, 2, 255]));
  const files = backendFiles('demo', { root });

  const text = await files.read('sub/hello.txt', 'utf8');
  assert.equal(text, 'hello');
  const buf = await files.read('sub/hello.txt');
  assert.ok(Buffer.isBuffer(buf));
  assert.deepEqual(buf, Buffer.from('hello'));
  const raw = await files.read('raw.bin');
  assert.deepEqual([...raw], [0, 1, 2, 255]);

  await assert.rejects(files.read('../outside.txt'), /invalid path/);
  await assert.rejects(files.read('missing.txt'), (err) => err.message === 'not found' && err.status === 404);
});
