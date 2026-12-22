/** A hub with the audio extension on a simulated desk: the few helpers the driver tests share. Every address is 127.0.0.1. */
import assert from 'node:assert/strict';
import { BusClient } from '../../../public/bus-client.js';
import { startHub, until } from '../../../test/helpers/browser-harness.mjs';

export const WAIT = { timeout: 10_000, interval: 25 };

export async function startAudio(type, address) {
  const hub = await startHub({ prefix: `studio-audio-${type}-`, seed: { 'config/ext/audio': { enabled: true }, 'config/audio/desk': { type, address } } });
  const bus = new BusClient(null, { hub: `http://127.0.0.1:${hub.port}` }).connect();
  const get = (key) => bus.kv.fetch(key).catch(() => undefined);
  const state = (want) => until(async () => (await get('audio/status'))?.state === want, { ...WAIT, timeout: 20_000, what: `the desk ${want}` });
  await state('online').catch(async (err) => assert.fail(`${err.message}: ${JSON.stringify(await get('audio/status'))}`));
  return {
    bus,
    get,
    state,
    set: (key, value) => bus.kv.put(key, value),
    run: (id, arg = null) => bus.request(`audio/@command/${id}`, arg),
    reads: (key, value) => until(async () => JSON.stringify(await get(key)) === JSON.stringify(value), { ...WAIT, what: `${key} = ${JSON.stringify(value)}` }),
    refused: (promise, code) => assert.rejects(promise, (err) => err.code === code || assert.fail(`${err.code} instead of ${code}: ${err.message}`)),
    async stop() {
      bus.close();
      await hub.stop();
    },
  };
}
export const near = (got, want, by, what = '') => assert.ok(Math.abs(got - want) <= by, `${what} ${got}, not ${want}`);
