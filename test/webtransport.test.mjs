/**
 * Browsers on native Zenoh over WebTransport: a headless Chromium page opens the hub's WebTransport port (trusting
 * its self-signed certificate by hash), and talks to a Node client on the router's TCP port: pub/sub both ways,
 * values larger than a batch (fragments), a query, and the full bus (BusClient picks WebTransport by itself).
 *
 *   HUB_BIN=dist/studio-hub node --test test/webtransport.test.mjs     (skipped without Chrome: CHROME_BIN)
 */
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import dgram from 'node:dgram';
import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { CHROME, cdp, freePort, ROOT, BIN, until, wait } from '../ext/playout/test/helpers/browser-harness.mjs';
import { NativeSession } from '../sdk/node/zenoh/session.js';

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

const BIG = 150_000; // more than one 64 KiB batch: fragments on the way in and out

test('a browser on native Zenoh over WebTransport', { skip: !CHROME && 'no Chrome (CHROME_BIN)', timeout: 60_000 }, async (t) => {
  const home = await fsp.mkdtemp(path.join(os.tmpdir(), 'studio-wt-'));
  const port = await freePort();
  const wtPort = await freeUdpPort();
  let log = '';
  const hub = spawn(BIN, [], {
    env: {
      ...process.env,
      PORT: String(port),
      ZENOH_PORT: '0',
      ZENOH_WS_PORT: '0',
      ZENOH_WT_PORT: String(wtPort),
      ZENOH_REST_PORT: '0',
      ZENOH_SCOUTING: '0',
      STUDIO_MDNS: '0',
      STUDIO_ROOT: ROOT,
      STUDIO_HOME: home,
      STUDIO_WATCH_MS: '0',
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  hub.stdout.on('data', (d) => (log += d));
  hub.stderr.on('data', (d) => (log += d));
  let chrome = null;
  let page = null;
  let node = null;
  const profile = await fsp.mkdtemp(path.join(os.tmpdir(), 'studio-chrome-'));
  t.after(async () => {
    page?.close();
    await node?.close().catch(() => {});
    chrome?.kill('SIGKILL');
    hub.kill('SIGINT');
    await wait(300);
    hub.kill('SIGKILL');
    await fsp.rm(home, { recursive: true, force: true });
    await fsp.rm(profile, { recursive: true, force: true }).catch(() => {});
  });

  const base = `http://127.0.0.1:${port}`;
  const info = await until(async () => (await fetch(`${base}/api/info`)).json(), { what: `hub HTTP\n${log}` });
  const wt = info.zenoh.webtransport;
  assert.equal(wt?.port, wtPort, 'the hub reports its WebTransport port');
  assert.equal(wt.path, '/zenoh');
  assert.match(wt.certificateHash, /^[0-9a-f]{64}$/);

  node = await NativeSession.open(`tcp/127.0.0.1:${info.zenoh.port}`);
  const fromBrowser = [];
  await node.declareSubscriber('wt/from-browser/**', { handler: (s) => fromBrowser.push([s.keyexpr().toString(), s.payload().toString()]) });

  const debugPort = await freePort();
  chrome = spawn(CHROME, ['--headless=new', `--remote-debugging-port=${debugPort}`, '--no-first-run', '--no-default-browser-check', '--disable-gpu', `--user-data-dir=${profile}`, 'about:blank']);
  chrome.stderr.on('data', () => {});
  const target = await until(async () => (await (await fetch(`http://127.0.0.1:${debugPort}/json`)).json()).find((x) => x.type === 'page'), { what: 'CDP page target' });
  page = await cdp(target.webSocketDebuggerUrl).init();
  await page.navigate(`${base}/`);
  await until(() => page.eval(`document.readyState === 'complete'`), { what: 'page load' });
  assert.equal(await page.eval('isSecureContext && typeof WebTransport'), 'function', 'WebTransport is available on http://127.0.0.1');

  // A session of its own, straight from the module.
  await page.eval(`(async () => {
    const { openWebTransport } = await import('/zenoh-native/webtransport.js');
    const info = await (await fetch('/api/info')).json();
    const wt = info.zenoh.webtransport;
    const s = await openWebTransport('https://127.0.0.1:' + wt.port + wt.path, { certificateHashes: [wt.certificateHash] });
    window.__wt = { s, got: [] };
    await s.declareSubscriber('wt/to-browser/**', { handler: (sm) => __wt.got.push([sm.keyexpr().toString(), sm.payload().toString()]) });
    await s.declareQueryable('wt/ask', { handler: (q) => { q.reply('wt/ask', 'answer:' + q.parameters()); q.finalize(); } });
    return true;
  })()`);

  // Node → browser, a small value and one larger than a batch.
  const big = 'x'.repeat(BIG);
  await node.put('wt/to-browser/a', 'hello');
  await node.put('wt/to-browser/big', big);
  await until(() => page.eval('__wt.got.length === 2'), { what: 'samples in the browser' });
  const got = await page.eval('__wt.got.map(([k, v]) => [k, v.length, v.slice(0, 5)])');
  assert.deepEqual(got, [
    ['wt/to-browser/a', 5, 'hello'],
    ['wt/to-browser/big', BIG, 'xxxxx'],
  ]);

  // Browser → Node.
  await page.eval(`(__wt.s.put('wt/from-browser/a', 'hi'), __wt.s.put('wt/from-browser/big', 'y'.repeat(${BIG})), true)`);
  await until(() => fromBrowser.length === 2, { what: `samples from the browser (${fromBrowser.length})` });
  assert.deepEqual(fromBrowser[0], ['wt/from-browser/a', 'hi']);
  assert.equal(fromBrowser[1][1].length, BIG);

  // A query from Node, answered in the browser.
  const replies = [];
  await new Promise((resolve) => node.get('wt/ask', { parameters: 'x=1', handler: [(r) => replies.push(r.result().payload().toString()), resolve] }));
  assert.deepEqual(replies, ['answer:x=1']);

  // The full bus picks WebTransport on its own: KV reads go through the router's storage.
  const bus = await page.eval(`(async () => {
    const { BusClient } = await import('/bus-client.js');
    const bus = new BusClient(null, { name: 'wt-test' }).connect();
    for (let i = 0; i < 200 && bus.status !== 'online'; i++) await new Promise((r) => setTimeout(r, 25));
    const started = await bus.kv.fetch('hub/started');
    return { status: bus.status, transport: bus.transport, url: bus.url, started: typeof started?.startedAt };
  })()`);
  assert.deepEqual(bus, { status: 'online', transport: 'webtransport', url: `https://127.0.0.1:${wtPort}/zenoh`, started: 'number' });
  assert.deepEqual(
    page.errors().filter((e) => /zenoh|bus|WebTransport/i.test(e)),
    [],
  );
});
