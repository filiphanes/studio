/** A hub with the audio extension on a simulated desk: the few helpers the driver tests share. Every address is 127.0.0.1. */
import assert from 'node:assert/strict';
import { BusClient } from '../../../public/bus-client.js';
import { startHub, until } from '../../../test/helpers/browser-harness.mjs';

export const WAIT = { timeout: 10_000, interval: 25 };

/** The records of a hub whose Audio has these desks, `{ <id>: { type, address, name? } }`, in this order. */
export const deskSeed = (desks) => ({ 'config/ext/audio': { enabled: true }, ...Object.fromEntries(Object.entries(desks).map(([id, desk], order) => [`channel/audio/${id}`, { name: id, order, ...desk }])) });

/**
 * A hub with one desk, whose id is `desk`, connected. An answered set is on the desk, but the KV's storage may answer a `get` before
 * it has stored what was just written: what a set changed is awaited with `reads` or `nears`.
 */
export async function startAudio(type, address, seed = {}) {
  const hub = await startHub({ prefix: `studio-audio-${type}-`, seed: { ...deskSeed({ desk: { type, address } }), ...seed } });
  const bus = new BusClient(null, { hub: `http://127.0.0.1:${hub.port}` }).connect();
  const get = (key) => bus.kv.fetch(key).catch(() => undefined);
  const state = (want, id = 'desk') => until(async () => (await get(`audio/${id}/status`))?.state === want, { ...WAIT, timeout: 20_000, what: `${id} ${want}` });
  await state('online').catch(async (err) => assert.fail(`${err.message}: ${JSON.stringify(await get('audio/desk/status'))}`));
  return {
    bus,
    get,
    state,
    set: (key, value) => bus.kv.put(key, value),
    run: (id, arg = null) => bus.request(`audio/@command/${id}`, arg),
    reads: (key, value) => until(async () => JSON.stringify(await get(key)) === JSON.stringify(value), { ...WAIT, what: `${key} = ${JSON.stringify(value)}` }),
    nears: (key, want, by) => until(async () => Math.abs((await get(key)) - want) <= by, { ...WAIT, what: `${key} near ${want}` }),
    refused: (promise, code) => assert.rejects(promise, (err) => err.code === code || assert.fail(`${err.code} instead of ${code}: ${err.message}`)),
    async stop() {
      bus.close();
      await hub.stop();
    },
  };
}
export const near = (got, want, by, what = '') => assert.ok(Math.abs(got - want) <= by, `${what} ${got}, not ${want}`);
