/**
 * What a starting Rundown takes a list from: KV, which every station and standby shares, and its file only when KV
 * has no such list and has not deleted it since. A file on this machine may be older (a standby's copy, a crash before
 * the last write).
 *
 *   HUB_BIN=dist/studio-agent node --test ext/rundown/test/rundown-restore.test.mjs
 */
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { BusClient } from '../../../public/bus-client.js';
import { parseRundown, serializeRundown } from '../../../public/rundown-format.js';
import { freePort, until, wait } from '../../../test/helpers/browser-harness.mjs';
import { writeState } from '../../../test/helpers/state.mjs';
import { readRundown, split } from '../store.js';

const ROOT = fileURLToPath(new URL('../../..', import.meta.url));
const BIN = path.resolve(process.env.HUB_BIN ?? path.join(ROOT, 'dist', 'studio-agent'));

const cue = (id, title) => ({ id, title, actions: [{ op: 'put', key: `probe/@fire/${id}`, value: 1 }] });
const OLD = { id: 'show', name: 'Old name', items: [cue('c-1', 'Old title'), cue('c-gone', 'Removed since')] };
const NEW = { id: 'show', name: 'New name', items: [cue('c-1', 'New title'), cue('c-added', 'Added since')] };
const brief = (rec) => rec && { name: rec.name, cues: rec.items.map((c) => `${c.id}:${c.title}`) };

