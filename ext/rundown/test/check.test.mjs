/** The show check by itself: each action asked of its owner, once, and what each answer becomes. */
import assert from 'node:assert/strict';
import http from 'node:http';
import test from 'node:test';
import { checkCues } from '../check.js';

const set = (key, value, op = 'set') => ({ op, key, value });
const items = [{ id: 'media', hints: [{ pattern: 'media/*/file', required: true }] }];

async function check(cues, { answers = {}, declared = [], hub = 'http://127.0.0.1:1', canHold } = {}) {
  const asked = [];
  const request = async (key, value, opts) => {
    asked.push([key, value, opts.parameters]);
    const code = answers[key];
    if (code) throw Object.assign(new Error(`${key} said ${code}`), { code: code === 'none' ? undefined : code });
  };
  const found = await checkCues(cues, { items, request, hub, declares: (id) => declared.includes(id), canHold });
  return { asked, found };
}

test('an owner is asked with `check`, once for the same thing; documents and messages have none', async () => {
  const { asked, found } = await check([
    { id: 'a', actions: [set('lyrics/song', 'x.txt'), set('layout/one', {}, 'put'), set('event/a/b', 1, 'put')] },
    { id: 'b', actions: [set('lyrics/song', 'x.txt'), set('lyrics/song', undefined, 'delete')] },
    { id: 'c' },
  ]);
  assert.deepEqual(found, []);
  assert.deepEqual(asked, [['set/lyrics/song', 'x.txt', 'check'], ['set/lyrics/song', null, 'delete;check']]);
});

test('a refusal has the owner’s words; one that is silent is asked once and named each time', async () => {
  const cues = [{ id: 'a', actions: [set('lyrics/song', 'x'), set('playout/main/on', 1), set('playout/main/off', 1)] }, { id: 'b', actions: [set('lyrics/other', 1)] }];
  const { asked, found } = await check(cues, { answers: { 'set/lyrics/song': 'not-found', 'set/lyrics/other': 'none', 'set/playout/main/on': 'offline' } });
  assert.deepEqual(found, [
    { cue: 'a', address: 'lyrics/song', code: 'not-found', message: 'set/lyrics/song said not-found' },
    { cue: 'a', address: 'playout/main/on', code: 'offline', owner: 'playout' },
    { cue: 'a', address: 'playout/main/off', code: 'offline', owner: 'playout' },
    { cue: 'b', address: 'lyrics/other', code: 'failed', message: 'set/lyrics/other said none' },
  ]);
  assert.equal(asked.filter(([key]) => key.startsWith('set/playout/')).length, 1);
});

test('nothing chosen, an address that is none, a command nobody has', async () => {
  const { asked, found } = await check([{ id: 'a', actions: [set('media/main/file', ''), set('a//b', 1), set('', 1), set('lyrics/@command/next', null, 'get'), set('lyrics/@command/gone', null, 'get')] }], { declared: ['lyrics.next'] });
  assert.deepEqual(found.map((p) => [p.address, p.code]), [['media/main/file', 'empty'], ['a//b', 'invalid'], ['', 'empty'], ['lyrics/@command/gone', 'not-found']]);
  assert.deepEqual(asked, [['lyrics/@command/next', null, 'check']]);
});

test('a held value is checked like a set, where the key can be held at all; a formula by its text', async () => {
  const hold = (key, more) => ({ op: 'hold', key, ...more });
  const cues = [{ id: 'a', actions: [hold('audio/foh/ch/1/fader', { value: -30 }), hold('audio/foh/ch/1/name', { value: 'x' }), hold('audio/foh/ch/2/fader', { formula: 'under - 12' }), hold('audio/foh/ch/3/fader', { formula: 'under -' })] }];
  const { asked, found } = await check(cues, { canHold: (key) => key.endsWith('/fader') });
  assert.deepEqual(asked, [['set/audio/foh/ch/1/fader', -30, 'check']]);
  assert.deepEqual(found.map((p) => [p.address, p.code]), [['audio/foh/ch/1/name', 'no-hold'], ['audio/foh/ch/3/fader', 'invalid']]);
});

test('a file a value names, at any depth, must be on the hub', async (t) => {
  const heads = [];
  const server = http.createServer((req, res) => {
    heads.push(`${req.method} ${req.url}`);
    res.writeHead(req.url.includes('gone') ? 404 : req.url.includes('broken') ? 500 : 200).end();
  });
  await new Promise((done) => server.listen(0, '127.0.0.1', done));
  t.after(() => server.close());
  const cues = [{ id: 'a', actions: [set('media/main/file', '/files/ok.png'), set('ograf/main/data', { list: [{ src: '/files/a%20gone.png' }] })] }, { id: 'b', actions: [set('media/side/file', '/files/ok.png'), set('media/side/file', '/files/broken.png')] }];
  const { found } = await check(cues, { hub: `http://127.0.0.1:${server.address().port}` });
  assert.deepEqual(found.map(({ message, ...p }) => p), [{ cue: 'a', address: 'ograf/main/data', code: 'file-missing', file: 'a gone.png' }, { cue: 'b', address: 'media/side/file', code: 'failed' }]);
  assert.match(found[1].message, /broken\.png: HTTP 500/);
  assert.equal(heads.filter((x) => x === 'HEAD /files/ok.png').length, 1);
});
