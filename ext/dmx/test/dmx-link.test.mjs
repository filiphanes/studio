/**
 * What dmx-host lets go of while the hub still sends something for it does not cost it the link (main.c known_key): a stream
 * that a cue followed, and everything at a stop. zenoh-pico would take such a message for a broken link and connect again,
 * and the engine would crash if it was just sending. The link takes a millisecond each way, so messages are always on it.
 *
 *   make -C ext/dmx/engine && node test/run.mjs ext/dmx/test/dmx-link.test.mjs   (HUB_BIN and DMX_HOST_BIN override the installed programs)
 */
import assert from 'node:assert/strict';
import { once } from 'node:events';
import path from 'node:path';
import test from 'node:test';
import { BusClient } from '@studio/bus';
import { NativeSession } from '@studio/node/zenoh';
import { startHub, until, wait } from '../../../test/helpers/browser-harness.mjs';
import { cable, startEngine } from '../../../test/helpers/engines.mjs';
import { SKIP } from './dmx-host-bin.mjs';

const NAMESPACE = 'dmx-link';

/** A hub with the storage of the dmx keys: its URL and its Zenoh port. */
async function dmxHub(t) {
  const hub = await startHub({ env: (home) => ({ STUDIO_EXT_DIR: path.join(home, 'no-ext'), STUDIO_NAMESPACE: NAMESPACE, STUDIO_NAME: 'agent', STUDIO_DOMAINS: 'dmx' }) });
  t.after(() => hub.stop());
  const base = `http://127.0.0.1:${hub.port}`;
  return { base, port: (await (await fetch(`${base}/api/info`)).json()).zenoh.port };
}

/** dmx-host on that hub, once it is up, with its link. */
async function start(t, port) {
  const link = await cable(t, port, { delay: 1 });
  const log = startEngine(t, { endpoint: `tcp/127.0.0.1:${link.port}`, namespace: NAMESPACE }, 'dmx');
  await until(() => /\bup \(/.test(log()), { timeout: 15_000, interval: 5, what: `dmx-host up\n${log()}` });
  return { link, log };
}

test('dmx: a cue lets go of a stream while its values come in', { timeout: 60_000, skip: SKIP }, async (t) => {
  const { base, port } = await dmxHub(t);
  const bus = new BusClient(null, { hub: base }).connect();
  t.after(() => bus.close());
  await until(() => bus.status === 'online', { what: 'bus' });
  const { link, log } = await start(t, port);
  const level = 'dmx/cuelist/1/level';
  await bus.kv.put('dmx/cuelist/1', { name: 'Main', mode: 'normal', tracking: 'none', fadeSec: 0, offFadeSec: 0, tcEnabled: false, tcOffset: 0 });
  let n = 0;
  const stream = setInterval(() => {
    for (let i = 0; i < 4; i++) bus.publish('test/@voice', (++n % 100) / 100);
  }, 1);
  t.after(() => clearInterval(stream));
  for (let run = 1; run <= 20; run++) {
    await bus.kv.store('playback/test/live', { band: 'cue', startedAt: Math.round(bus.now()), in: { voice: 'test/@voice' }, then: [{ to: level, formula: 'voice' }] });
    await until(async () => typeof (await bus.kv.fetch(level)) === 'number', { timeout: 5000, interval: 5, what: `run ${run}: the level follows the stream\n${log()}` });
    await bus.kv.store('playback/test/live', undefined);
    await until(async () => (await bus.kv.fetch(level)) === undefined, { timeout: 5000, interval: 5, what: `run ${run}: the level is let go\n${log()}` });
    assert.equal(link.connections, 1, `run ${run}: it did not connect again\n${log()}`);
  }
});

test('dmx: a stop ends the engine, whatever is still asked of it', { timeout: 60_000, skip: SKIP }, async (t) => {
  const { port } = await dmxHub(t);
  const session = await NativeSession.open(`tcp/127.0.0.1:${port}`, { namespace: NAMESPACE });
  const asking = setInterval(() => {
    for (let i = 0; i < 5; i++) session.get('set/dmx/nothing', { timeout: 300, handler: () => {} }).catch(() => {}); // the open ones, at the end
  }, 1);
  t.after(() => (clearInterval(asking), session.close()));
  for (let run = 1; run <= 8; run++) {
    const { link, log } = await start(t, port);
    await wait(60);
    const ended = once(log.proc, 'exit');
    log.proc.kill('SIGTERM');
    const how = await Promise.race([ended, wait(5000).then(() => ['still running'])]);
    assert.deepEqual(how, [0, null], `run ${run}: [exit code, signal]\n${log()}`);
    assert.equal(link.connections, 1, `run ${run}: it did not connect again\n${log()}`);
  }
});
