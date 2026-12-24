/**
 * The Node SDK's native Zenoh client (sdk/node/zenoh) against a real hub, over TCP and WebSocket: pub/sub, a value
 * larger than a batch (fragments), queries both ways, a large answer to a busy reader, liveliness, the KV storage and the full bus (BusClient on
 * the native session). Plus the key expression intersection its local dispatch uses.
 *
 *   HUB_BIN=dist/studio-agent node --test test/native-zenoh.test.mjs
 */
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { BusClient } from '../public/bus-client.js';
import { intersects, keyKind, matchKey } from '../public/keyexpr.js';
import { Kv } from '../public/kv.js';
import { decode, encodeJSON, JSON_ENCODING } from '../public/payload.js';
import { NativeSession } from '../sdk/node/zenoh/session.js';
import { NativeSession as Session } from '../public/zenoh-native/session.js';
import { CongestionControl, Locality } from '../public/zenoh-native/types.js';
import { until, wait } from './helpers/browser-harness.mjs';

const ROOT = fileURLToPath(new URL('..', import.meta.url));
const BIN = path.resolve(process.env.HUB_BIN ?? path.join(ROOT, 'dist', 'studio-agent'));
const td = new TextDecoder();

function freeTcpPort() {
  return new Promise((resolve, reject) => {
    const srv = net.createServer();
    srv.listen(0, '127.0.0.1', () => {
      const { port } = srv.address();
      srv.close(() => resolve(port));
    });
    srv.on('error', reject);
  });
}


