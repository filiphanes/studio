/**
 * The Node SDK's native Zenoh client (sdk/node/zenoh) against a real hub, over TCP and UDP: pub/sub, a value
 * larger than a batch (fragments), queries both ways, liveliness, the KV storage and the full bus (BusClient on
 * the native session). Plus the key expression intersection its local dispatch uses.
 *
 *   HUB_BIN=dist/studio-hub node --test test/native-zenoh.test.mjs
 */
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import dgram from 'node:dgram';
import { once } from 'node:events';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { BusClient } from '../public/bus-client.js';
import { intersects } from '../public/keyexpr.js';
import { NativeSession } from '../sdk/node/zenoh/session.js';
import { NativeSession as Session } from '../public/zenoh-native/session.js';
import { until, wait } from './helpers/browser-harness.mjs';

const ROOT = fileURLToPath(new URL('..', import.meta.url));
const BIN = path.resolve(process.env.HUB_BIN ?? path.join(ROOT, 'dist', 'studio-hub'));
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

function freeUdpPort() {
  return new Promise((resolve, reject) => {
    const sock = dgram.createSocket('udp4');
    sock.on('error', reject);
    sock.bind(0, '127.0.0.1', () => {
      const { port } = sock.address();
      sock.close(() => resolve(port));
    });
  });
}


async function startHub() {
  const home = await fsp.mkdtemp(path.join(os.tmpdir(), 'studio-native-'));
  const [port, zenohPort, udpPort, wsPort] = [await freeTcpPort(), await freeTcpPort(), await freeUdpPort(), await freeTcpPort()];
  let log = '';
  const hub = spawn(BIN, [], {
    env: {
      ...process.env,
      PORT: String(port),
      ZENOH_PORT: String(zenohPort),
      ZENOH_UDP_PORT: String(udpPort),
      ZENOH_WS_PORT: String(wsPort),
      ZENOH_REST_PORT: '0',
      ZENOH_SCOUTING: '0',
      STUDIO_MDNS: '0',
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
    udp: `udp/127.0.0.1:${udpPort}`,
    ws: `ws/127.0.0.1:${wsPort}`,
    async stop() {
      if (hub.exitCode == null) {
        hub.kill('SIGINT');
        await Promise.race([once(hub, 'exit'), wait(3000)]);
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
  ];
  for (const [a, b, want] of cases) {
    assert.equal(intersects(a, b), want, `${a} ∩ ${b}`);
    assert.equal(intersects(b, a), want, `${b} ∩ ${a}`);
  }
});

test('native sessions over TCP, UDP and WebSocket', { timeout: 60_000 }, async (t) => {
  if (!fs.existsSync(BIN)) return t.skip(`${BIN} not found; run cargo dist`);
  const hub = await startHub();
  t.after(() => hub.stop());

  for (const [a, b] of [
    ['tcp', 'udp'],
    ['udp', 'tcp'],
    ['ws', 'tcp'],
    ['udp', 'ws'],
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
        // UDP has no flow control: a burst larger than the receiver's socket buffer is dropped while the router
        // is not scheduled (Linux: 64 KB datagrams into a ~208 KB default receive buffer). With UDP on either
        // side the value stays under that, still more than one batch on every link, so it is fragmented.
        const big = new Uint8Array(a === 'udp' || b === 'udp' ? 120_000 : 300_000).map((_, i) => i % 251);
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

        // The KV storage keeps a put with its timestamp and encoding.
        A.put(`kv/native/${a}`, JSON.stringify({ v: 1 }), { encoding: 'application/json' });
        const stored = await until(async () => (await collect(B, `kv/native/${a}`))[0], { what: 'stored value' });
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

test('the full bus on native sessions: publish, request, serve, tokens and KV between TCP and UDP clients', { timeout: 60_000 }, async (t) => {
  if (!fs.existsSync(BIN)) return t.skip(`${BIN} not found; run cargo dist`);
  const hub = await startHub();
  const client = (link, name) => new BusClient(hub[link], { hub: hub.http, name, service: { name }, openSession: () => NativeSession.open(hub[link]) }).connect();
  const a = client('tcp', 'native-a');
  const b = client('udp', 'native-b');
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
  assert.equal(await a.request('hub/time', null).then((v) => typeof v), 'number');
  await assert.rejects(a.request('n/none', null, { timeout: 1000 }), (err) => err.code === 503);

  const events = [];
  const watch = a.alive('presence/native/**', (key, alive) => events.push(`${key}:${alive}`));
  await watch.ready;
  const tok = b.token('presence/native/b');
  await until(() => events.includes('presence/native/b:true'), { what: 'token seen' });
  tok();
  await until(() => events.includes('presence/native/b:false'), { what: 'token gone' });

  // KV: a watch on one client follows writes and a compare-and-set of the other.
  const values = [];
  const unwatch = a.kv.watch('native/**', (key, value) => values.push([key, value]));
  await unwatch.ready;
  const { revision } = await b.kv.put('native/k', 1);
  await until(() => values.some(([k, v]) => k === 'native/k' && v === 1), { what: 'watched put' });
  assert.equal((await b.kv.put('native/k', 2, { expect: revision })).ok, true);
  await until(() => values.some(([k, v]) => k === 'native/k' && v === 2), { what: 'watched CAS' });
  assert.equal(await a.kv.fetch('native/k'), 2);
  unwatch();

  // A dropped session reconnects and declares everything again.
  b.session.close();
  await until(() => b.status === 'online' && b.session && !b.session.isClosed, { what: 'reconnect' });
  assert.deepEqual(await publishUntilHeard('n/after', 1), ['n/after', 1]);
});
