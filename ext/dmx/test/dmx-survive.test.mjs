/**
 * A cue fired just before the agent crashes stays on stage: dmx-host outlives its agent (local launch), and the next
 * run restores the state it saved, which must already hold that cue (the hub saves a change within milliseconds,
 * not seconds), so the restore does not move the engine back to the cue before. A stored dmx key that dmx-host does
 * not hold (deleted while no storage was up; here written past it) goes when the new agent is up.
 *
 *   node ext/dmx/install.mjs && node --test ext/dmx/test/dmx-survive.test.mjs   (HUB_BIN=dist/studio-agent by default)
 */
import assert from 'node:assert/strict';
import dgram from 'node:dgram';
import { once } from 'node:events';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { BIN, until, wait } from '../../../test/helpers/browser-harness.mjs';
import { alive, crashableHub } from '../../../test/helpers/crash-hub.mjs';

const EXT = fileURLToPath(new URL('..', import.meta.url));
const GOOS = { darwin: 'darwin', linux: 'linux' }[process.platform];
const GOARCH = { x64: 'amd64', arm64: 'arm64' }[process.arch];
const HOST_BIN = path.join(EXT, 'bin', `${GOOS}-${GOARCH}`, 'dmx-host');
const SKIP = !fs.existsSync(BIN) ? `${BIN} not found; run cargo dist` : !fs.existsSync(HOST_BIN) ? `${HOST_BIN} not found; run node ext/dmx/install.mjs` : undefined;

// One dimmer at slot 1; cue 1 puts it at half, cue 2 at full, both without a fade.
const cue = (name, value) => ({ name, fadeSec: 0, delaySec: 0, autoFollowSec: 0, timeSec: 0, values: [{ fixtureId: 1, subId: 0, channelType: 1, value }] });
const RIG = {
  'dmx/family/1': { name: 'Dimmers', blend: 'htp', reactGm: true },
  'dmx/channel-type/1': { name: 'Intensity', family: 1, blend: 'htp', reactGm: true, defaultValue: 0 },
  'dmx/fixture-type/1': { name: 'Dimmer', image: '', gobos: [], channels: [{ channelType: 1, subId: 0, dmxChannel: 1, res: '8bit', invert: false, defaultValue: 0 }] },
  'dmx/fixture/1': { name: 'Dimmer A', fixtureType: 1, universe: 1, address: 1 },
  'dmx/cuelist/1': { name: 'Main', mode: 'normal', tracking: 'none', fadeSec: 0, offFadeSec: 0, tcEnabled: false, tcOffset: 0 },
  'dmx/cue/1/1': cue('half', 0.5),
  'dmx/cue/1/2': cue('full', 1),
};

test('dmx: a cue fired 200 ms before a hub crash stays on stage; a stored key it no longer holds goes', { timeout: 120_000, skip: SKIP }, async (t) => {
  const home = await fsp.mkdtemp(path.join(os.tmpdir(), 'studio-dmx-survive-'));
  const extDir = path.join(home, 'ext');
  // A copy without the engine sources (the hub does not follow a symlinked extension folder).
  await fsp.cp(EXT, path.join(extDir, 'dmx'), { recursive: true, filter: (src) => !src.startsWith(path.join(EXT, 'engine')) && !src.startsWith(path.join(EXT, 'test')) });
  const hub = await crashableHub({ home, extDir });
  const artnet = dgram.createSocket('udp4');
  let bus = null;
  t.after(async () => {
    artnet.close();
    bus?.close();
    await hub.cleanup();
  });

  // The stage: every Art-Net frame of universe 1, as slot 1's value.
  const frames = [];
  artnet.on('message', (msg) => {
    if (msg.toString('latin1', 0, 8) === 'Art-Net\0' && msg.readUInt16LE(8) === 0x5000) frames.push({ at: Date.now(), dimmer: msg[18] });
  });
  artnet.bind(0, '127.0.0.1');
  await once(artnet, 'listening');
  const dimmer = () => frames.at(-1)?.dimmer;

  await hub.start();
  bus = await hub.connect();
  await bus.kv.put('config/ext/dmx', { enabled: true });
  const pid = await hub.running(bus, 'dmx');
  for (const [key, value] of Object.entries(RIG)) await bus.kv.put(key, value);
  await bus.kv.put('dmx/interface/1', { name: 'Local', enabled: true, protocol: 'artnet', host: '127.0.0.1', port: artnet.address().port, net: 0, subnet: 0, artUniverse: 0, universe: 1 });
  await until(async () => (await bus.kv.fetch('dmx/status'))?.compiled === true, { what: `compiled\n${hub.log()}` });

  // A key in the storage that dmx-host does not hold: a raw write, not a request to dmx-host.
  await bus.kv.write('dmx/cue/1/9', cue('stray', 0.25));
  await until(async () => (await bus.kv.fetch('dmx/cue/1/9'))?.name === 'stray', { what: 'the raw write stored' });

  // Cue 1, long enough ago that any save interval has written it.
  await bus.request('dmx/@command/go', null);
  await until(() => dimmer() === 127 || dimmer() === 128, { what: `cue 1 on stage (${dimmer()})` });
  await wait(3000);

  // Cue 2, and the hub dies 200 ms later.
  const taken = Date.now();
  await bus.request('dmx/@command/go', null);
  await until(() => dimmer() === 255, { timeout: 2000, what: `cue 2 on stage (${dimmer()})` });
  await wait(Math.max(0, taken + 200 - Date.now()));
  bus.close();
  bus = null;
  await hub.crash();
  const crashed = Date.now();
  t.diagnostic(`hub killed ${crashed - taken} ms after the go`);
  assert.ok(alive(pid), 'dmx-host survives the hub');

  // The next hub restores its saved state and adopts the engine; the stage must stay on cue 2 throughout.
  await hub.start();
  bus = await hub.connect();
  assert.equal(await hub.running(bus, 'dmx'), pid, 'adopted, not started again');
  await until(() => /\[dmx\] .*a new hub is up/.test(hub.log()), { timeout: 10_000, what: `dmx-host saw the new hub\n${hub.log().slice(-4000)}` });
  assert.match(hub.log(), /a new hub is up: wrote \d+ key\(s\) again, removed 1 it no longer holds/);
  await wait(3000);
  const after = frames.filter((f) => f.at >= crashed);
  assert.ok(after.length > 50, `Art-Net kept flowing (${after.length} frames)`);
  const dips = after.filter((f) => f.dimmer !== 255);
  assert.equal(dips.length, 0, `the stage left cue 2 after the crash: ${JSON.stringify(dips.slice(0, 5))}`);
  assert.equal(await bus.kv.fetch('dmx/cuelist/1/current'), 2);
  assert.equal((await bus.kv.fetch('dmx/cuelist/1/live'))?.current, 2);
  await until(async () => (await bus.kv.fetch('dmx/cue/1/9')) === undefined, { what: 'the stray key deleted' });
});