async function startHub() {
  const home = await fsp.mkdtemp(path.join(os.tmpdir(), 'studio-native-'));
  const [port, zenohPort, wsPort] = [await freeTcpPort(), await freeTcpPort(), await freeTcpPort()];
  let log = '';
  const hub = spawn(BIN, [], {
    env: {
      ...process.env,
      PORT: String(port),
      ZENOH_PORT: String(zenohPort),
      ZENOH_WS_PORT: String(wsPort),
      ZENOH_REST_PORT: '0',
      ZENOH_SCOUTING: '0',
      STUDIO_MDNS: '0', STUDIO_DOMAINS: 'native,t',
      STUDIO_ROOT: ROOT,
      STUDIO_HOME: home,
      STUDIO_EXT_DIR: path.join(home, 'ext'),
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  hub.stdout.on('data', (d) => (log += d));
  hub.stderr.on('data', (d) => (log += d));
  await until(async () => (await fetch(`http://127.0.0.1:${port}/api/info`)).ok, { timeout: 15_000, what: `hub HTTP\n${log}` });
  return {
    http: `http://127.0.0.1:${port}`,
    tcp: `tcp/127.0.0.1:${zenohPort}`,
    ws: `ws/127.0.0.1:${wsPort}`,
    async stop() {
      if (hub.exitCode == null) {
        hub.kill('SIGINT');
        await Promise.race([once(hub, 'exit'), wait(10_000)]);
        if (hub.exitCode == null) hub.kill('SIGKILL');
      }
      await fsp.rm(home, { recursive: true, force: true });
    },
  };
}

/** get() as a promise of its replies: [{ key, text } | { err }]. */
function collect(session, key, opts = {}) {
  return new Promise((resolve) => {
    const out = [];
    session.get(key, {
      timeout: 2000,
      ...opts,
      handler: [
        (reply) => {
          const r = reply.result();
          out.push(typeof r.keyexpr === 'function' ? { key: String(r.keyexpr()), text: r.payload().toString(), sample: r } : { err: r.payload().toString() });
        },
        () => resolve(out),
      ],
    });
  });
}

test('a late keep-alive tick (sleep, blocked loop) renews the router lease instead of dropping the session', () => {
  const tick = (session) => Session.prototype._onTick.call(session);
  const fake = (lastTick) => {
    const now = Date.now();
    const s = { _tickMs: 2500, _lastTick: lastTick, _lastRx: now - 60_000, _lastTx: now - 60_000, _leaseMs: 10_000, _routerLeaseMs: 10_000, _w: { pos: 0 }, _streamed: true, sent: 0, lost: null };
    s._writeRaw = () => s.sent++;
    s._lost = (reason) => (s.lost = reason);
    return s;
  };
  const woke = fake(Date.now() - 60_000); // the machine slept a minute: the router was silent because nothing ran
  tick(woke);
  assert.equal(woke.lost, null);
  assert.equal(woke.sent, 1, 'pings the router at once');
  const silent = fake(Date.now() - 2500); // ticking on time but nothing heard for a minute: the router is gone
  tick(silent);
  assert.equal(silent.lost, 'the router stopped answering');
});

test('a payload is read by its encoding; what is said to be JSON and is none stays what it looks like', () => {
  const bytes = (text) => new TextEncoder().encode(text);
  // As a browser has them, and as Node does.
  for (const as of [(b) => b, (b) => Buffer.from(b)]) {
    const read = (text, encoding = JSON_ENCODING) => decode(as(typeof text === 'string' ? bytes(text) : text), encoding);
    assert.deepEqual(read('{"title":"Ó, láska 🎹","n":[1,null]}'), { title: 'Ó, láska 🎹', n: [1, null] });
    assert.deepEqual(read('\ufeff{"a":1}'), { a: 1 }, 'a byte order mark is no part of the value');
    assert.equal(read('lyrics'), 'lyrics');
    assert.equal(read('12', 'text/plain'), '12');
    assert.equal(read('12', undefined), 12);
    assert.equal(read('', JSON_ENCODING), null);
    assert.deepEqual([...read(new Uint8Array([0xff, 0x00]))], [0xff, 0x00], 'no text: the bytes');
  }
  for (const value of [null, 0, '', 'Ó 🎹', { a: [true] }]) assert.deepEqual(decode(encodeJSON(value), JSON_ENCODING), value);
});

test('each get ends at its own deadline, whatever was asked before or after it', async () => {
  const s = new Session('test', true, 65_328, 10_000);
  s._link = { write() {}, queued: () => 0, close() {} };
  const t0 = performance.now();
  const ended = [];
  const ask = (name, timeout) =>
    s.get(`t/${name}`, { timeout, handler: [(reply) => ended.push([name, reply.result().payload().toString()]), () => ended.push([name, performance.now() - t0])] });
  await ask('slow', 160);
  await ask('fast', 40);
  await ask('also slow', 160);
  await ask('answered', 80);
  s._onNetwork({ type: 0x1a, rid: 3 }); // RESPONSE_FINAL
  await ask('closed', 10_000);
  await wait(110);
  assert.deepEqual(ended.map(([name, what]) => (typeof what === 'string' ? `${name}: ${what}` : name)), ['answered', 'fast: Timeout', 'fast']);
  assert.ok(ended[2][1] >= 39 && ended[2][1] < 100, `ended after ${ended[2][1]} ms`);
  await wait(110);
  assert.deepEqual(ended.slice(3).map(([name]) => name), ['slow', 'slow', 'also slow', 'also slow']);
  await s.close(); // what is still open ends with the session
  assert.deepEqual(ended.slice(7), [['closed', 'Timeout'], ['closed', ended.at(-1)[1]]]);
  await assert.rejects(ask('late', 10), /session closed/);
});

test('key expressions intersect when they share a key, wildcards on either side', () => {
  const cases = [
    ['a/b', 'a/b', true],
    ['a/b', 'a/c', false],
    ['a/*', 'a/b', true],
    ['a/*', 'a/b/c', false],
    ['a/**', 'a', true],
    ['a/**', 'a/b/c', true],
    ['a/*/c', 'a/b/**', true],
    ['a/*/c', 'a/b/d/**', false],
    ['**/c', 'a/**', true],
    ['a/**/d', 'a/*/x', false],
    ['a/**/d', 'a/*/d', true],
    ['*', 'a/b', false],
    ['a/*', '*/b', true],
    ['**', 'x/y', true],
    // A chunk starting with "@" is verbatim: only the same chunk meets it, never "*" or "**".
    ['a/**', 'a/@s', false],
    ['**', 'a/b/@m', false],
    ['a/*', 'a/@s', false],
    ['a/*/@m', 'a/b/@m', true],
    ['a/*/@m', 'a/**', false],
    ['a/*/@m', '**/@m', true],
    ['a/@s', 'a/@s', true],
    ['a/@command/*', 'a/@command/next', true],
    ['a/@command/**', 'a/**', false],
    ['a/**/c', 'a/@x/c', false],
  ];
  for (const [a, b, want] of cases) {
    assert.equal(intersects(a, b), want, `${a} ∩ ${b}`);
    assert.equal(intersects(b, a), want, `${b} ∩ ${a}`);
  }
});

test('a pattern matches a verbatim chunk only by naming it', () => {
  for (const [pattern, key, want] of [
    ['lyrics/**', 'lyrics/index', true],
    ['lyrics/**', 'lyrics/@search', false],
    ['playout/**', 'playout/main/@meter', false],
    ['playout/*/@meter', 'playout/main/@meter', true],
    ['**', 'lyrics/@command/next', false],
    ['lyrics/@command/*', 'lyrics/@command/next', true],
    ['a/**/c', 'a/@x/c', false],
    ['a/**/@x/c', 'a/b/@x/c', true],
  ]) {
    assert.equal(matchKey(pattern, key), want, `${pattern} ~ ${key}`);
  }
});

test('a key is state unless it is a command, has a verbatim chunk or is under a bus root', async () => {
  for (const [key, kind] of [
    ['lyrics/index', 'kv'],
    ['layout/worship', 'kv'],
    ['probe/x', 'kv'],
    ['lyrics/@command/next', 'command'],
    ['lyrics/@search', 'bus'],
    ['playout/main/@meter', 'bus'],
    ['set/lyrics/index', 'bus'],
    ['event/lyrics/renamed', 'bus'],
    ['svc/studio-agent/1', 'bus'],
    ['clock/time', 'bus'],
    ['kv/lyrics/index', 'bus'],
  ]) {
    assert.equal(keyKind(key), kind, key);
  }
  // The KV client refuses what is not state, and a watch or read that is not one domain's.
  const kv = new Kv({ whenOnline: async () => {}, request: async () => ({}) });
  await assert.rejects(kv.write('playout/main/@meter', 1), TypeError);
  await assert.rejects(kv.write('set/lyrics/index', 1), TypeError);
  assert.throws(() => kv.watch('**', () => {}), TypeError);
  assert.throws(() => kv.watch('*/live', () => {}), TypeError);
  assert.throws(() => kv.watch('event/**', () => {}), TypeError);
  kv.watch('lyrics/**', () => {})();
});

test('the router and the local dispatch agree on verbatim chunks', { timeout: 60_000 }, async (t) => {
  if (!fs.existsSync(BIN)) return t.skip(`${BIN} not found; run cargo dist`);
  const hub = await startHub();
  t.after(() => hub.stop());
  const A = await NativeSession.open(hub.tcp);
  const B = await NativeSession.open(hub.tcp);
  t.after(() => Promise.all([A.close(), B.close()]));
  const patterns = ['v/**', 'v/*/@m', 'v/@s', '**/@m'];
  const keys = ['v/c', 'v/@s', 'v/b/@m', 'v/b/c'];
  const remote = new Map(patterns.map((p) => [p, []]));
  const local = new Map(patterns.map((p) => [p, []]));
  for (const p of patterns) {
    await B.declareSubscriber(p, { handler: (s) => remote.get(p).push(String(s.keyexpr())) });
    await A.declareSubscriber(p, { handler: (s) => local.get(p).push(String(s.keyexpr())) });
  }
  await wait(200);
  for (const k of keys) A.put(k, 'x');
  const want = new Map(patterns.map((p) => [p, keys.filter((k) => matchKey(p, k))]));
  await until(() => patterns.every((p) => remote.get(p).length >= want.get(p).length && local.get(p).length >= want.get(p).length), { what: 'deliveries' });
  await wait(200);
  for (const p of patterns) {
    assert.deepEqual(remote.get(p), want.get(p), `the router routes ${p}`);
    assert.deepEqual(local.get(p), want.get(p), `the local dispatch delivers ${p}`);
  }
  // A get on a wildcard never reaches a queryable on a verbatim key.
  await B.declareQueryable('v/@s', { handler: (q) => q.reply('v/@s', 'service') });
  await wait(200);
  const texts = async (key) => (await collect(A, key, { timeout: 1000 })).filter((r) => r.text !== undefined).map((r) => r.text);
  assert.deepEqual(await texts('v/**'), [], 'v/** does not reach v/@s');
  assert.deepEqual(await texts('v/@s'), ['service'], 'v/@s reaches it');
});

test('native sessions over TCP and WebSocket', { timeout: 60_000 }, async (t) => {
  if (!fs.existsSync(BIN)) return t.skip(`${BIN} not found; run cargo dist`);
  const hub = await startHub();
  t.after(() => hub.stop());

  for (const [a, b] of [
    ['tcp', 'tcp'],
    ['ws', 'tcp'],
    ['tcp', 'ws'],
  ]) {
    await t.test(`${a} → ${b}`, async () => {
      const A = await NativeSession.open(hub[a]);
      const B = await NativeSession.open(hub[b]);
      try {
        assert.equal(String(A.info().routersZid()[0]), String(B.info().routersZid()[0]), 'one router');

        // Pub/sub, including a value far larger than a batch (fragmented on both links) and a delete.
        const got = [];
        await B.declareSubscriber('t/**', { handler: (s) => got.push({ key: String(s.keyexpr()), kind: s.kind(), bytes: s.payload().toBytes() }) });
        await wait(100); // the declaration reaches the router
        const big = new Uint8Array(300_000).map((_, i) => i % 251);
        A.put('t/a', 'hello');
        A.put('t/big', big);
        A.delete('t/a');
        await until(() => got.length === 3, { what: 'three samples' });
        assert.deepEqual(got.map((s) => s.key), ['t/a', 't/big', 't/a']);
        assert.equal(td.decode(got[0].bytes), 'hello');
        assert.deepEqual(Buffer.from(got[1].bytes), Buffer.from(big));
        assert.equal(got[2].kind, 1); // SampleKind.DELETE

        // A session gets its own puts too.
        const own = [];
        await A.declareSubscriber('t/own', { handler: (s) => own.push(s.payload().toString()) });
        A.put('t/own', 'mine');
        await until(() => own.length === 1, { what: 'own sample' });

        // Except those it sends to the others only: Logic's streams, which must not come back as a new message.
        const others = [];
        await B.declareSubscriber('t/own', { handler: (s) => others.push(s.payload().toString()) });
        await wait(100);
        A.put('t/own', 'yours', { allowedDestination: Locality.REMOTE });
        A.put('t/own', 'ours');
        await until(() => others.length === 2 && own.length >= 2, { what: 'both puts' });
        assert.deepEqual(others, ['yours', 'ours']);
        assert.deepEqual(own, ['mine', 'ours']);

        // Queries: a remote queryable with payload and an error reply; a local one; nobody serving.
        await A.declareQueryable('q/echo', {
          handler: async (q) => {
            if (q.parameters() === 'fail') await q.replyErr('nope');
            else await q.reply('q/echo', `echo:${q.payload()?.toString() ?? ''}`);
            await q.finalize();
          },
        });
        await wait(100);
        assert.deepEqual((await collect(B, 'q/**', { payload: 'hi' })).map((r) => r.text), ['echo:hi']);
        assert.deepEqual((await collect(B, 'q/echo', { parameters: 'fail' })).map((r) => r.err), ['nope']);
        assert.deepEqual((await collect(A, 'q/echo', { payload: 'self' })).map((r) => r.text), ['echo:self']);
        const t0 = Date.now();
        assert.deepEqual(await collect(B, 'nobody/serves/this'), []);
        assert.ok(Date.now() - t0 < 1000, 'a get nobody serves ends at once');

        // Liveliness: history, a token going away, and a liveliness get.
        const seen = [];
        const tok = await B.liveliness().declareToken('alive/b');
        await A.liveliness().declareSubscriber('alive/**', { history: true, handler: (s) => seen.push(`${s.keyexpr()}:${s.kind()}`) });
        await until(() => seen.includes('alive/b:0'), { what: 'token history' });
        assert.deepEqual((await collect(A, 'alive/**', { timeout: 1000 })).length, 0, 'a plain get does not list tokens');
        const live = await new Promise((resolve) => {
          const keys = [];
          A.liveliness().get('alive/**', { timeout: 1000, handler: [(r) => keys.push(String(r.result().keyexpr())), () => resolve(keys)] });
        });
        assert.deepEqual(live, ['alive/b']);
        await tok.undeclare();
        await until(() => seen.includes('alive/b:1'), { what: 'token gone' });

        // The domain's storage keeps a put with its timestamp and encoding.
        A.put(`native/${a}`, JSON.stringify({ v: 1 }), { encoding: 'application/json' });
        const stored = await until(async () => (await collect(B, `native/${a}`))[0], { what: 'stored value' });
        assert.equal(stored.text, '{"v":1}');
        assert.equal(String(stored.sample.encoding()), 'application/json');
        assert.ok(stored.sample.timestamp().getNtp64() > 0n);
      } finally {
        await A.close();
        await B.close();
      }
      assert.ok(A.isClosed && B.isClosed);
    });
  }
});

test('a reader that is busy while a large answer arrives gets all of it, and the answers after it', { timeout: 60_000 }, async (t) => {
  if (!fs.existsSync(BIN)) return t.skip(`${BIN} not found; run cargo dist`);
  const hub = await startHub();
  t.after(() => hub.stop());
  const KEYS = 200;
  const text = 'x'.repeat(100_000); // more than a batch (64 KiB): every reply is sent in fragments
  const writer = await NativeSession.open(hub.tcp);
  t.after(() => writer.close());
  for (let i = 0; i < KEYS; i++) await writer.put(`native/big/${i}`, text, { congestionControl: CongestionControl.BLOCK });
  await until(async () => (await collect(writer, 'native/big/*')).length === KEYS, { what: 'all stored' });

  for (const link of ['tcp', 'ws']) {
    const reader = await NativeSession.open(hub[link]);
    try {
      // From the first reply this process reads nothing for a while: the 20 MB are more than the sockets' buffers and
      // the router's queue hold, so the router has to wait.
      let replies = 0;
      await new Promise((resolve) => {
        const onReply = (reply) => {
          if (typeof reply.result().keyexpr !== 'function') return;
          if (replies++ > 0) return;
          const end = Date.now() + 400;
          while (Date.now() < end);
        };
        reader.get('native/big/*', { timeout: 5000, handler: [onReply, resolve] });
      });
      assert.equal(replies, KEYS, `${link}: every value of the large answer`);
      assert.equal((await collect(reader, 'native/big/1')).length, 1, `${link}: the next answer`);
    } finally {
      await reader.close();
    }
  }
});

test('the full bus on native sessions: publish, request, serve, tokens and KV between TCP and WebSocket clients', { timeout: 60_000 }, async (t) => {
  if (!fs.existsSync(BIN)) return t.skip(`${BIN} not found; run cargo dist`);
  const hub = await startHub();
  const client = (link, name) => new BusClient(hub[link], { hub: hub.http, name, service: { name }, openSession: () => NativeSession.open(hub[link]) }).connect();
  const a = client('tcp', 'native-a');
  const b = client('ws', 'native-b');
  t.after(async () => {
    a.close();
    b.close();
    await hub.stop();
  });
  await until(() => a.status === 'online' && b.status === 'online', { what: 'both online' });

  const heard = [];
  b.subscribe('n/**', (data, key) => heard.push([key, data]));
  // (subscribe() has no ready signal: publish until the declaration has reached the router)
  const publishUntilHeard = (key, data) =>
    until(
      async () => {
        a.publish(key, data);
        await wait(50);
        return heard.find(([k]) => k === key);
      },
      { what: `${key} heard` },
    );
  assert.deepEqual(await publishUntilHeard('n/x', { n: 1 }), ['n/x', { n: 1 }]);

  const stop = b.serve('n/add', ({ x, y }) => x + y);
  await stop.ready;
  assert.equal(await a.request('n/add', { x: 2, y: 3 }), 5);
  assert.equal(await a.request('clock/time', null).then((v) => typeof v.t), 'number');
  await assert.rejects(a.request('n/none', null, { timeout: 1000 }), (err) => err.code === 'offline');

  const events = [];
  const watch = a.alive('presence/native/**', (key, alive) => events.push(`${key}:${alive}`));
  await watch.ready;
  const tok = b.token('presence/native/b');
  await until(() => events.includes('presence/native/b:true'), { what: 'token seen' });
  tok();
  await until(() => events.includes('presence/native/b:false'), { what: 'token gone' });

  // KV: a watch on one client follows the owner's writes (b owns native/**), and the other client changes a key
  // with a set request that the owner answers.
  const values = [];
  const unwatch = a.kv.watch('native/**', (key, value) => values.push([key, value]));
  await unwatch.ready;
  const owner = b.serve('set/native/**', async (value, key) => {
    const { revision } = await b.kv.write(key.slice('set/'.length), value * 10);
    return { ok: true, value: value * 10, revision };
  });
  await owner.ready;
  await b.kv.write('native/k', 1);
  await until(() => values.some(([k, v]) => k === 'native/k' && v === 1), { what: 'watched write' });
  assert.equal((await a.kv.put('native/k', 2)).value, 20);
  await until(() => values.some(([k, v]) => k === 'native/k' && v === 20), { what: 'watched set' });
  assert.equal(await a.kv.fetch('native/k'), 20);
  owner();
  unwatch();

  // A dropped session reconnects and declares everything again.
  b.session.close();
  await until(() => b.status === 'online' && b.session && !b.session.isClosed, { what: 'reconnect' });
  assert.deepEqual(await publishUntilHeard('n/after', 1), ['n/after', 1]);
});
