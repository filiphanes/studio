import assert from 'node:assert/strict';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import path from 'node:path';
import test from 'node:test';
import { BusClient } from '../../../public/bus-client.js';
import { BIN, ROOT, startHub, until } from '../../../test/helpers/browser-harness.mjs';

test('chat hub: messages are read-only records, and the commands send and clear', { timeout: 60_000, skip: !fs.existsSync(BIN) && 'dist/studio-agent not built (cargo dist)' }, async (t) => {
  // Only this extension runs: the test is about the chat backend's real params and command path, not the rest
  // of the studio.
  const hub = await startHub({
    setup: async (home) => {
      await fsp.mkdir(path.join(home, 'ext'), { recursive: true });
      await fsp.cp(path.join(ROOT, 'ext', 'chat'), path.join(home, 'ext', 'chat'), { recursive: true });
      await fsp.symlink(path.join(ROOT, 'public'), path.join(home, 'public'), 'junction'); // what a backend imports
    },
    env: (home) => ({ STUDIO_EXT_DIR: path.join(home, 'ext') }),
  });
  const bus = new BusClient(null, { hub: `http://127.0.0.1:${hub.port}` }).connect();
  t.after(async () => {
    bus.close();
    await hub.stop();
  });
  await until(async () => (await bus.kv.fetch(`ext/chat/${bus.server.name}`))?.status === 'running', { timeout: 20_000, what: 'chat running' });

  const key = await bus.request('chat/@command/send', { text: ' hello ', author: ' Ada ', station: ' desk ' });
  assert.match(key, /^chat\/message\//);
  const message = await bus.kv.fetch(key);
  assert.equal(message.text, 'hello');
  assert.equal(message.author, 'Ada');
  assert.equal(message.station, 'desk');
  assert.ok(message.time > 0);

  // The record is read-only: its owner refuses a client's request, and nothing changes.
  await assert.rejects(bus.kv.put(key, { text: 'hacked', author: 'x', station: 'y', time: 1 }), (err) => err.code === 'read-only');
  assert.equal((await bus.kv.fetch(key))?.text, 'hello');

  await assert.rejects(() => bus.request('chat/@command/send', { text: '   ' }), (err) => err.code === 'invalid');

  assert.deepEqual(await bus.request('chat/@command/clear'), { deleted: 1 });
  assert.deepEqual(await bus.kv.keys('chat/message/*'), []);
});
