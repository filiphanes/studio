/**
 * The Logic backend (ext/logic/backend.js on the backend's native Zenoh session): rules follow stored values and
 * streams, act once on a condition, run commands, write fields of records and report refusals; parameter links
 * (public/link-rule.js linkRule) are rules like any other. Runs a real hub in a scratch home; no browser.
 */
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { BusClient } from '@studio/bus';
import { followKey } from '@studio/keyexpr';
import { linkRule } from '@studio/link-rule';
import { exited, freePort, until, wait } from '../../../test/helpers/browser-harness.mjs';
import { standIn } from '../../../test/helpers/owner.mjs';

const ROOT = fileURLToPath(new URL('../../..', import.meta.url));
const BIN = path.resolve(process.env.HUB_BIN ?? path.join(ROOT, 'dist', 'studio-agent'));

async function startHub(home) {
  const port = await freePort();
  let log = '';
  const hub = spawn(BIN, [], {
    env: {
      ...process.env,
      PORT: String(port),
      ZENOH_PORT: '0',
      ZENOH_WS_PORT: '0',
      ZENOH_REST_PORT: '0',
      ZENOH_SCOUTING: '0',
      STUDIO_MDNS: '0', STUDIO_DOMAINS: 'probe',
      STUDIO_ROOT: ROOT,
      STUDIO_HOME: home,
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  hub.stdout.on('data', (d) => (log += String(d)));
  hub.stderr.on('data', (d) => (log += String(d)));
  try {
    await until(async () => (await fetch(`http://127.0.0.1:${port}/api/info`)).ok, { what: 'hub HTTP' });
  } catch (err) {
    hub.kill('SIGINT'); // its backends would outlive a killed agent
    await exited(hub);
    if (hub.exitCode == null) hub.kill('SIGKILL');
    throw new Error(`${err.message}\n${log}`);
  }
  return {
    port,
    logs: () => log,
    async stop() {
      if (hub.exitCode == null) {
        hub.kill('SIGINT');
        await exited(hub);
        if (hub.exitCode == null) hub.kill('SIGKILL');
      }
    },
  };
}

const status = (bus) => bus.request('logic/@status', null, { timeout: 2000 });
const ruleStatus = async (bus, id) => (await status(bus)).rules[id];

/** A hub with Logic running; `restart()` stops it and starts it again on the same home. */
async function hubWithLogic(t) {
  const home = await fs.mkdtemp(path.join(os.tmpdir(), 'studio-logic-'));
  let hub;
  let bus;
  const stop = async () => {
    bus?.close();
    await hub?.stop();
  };
  const start = async () => {
    hub = await startHub(home);
    bus = new BusClient(null, { hub: `http://127.0.0.1:${hub.port}` });
    await bus.connect();
    await standIn(bus, 'probe').ready;
    await until(async () => (await bus.kv.fetch(`ext/logic/${bus.server.name}`))?.status === 'running', { what: `logic backend\n${hub.logs()}` });
    return { hub, bus };
  };
  t.after(async () => {
    await stop();
    await fs.rm(home, { recursive: true, force: true });
  });
  return { ...(await start()), restart: async () => (await stop(), start()) };
}

/** Put a rule and wait until the engine has it in this version. */
async function put(bus, id, rule) {
  await bus.kv.put(`logic/rule/${id}`, { name: id, enabled: true, in: {}, ...rule });
  await until(async () => (await ruleStatus(bus, id))?.enabled === (rule.enabled ?? true), { what: `rule ${id} loaded` });
}
const holds = (bus, key, value) => until(async () => JSON.stringify(await bus.kv.fetch(key)) === JSON.stringify(value), { what: `${key} = ${JSON.stringify(value)}` });

test('logic: targets follow their sources, converted, while the conditions hold', { timeout: 60_000 }, async (t) => {
  const { hub, bus } = await hubWithLogic(t);
  const house = { in: { fader: 'probe/fader' }, then: [{ to: 'probe/house', from: 'fader', scale: { in: [0, 1], out: [0, 200] } }] };

  await put(bus, 'house', house);
  assert.equal((await ruleStatus(bus, 'house')).ready, false, 'a source without a value keeps the rule waiting');
  assert.equal(await bus.kv.fetch('probe/house'), undefined);
  await bus.kv.put('probe/fader', 0.5);
  await holds(bus, 'probe/house', 100);

  // test and a dry run write nothing.
  assert.deepEqual(await bus.request('logic/@command/test', { id: 'house' }, { timeout: 5000 }), { ok: true, met: true, outputs: [{ to: 'probe/house', value: 100 }] });
  assert.deepEqual(await bus.request('logic/@eval/house', { fader: 1 }, { timeout: 5000 }), { met: true, outputs: [{ to: 'probe/house', value: 200 }] });
  assert.deepEqual((await bus.request('logic/@eval/house', { 'probe/fader': 0 }, { timeout: 5000 })).outputs, [{ to: 'probe/house', value: 0 }]);
  assert.equal(await bus.kv.fetch('probe/house'), 100);

  // A new version replaces the old one; a disabled rule does not react, but runs by hand.
  await bus.kv.put('logic/rule/house', { name: 'house', enabled: true, ...house, then: [{ to: 'probe/house', formula: 'fader * 10' }] });
  await holds(bus, 'probe/house', 5);
  await put(bus, 'house', { ...house, enabled: false });
  await bus.kv.put('probe/fader', 0.25);
  await wait(200);
  assert.equal(await bus.kv.fetch('probe/house'), 5);
  assert.deepEqual((await bus.request('logic/@command/run', { id: 'house' }, { timeout: 5000 })).outputs, [{ to: 'probe/house', value: 50 }]);
  await holds(bus, 'probe/house', 50);

  // With a condition: it writes when the condition starts to hold, also over a value an operator set meanwhile.
  await bus.kv.put('probe/live', false);
  await put(bus, 'gate', { in: { live: 'probe/live' }, when: { all: [{ value: 'live', is: '=', to: true }] }, then: [{ to: 'probe/lamp', value: 1 }] });
  await wait(150);
  assert.equal(await bus.kv.fetch('probe/lamp'), undefined);
  await bus.kv.put('probe/live', true);
  await holds(bus, 'probe/lamp', 1);
  await bus.kv.put('probe/live', false);
  await bus.kv.put('probe/lamp', 0);
  await wait(150);
  assert.equal(await bus.kv.fetch('probe/lamp'), 0, 'nothing is written while the condition does not hold');
  await bus.kv.put('probe/live', true);
  await holds(bus, 'probe/lamp', 1);

  // A stream with a value while there is none, to a stream: published on change, and served to a get.
  await put(bus, 'stream', { in: { v: ['probe/@in', 0] }, then: [{ to: 'probe/@out', formula: 'v * 2' }] });
  await until(async () => (await bus.request('probe/@out', null, { timeout: 2000 }).catch(() => null)) === 0, { what: 'the default was published' });
  bus.publish('probe/@in', 21);
  await until(async () => (await bus.request('probe/@out', null, { timeout: 2000 })) === 42, { what: 'stream target' });

  // Chained rules settle in one go, and one rule's trouble is its own.
  await put(bus, 'first', { in: { v: 'probe/batch' }, then: [{ to: 'probe/first', formula: 'v + 10' }] });
  await put(bus, 'second', { in: { v: 'probe/first' }, then: [{ to: 'probe/second', formula: 'v * 2' }] });
  await bus.kv.put('probe/batch', 1);
  await holds(bus, 'probe/second', 22);

  assert.doesNotMatch(hub.logs(), /activation failed/);
});

test('logic: a rule that acts once fires on the change, never on a start or an edit', { timeout: 90_000 }, async (t) => {
  let { bus, restart } = await hubWithLogic(t);
  let calls = [];
  const serve = () => bus.serve('probe/@command/go', async (arg) => (calls.push(arg), { ok: true })).ready;
  await serve();

  await bus.kv.put('probe/verse', { index: 3 });
  const rule = {
    once: true,
    in: { verse: 'probe/verse#index' },
    when: { all: [{ value: 'verse', is: '=', to: 3 }] },
    then: [{ to: 'probe/@command/go', value: { layer: 1 } }, { to: 'probe/@command/go#title', text: 'Verse {verse}' }, { to: 'probe/seen', from: 'verse' }],
  };
  await put(bus, 'cue', rule);
  await wait(300);
  assert.deepEqual(calls, [], 'the condition already held when the rule was loaded');
  assert.equal((await ruleStatus(bus, 'cue')).met, true);

  const verse = (index) => bus.kv.put('probe/verse', { index });
  await verse(4);
  await until(async () => (await ruleStatus(bus, 'cue')).met === false, { what: 'the condition ended' });
  await verse(3);
  await until(() => calls.length === 1, { what: 'the command ran' });
  assert.deepEqual(calls, [{ layer: 1, title: 'Verse 3' }], 'one call with every field');
  await holds(bus, 'probe/seen', 3);
  await bus.kv.put('probe/verse', { index: 3, other: 1 });
  await wait(200);
  assert.equal(calls.length, 1, 'still true is not true again');

  // The same value is written again each time: an operator may have changed the target since.
  await bus.kv.put('probe/seen', 0);
  await verse(1);
  await until(async () => (await ruleStatus(bus, 'cue')).met === false, { what: 'the condition ended again' });
  await verse(3);
  await holds(bus, 'probe/seen', 3);
  assert.equal(calls.length, 2);

  // An edit does not fire it, and neither does a restart of the whole hub.
  await put(bus, 'cue', { ...rule, then: rule.then.slice(0, 2) });
  await wait(300);
  assert.equal(calls.length, 2);
  calls = [];
  ({ bus } = await restart());
  await serve();
  await until(async () => (await ruleStatus(bus, 'cue'))?.met === true, { what: 'the rule is back, its condition holds' });
  await wait(500);
  assert.deepEqual(calls, []);

  // Without conditions every change counts: the first message of a stream too, a stored key's first value not.
  await put(bus, 'button', { once: true, in: { b: 'probe/@button' }, then: [{ to: 'probe/@command/go', value: 'button' }] });
  await put(bus, 'stored', { once: true, in: { s: 'probe/later' }, then: [{ to: 'probe/@command/go', value: 'stored' }] });
  await wait(300);
  bus.publish('probe/@button', 1);
  await until(() => calls.length === 1, { what: 'the first message' });
  await bus.kv.put('probe/later', 1);
  await until(async () => (await ruleStatus(bus, 'stored')).ready, { what: 'the stored value arrived' });
  await wait(200);
  assert.deepEqual(calls, ['button']);
  await bus.kv.put('probe/later', 2);
  await until(() => calls.length === 2, { what: 'its next value' });

  // Every message on a stream is one: the same value again, and a press whose release comes right behind it.
  calls = [];
  bus.publish('probe/@button', 1);
  bus.publish('probe/@button', 1);
  await until(() => calls.length === 2, { what: 'the same message twice' });
  await put(bus, 'pad', { once: true, in: { pad: 'probe/@pad' }, when: { all: [{ formula: 'pad > 0' }] }, then: [{ to: 'probe/@command/go', value: 'pad' }] });
  bus.publish('probe/@pad', 127);
  bus.publish('probe/@pad', 0);
  await until(() => calls.length === 3, { what: 'the press' });

  // A stream one rule publishes reaches the next rule once, not again as its own echo.
  await put(bus, 'relay', { once: true, in: { b: 'probe/@relay' }, then: [{ to: 'probe/@relayed', from: 'b' }] });
  await put(bus, 'relayed', { once: true, in: { b: 'probe/@relayed' }, then: [{ to: 'probe/@command/go', value: 'relayed' }] });
  bus.publish('probe/@relay', 1);
  await until(() => calls.length === 4, { what: 'the relayed message' });
  await wait(300);
  assert.deepEqual(calls, ['button', 'button', 'pad', 'relayed']);
});

test('logic: fields, parameter links, refusals, unfinished and old rules', { timeout: 60_000 }, async (t) => {
  const { hub, bus } = await hubWithLogic(t);
  const errors = [];
  bus.subscribe('event/logic/error', (e) => errors.push(e.data));

  // A field of a record: the rest of the record is left alone, whoever changes it.
  await bus.kv.put('probe/rec', { gate: { open: -40, close: -50 }, label: 'Host' });
  await bus.kv.put('probe/src', { level: { db: -12 } });
  await bus.kv.put('logic/rule/open', linkRule('probe/rec#gate.open', 'probe/src#level.db'));
  await holds(bus, 'probe/rec', { gate: { open: -12, close: -50 }, label: 'Host' });
  await bus.kv.put('probe/rec', { gate: { open: -12, close: -50 }, label: 'Guest' });
  await bus.kv.put('probe/src', { level: { db: -6 } });
  await holds(bus, 'probe/rec', { gate: { open: -6, close: -50 }, label: 'Guest' });
  await bus.kv.put('probe/src', { level: {} });
  await wait(150);
  assert.equal((await bus.kv.fetch('probe/rec')).gate.open, -6, 'a missing source field writes nothing');

  // A document has no owner to merge for it.
  await bus.kv.put('timer/logic-test', { name: 'Test', ms: 1 });
  await bus.kv.put('probe/ms', 5000);
  await put(bus, 'timer', { in: { ms: 'probe/ms' }, then: [{ to: 'timer/logic-test#ms', from: 'ms' }] });
  await holds(bus, 'timer/logic-test', { name: 'Test', ms: 5000 });

  // What the owner refuses is the rule's error.
  await put(bus, 'refused', { in: { ms: 'probe/ms' }, then: [{ to: 'logic/rule/nobody', from: 'ms' }] });
  await until(async () => /logic\/rule\/nobody/.test((await ruleStatus(bus, 'refused')).lastError ?? ''), { what: 'the refusal in the status' });
  await until(() => errors.some((e) => e?.rule === 'refused' && e.kind === 'run'), { what: 'the refusal as an event' });

  // An unfinished rule is stored and says what is missing; enabled, it is an error, and its old version is stopped.
  await bus.kv.put('logic/rule/draft', { name: 'Draft', enabled: false, in: {}, then: [{ to: 'probe/x' }] });
  await until(async () => (await ruleStatus(bus, 'draft'))?.errorKind === 'draft', { what: 'the draft' });
  await assert.rejects(bus.request('logic/@command/run', { id: 'draft' }, { timeout: 5000 }), /then\.0/);
  assert.ok(!errors.some((e) => e?.rule === 'draft'));
  await put(bus, 'ms', { in: { ms: 'probe/ms' }, then: [{ to: 'probe/ms2', from: 'ms' }] });
  await holds(bus, 'probe/ms2', 5000);
  await bus.kv.put('logic/rule/ms', { name: 'ms', enabled: true, in: { ms: 'probe/ms' }, then: [{ to: 'probe/ms2', formula: 'ms * (' }] });
  await until(async () => (await ruleStatus(bus, 'ms'))?.errorKind === 'rule', { what: 'the broken rule' });
  await until(() => errors.some((e) => e?.rule === 'ms'), { what: 'its event' });
  await bus.kv.put('probe/ms', 6000);
  await holds(bus, 'timer/logic-test', { name: 'Test', ms: 6000 });
  assert.equal(await bus.kv.fetch('probe/ms2'), 5000);

  // Records from when rules were JavaScript: kept and reported, never run; a link is generated again.
  await bus.kv.put('logic/rule/old', { name: 'Old', enabled: true, in: { a: 'probe/ms' }, out: { o: 'probe/old' }, code: 'out.o = inp.a;' });
  await until(async () => (await ruleStatus(bus, 'old'))?.errorKind === 'format', { what: 'old format reported' });
  await bus.kv.put('logic/rule/old-link', { name: 'Old link', enabled: true, in: {}, out: {}, code: 'x', link: { target: 'probe/copy', source: 'probe/ms' } });
  await holds(bus, 'probe/copy', 6000);
  assert.deepEqual((await bus.kv.fetch('logic/rule/old-link')).then, [{ to: 'probe/copy', from: 'src' }]);
  assert.equal(await bus.kv.fetch('probe/old'), undefined);
  assert.equal((await bus.kv.fetch('logic/rule/old')).code, 'out.o = inp.a;');
  assert.doesNotMatch(hub.logs(), /activation failed/);
});

test('logic: logic.cleanup prunes generated links to a deleted or absent record and leaves other rules', { timeout: 60_000 }, async (t) => {
  const { bus } = await hubWithLogic(t);
  await until(async () => (await bus.kv.fetch('catalog/dmx').catch(() => null))?.manifest?.contributes?.['logic.cleanup'], { what: 'the dmx cleanup contribution in the catalog' });
  await bus.kv.put('probe/fader', 0.5);
  // A generated link whose effect is already gone is pruned; a hand-written rule to the same address stays.
  await bus.kv.put('logic/rule/gone', linkRule('dmx/effect/404/@follow/size', 'probe/fader'));
  await bus.kv.put('logic/rule/manual', { name: 'manual', enabled: false, in: {}, then: [{ to: 'dmx/effect/404/@follow/size', from: 'src' }] });
  await until(async () => (await bus.kv.fetch('logic/rule/gone')) === undefined, { what: 'the orphan link pruned' });
  await wait(200);
  assert.ok(await bus.kv.fetch('logic/rule/manual'), 'a hand-written rule is not a generated link');

  // One whose effect exists stays until the effect is deleted.
  await bus.kv.store('dmx/effect/9', { name: 'Effect', tempo: false, speedHz: 1, rows: [] });
  await bus.kv.put('logic/rule/kept', linkRule('dmx/effect/9/@follow/size', 'probe/fader'));
  await wait(400);
  assert.ok(await bus.kv.fetch('logic/rule/kept'), 'the link stays while its effect exists');
  await bus.kv.store('dmx/effect/9', undefined);
  await until(async () => (await bus.kv.fetch('logic/rule/kept')) === undefined, { what: 'the link gone with its effect' });
  assert.ok(await bus.kv.fetch('logic/rule/manual'));
});

test('logic: a followed field gets the newest value 44 times a second at most, is asked for, and is given back', { timeout: 60_000 }, async (t) => {
  const { bus } = await hubWithLogic(t);
  const to = followKey('probe/lamp', 'size');
  const seen = [];
  bus.subscribe('probe/*/@follow/**', (value, key) => seen.push({ key, value, at: performance.now() }));
  await bus.kv.put('probe/fader', 0.5);
  await put(bus, 'link', linkRule(to, 'probe/fader'));
  await until(() => seen.some((m) => m.value === 0.5), { what: 'the first value' });
  assert.equal(seen[0].key, to);
  assert.equal(await bus.request(to, null, { timeout: 2000 }), 0.5, 'whoever starts later asks for it');

  await wait(1200);
  assert.equal(seen.length, 2, 'said once more, as a message may be lost');
  seen.length = 0;
  // Faster than the frames of DMX, and slower than what stops a rule as a loop.
  for (let i = 1; i <= 80; i++) {
    bus.kv.put('probe/fader', i / 100, { latest: true });
    await wait(11);
  }
  await until(() => seen.at(-1)?.value === 0.8, { what: 'the last value' });
  const [first, last] = [seen[0].at, seen.at(-1).at];
  assert.ok(seen.length <= ((last - first) / 1000) * 44 + 3, `${seen.length} messages in ${Math.round(last - first)} ms`);
  assert.ok(seen.length > 15);

  seen.length = 0;
  await bus.kv.delete('logic/rule/link');
  await until(() => seen.length && seen.at(-1).value === null, { what: 'given back' });
  await assert.rejects(bus.request(to, null, { timeout: 1000 }), 'nobody answers for it');
});
