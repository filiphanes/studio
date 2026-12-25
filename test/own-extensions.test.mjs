/**
 * The user's own extensions (docs/extensions.md "Your own extensions"): `ext/` in the hub's working folder is read
 * beside the bundled extensions, one of them with a bundled id takes its place, and in dev mode the hub follows both
 * folders. Its backends have the hub's modules by name (sdk/node/names.js), and one for other versions of the hub stays off.
 *
 *   HUB_BIN=dist/studio-agent node --test test/own-extensions.test.mjs
 */
import assert from 'node:assert/strict';
import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { until } from './helpers/browser-harness.mjs';
import { crashableHub } from './helpers/crash-hub.mjs';

const BACKEND = `export async function activate(ctx) {
  await ctx.params.set(\`\${ctx.extension.id}/from\`, ctx.config.from);
}
`;

async function extension(dir, id, from, { backend = BACKEND, ...more } = {}) {
  await fsp.mkdir(path.join(dir, id), { recursive: true });
  await fsp.writeFile(path.join(dir, id, 'backend.js'), backend);
  const properties = { [`${id}/from`]: { type: 'string', readOnly: true, persist: false } };
  await fsp.writeFile(path.join(dir, id, 'manifest.json'), JSON.stringify({ id, name: id, backend: 'backend.js', config: { from }, properties, ...more }));
}

test("the user's extensions are read beside the bundled ones and take their place", { timeout: 60_000 }, async (t) => {
  const home = await fsp.mkdtemp(path.join(os.tmpdir(), 'studio-own-ext-'));
  const [bundled, own] = [path.join(home, 'app-ext'), path.join(home, 'ext')];
  await extension(bundled, 'plain', 'bundled');
  await extension(bundled, 'both', 'bundled');
  await extension(own, 'both', 'own');
  const hub = await crashableHub({ home, extDir: bundled, env: { STUDIO_DEV: '1', STUDIO_WATCH_MS: '100' } });
  t.after(() => hub.cleanup());
  await hub.start();
  const bus = await hub.connect();
  t.after(() => bus.close());
  const from = (id, want) => until(async () => (await bus.kv.fetch(`${id}/from`)) === want, { timeout: 20_000, what: `${id} from ${want}\n${hub.log()}` });
  const record = async (id) => [...(await bus.kv.fetchAll(`ext/${id}/*`)).values()];

  await Promise.all([from('plain', 'bundled'), from('both', 'own')]);
  assert.match(hub.log(), /extension both: yours, in .* takes the place of the bundled one/);
  assert.deepEqual((await record('both')).map((r) => r.own), [true]);
  assert.deepEqual((await record('plain')).map((r) => r.own), [undefined]);

  // In dev mode one added to the folder replaces the bundled one, which is back when it goes.
  await extension(own, 'plain', 'own');
  await from('plain', 'own');
  await fsp.rm(path.join(own, 'plain'), { recursive: true });
  await from('plain', 'bundled');
});

/** By name, and by the paths that a bundled extension uses; both are the hub's one copy. */
const IMPORTS = `import { fail } from '@studio/codes';
import { fold } from '@studio/util';
import { decode, encode } from '@studio/node/osc';
import { fail as same } from '../../public/codes.js';
import { resolveWithin } from '../../sdk/node/files.js';
export async function activate(ctx) {
  const unknown = await import('@studio/nothing').catch((err) => err.message);
  const dirs = Object.keys(JSON.parse(process.env.STUDIO_EXTENSION_DIRS)).sort();
  const parts = [fold('Žalm'), fail === same, typeof resolveWithin, decode(encode('/a', [])).address, /no module @studio.nothing/.test(unknown), dirs];
  await ctx.params.set(\`\${ctx.extension.id}/from\`, JSON.stringify(parts));
}
`;

test("a user's backend imports the hub's modules; one for another version of the hub stays off", { timeout: 60_000 }, async (t) => {
  const home = await fsp.mkdtemp(path.join(os.tmpdir(), 'studio-own-ext-'));
  const [bundled, own] = [path.join(home, 'app-ext'), path.join(home, 'ext')];
  await extension(bundled, 'both', 'bundled');
  await extension(own, 'both', 'own', { hub: '99' });
  await extension(own, 'late', 'own', { hub: '99' });
  await extension(own, 'names', '', { backend: IMPORTS, hub: '>=0.1' });
  await extension(own, 'off', '', { enabled: false });
  const hub = await crashableHub({ home, extDir: bundled, env: { STUDIO_DEV: '1', STUDIO_WATCH_MS: '100' } });
  t.after(() => hub.cleanup());
  await hub.start();
  const bus = await hub.connect();
  t.after(() => bus.close());
  const has = (key, test) => until(async () => test(await bus.kv.fetch(key)), { timeout: 20_000, what: `${key}\n${hub.log()}` });

  await has('names/from', (v) => typeof v === 'string');
  assert.deepEqual(JSON.parse(await bus.kv.fetch('names/from')), ['zalm', true, 'function', '/a', true, ['both', 'names']]);

  // The bundled one runs in place of a copy that does not fit; one that is nobody's copy says why it is off, and
  // switching it on changes nothing.
  await has('both/from', (v) => v === 'bundled');
  assert.match(hub.log(), /extension both: yours, in .*needs Studio Hub \^99, and this one is .* takes its place/);
  await bus.kv.put('config/ext/late', { enabled: true });
  await has(`ext/late/${bus.server.name}`, (v) => v?.status === 'incompatible' && v.enabled === false && /needs Studio Hub \^99/.test(v.lastError));
  assert.equal(await bus.kv.fetch('late/from'), undefined);

  // A version of it that fits.
  await extension(own, 'late', 'new', { hub: '>=0.1' });
  await has('late/from', (v) => v === 'new');
  await has(`ext/late/${bus.server.name}`, (v) => v?.status === 'running' && !v.lastError);
});
