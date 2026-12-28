import assert from 'node:assert/strict';
import fs from 'node:fs';
import test from 'node:test';
import { BusClient } from '../public/bus-client.js';
import { CODES, codeOf, codeOfStatus, fail, httpStatus } from '../public/codes.js';
import { createFiles } from '../public/files.js';
import { ApiError, badRequest, handle, notFound } from '../sdk/node/ext-http.js';

const ROOT = new URL('../', import.meta.url);

test('codes: fail makes an error with a code of the bus, and no other', () => {
  const err = fail('busy', 'recording');
  assert.ok(err instanceof Error);
  assert.deepEqual([err.code, err.message], ['busy', 'recording']);
  for (const code of ['no-such-code', 'toString', 404, undefined]) assert.throws(() => fail(code, 'why'), (e) => e instanceof TypeError && /why/.test(e.message));
  assert.deepEqual(['busy', 'ENOENT', 404, undefined].map(codeOf), ['busy', 'failed', 'failed', 'failed']);
});

test('codes: a status becomes a code of that status, any other `failed`', () => {
  for (const status of new Set(Object.values(CODES))) assert.equal(httpStatus(codeOfStatus(status)), status);
  for (const status of [401, 412, 418, 502, 550, undefined]) assert.equal(codeOfStatus(status), 'failed');
});

test('codes: every code written in the source is one of them', () => {
  // A module with its own `fail` or error class for finer words (ext/playout/server/templates.js) does not import this one.
  const files = fs.globSync(['public/*.js', 'sdk/node/*.js', 'ext/**/*.js'], { cwd: ROOT }).filter((f) => !/node_modules|\/(test|vendor)\//.test(f));
  let found = 0;
  for (const file of files) {
    const source = fs.readFileSync(new URL(file, ROOT), 'utf8');
    if (!/import \{[^}]*\bfail\b[^}]*\} from '[^']*codes(\.js)?'/.test(source)) continue;
    for (const [, code] of source.matchAll(/\bfail\('([^']*)'/g)) {
      found++;
      assert.ok(Object.hasOwn(CODES, code), `${file}: fail('${code}')`);
    }
  }
  assert.ok(found > 100, `${found} found`);
});

test('codes: a client that is not connected fails with `offline`', async () => {
  const bus = new BusClient({ url: 'ws://127.0.0.1:1' });
  const offline = (err) => err.code === 'offline' && err.message === 'bus offline';
  await assert.rejects(bus.request('demo/@command/go'), offline);
  await assert.rejects(bus.requestAll('demo/*'), offline);
});

test('codes: a refused file operation has the code and the HTTP status', async (t) => {
  let status = 404;
  t.mock.method(globalThis, 'fetch', async () => Response.json({ error: 'no' }, { status }));
  const files = createFiles('demo');
  const want = (code) => (err) => err.code === code && err.status === status && err.message === 'no';
  await assert.rejects(files.list('x'), want('not-found'));
  status = 409;
  await assert.rejects(files.rename('a', 'b'), want('exists'));
  status = 412;
  await assert.rejects(files.remove('a'), want('failed'));
});

test('codes: an ApiError answers a bus request with a code, and HTTP with its status', async () => {
  assert.deepEqual([notFound('Layer 1'), badRequest('no'), new ApiError(550, 'threw')].map((e) => [e.code, e.status]), [['not-found', 404], ['invalid', 400], ['failed', 550]]);
  const http = handle([
    ['GET', /^\/api$/, () => Promise.reject(new ApiError(550, 'threw', 'Graphic Error'))],
    ['GET', /^\/bus$/, () => Promise.reject(fail('busy', 'recording'))],
  ]);
  assert.equal((await http({ method: 'GET', path: '/api' })).status, 550);
  assert.equal((await http({ method: 'GET', path: '/bus' })).status, 409);
});