/** A hub with the Rundown alone; `files` (id → record) are its rundown files, `state` its saved KV. */
async function startHub(t, name, { files = {}, state = {}, env = {} } = {}) {
  const home = await fsp.mkdtemp(path.join(os.tmpdir(), `studio-restore-${name}-`));
  const dir = path.join(home, 'files', 'rundown');
  await fsp.mkdir(dir, { recursive: true });
  for (const [id, rec] of Object.entries(files)) await fsp.writeFile(path.join(dir, `${id}.rundown.json`), serializeRundown(rec));
  await writeState(home, { [`config/agent/${name}`]: { launch: ['rundown'] }, ...state });
  const port = await freePort();
  let log = '';
  const proc = spawn(BIN, [], {
    env: { ...process.env, PORT: String(port), ZENOH_PORT: '0', ZENOH_WS_PORT: '0', ZENOH_REST_PORT: '0', ZENOH_SCOUTING: '0', STUDIO_MDNS: '0', STUDIO_ROOT: ROOT, STUDIO_HOME: home, STUDIO_WATCH_MS: '0', STUDIO_NAME: name, ...env },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  proc.stdout.on('data', (d) => (log += d));
  proc.stderr.on('data', (d) => (log += d));
  const stop = async () => {
    if (proc.exitCode != null) return;
    proc.kill('SIGINT'); // its backend would outlive a killed agent
    await Promise.race([once(proc, 'exit'), wait(10_000)]);
    if (proc.exitCode == null) proc.kill('SIGKILL');
  };
  t.after(async () => {
    await stop();
    await fsp.rm(home, { recursive: true, force: true });
  });
  const base = `http://127.0.0.1:${port}`;
  await until(async () => (await fetch(`${base}/api/info`)).ok, { what: `hub ${name}`, timeout: 20_000 }).catch((err) => {
    throw new Error(`${err.message}\n${log}`);
  });
  const info = await (await fetch(`${base}/api/info`)).json();
  const bus = new BusClient(null, { hub: base }).connect();
  t.after(() => bus.close());
  return {
    bus,
    info,
    stop,
    log: () => log.replace(/\x1b\[[0-9;]*m/g, ''),
    list: async (id = 'show') => brief(await readRundown(bus.kv, id)),
    file: async (id = 'show', suffix = '') => brief(parseRundown(await fsp.readFile(path.join(dir, `${id}.rundown.json${suffix}`), 'utf8').catch(() => ''))),
    ready: () => until(() => /rundown engine ready/.test(log), { what: `${name}'s rundown engine\n${log}`, timeout: 20_000 }),
  };
}

test('a restart keeps the edits KV holds over an older file, and the older file beside the new one', { timeout: 60_000 }, async (t) => {
  const same = { id: 'same', name: 'Same', items: [cue('c-1', 'One')] };
  const hub = await startHub(t, 'restart', {
    files: { show: OLD, same, fresh: { id: 'fresh', name: 'Only a file', items: [cue('c-f', 'F')] } },
    state: Object.fromEntries([...split(NEW), ...split(same)]),
  });
  await hub.ready();
  assert.deepEqual(await hub.list(), brief(NEW));
  await until(async () => (await hub.file())?.name === 'New name', { what: 'the file following KV' });
  assert.deepEqual(await hub.file(), brief(NEW));
  assert.deepEqual(await hub.file('show', '.bak'), brief(OLD), 'what the file held is not lost');
  assert.deepEqual(await hub.list('fresh'), { name: 'Only a file', cues: ['c-f:F'] }, 'a file KV has no list for is loaded');
  assert.equal(await hub.file('same', '.bak'), null, 'a file that agrees with KV is left alone');
});

test('a file older than the deletion of its list does not bring it back; a newer one does', { timeout: 60_000 }, async (t) => {
  const rec = (id) => ({ id, name: id, items: [cue('c-1', 'One')] });
  const hub = await startHub(t, 'deleted', {
    files: { gone: rec('gone'), again: rec('again') },
    state: { 'rundown/deleted/gone': Date.now() + 60_000, 'rundown/deleted/again': Date.now() - 60_000 },
  });
  await hub.ready();
  assert.equal(await hub.list('gone'), undefined);
  await until(async () => (await hub.file('gone')) == null, { what: 'the old file set aside' });
  assert.deepEqual(await hub.file('gone', '.bak'), brief(rec('gone')), 'what it held is not lost');
  assert.deepEqual(await hub.list('again'), brief(rec('again')));
  await until(async () => (await hub.bus.kv.fetch('rundown/deleted/again')) == null, { what: 'the deletion forgotten' });
  // Made again under its id, a list is a list again.
  await hub.bus.kv.put('rundown/list/gone', { name: 'Back' });
  await until(async () => (await hub.bus.kv.fetch('rundown/deleted/gone')) == null, { what: 'the deletion forgotten' });
  await hub.bus.kv.delete('rundown/list/gone');
  assert.ok(Math.abs((await hub.bus.kv.fetch('rundown/deleted/gone')) - hub.bus.now()) < 2000, 'a deletion is remembered with its time');
});

test('a standby that takes over with an older copy of the file keeps the edits made on the leader', { timeout: 60_000 }, async (t) => {
  const env = { STUDIO_NAMESPACE: `restore-${process.pid}` };
  const dropped = { id: 'dropped', name: 'Dropped', items: [cue('c-1', 'As on the leader')] };
  const a = await startHub(t, 'lead', { files: { show: OLD, dropped }, env: { ...env, STUDIO_RANK: '10' } });
  await a.ready();
  const b = await startHub(t, 'standby', { files: { show: OLD, dropped: { ...dropped, name: 'Dropped, an older version' } }, env: { ...env, STUDIO_RANK: '20', ZENOH_CONNECT: `tcp/127.0.0.1:${a.info.zenoh.port}` } });
  await until(() => /standing by/.test(b.log()), { what: `the standby\n${b.log()}`, timeout: 20_000 });
  assert.deepEqual(await a.list(), brief(OLD));

  await a.bus.kv.put('rundown/list/show', { name: 'New name' });
  await a.bus.kv.put('rundown/list/show/cues/c-1', { title: 'New title' }, { merge: true });
  await a.bus.kv.delete('rundown/list/show/cues/c-gone');
  const { id, ...added } = cue('c-added', 'Added since');
  await a.bus.kv.put(`rundown/list/show/cues/${id}`, { ...added, order: 2 });
  await a.bus.kv.delete('rundown/list/dropped');
  await until(async () => JSON.stringify(await b.list()) === JSON.stringify(brief(NEW)), { what: "the edits in the standby's replica" });
  await wait(2500); // the replicas align every second

  await a.stop();
  await b.ready();
  await wait(1000); // what it writes at start has landed
  assert.deepEqual(await b.list(), brief(NEW));
  assert.equal(await b.list('dropped'), undefined, 'a list deleted on the leader stays deleted');
  await until(async () => JSON.stringify(await b.file()) === JSON.stringify(brief(NEW)), { what: "the standby's file following KV" });
});
