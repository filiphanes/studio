/** Cue items and their targets (cues.js), without a hub:  node test/run.mjs ext/rundown/test/cues.test.mjs */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import test from 'node:test';
import { isUnchosen, isValidAddress } from '../address.js';
import { checkCues } from '../check.js';
import { cueFromDrop, cueItemsFrom, hintFor, isActionIncomplete } from '../cues.js';

const EXT = new URL('../../', import.meta.url);
const entries = fs.readdirSync(EXT).flatMap((extension) => {
  const file = new URL(`${extension}/manifest.json`, EXT);
  const cues = fs.existsSync(file) ? JSON.parse(fs.readFileSync(file, 'utf8')).contributes?.['rundown.cue'] : null;
  return Object.entries(cues ?? {}).map(([id, entry]) => ({ extension, id, ...entry }));
});
const items = cueItemsFrom(entries, { channelOf: () => 'program' });
const item = (id) => items.find((x) => x.id === id);

test('every contributed cue item becomes one, and declares each target its address names', () => {
  assert.equal(items.length, entries.length);
  for (const it of items) {
    for (const { key } of it.template) {
      for (const [, name] of key.matchAll(/\{([\w-]+)\}/g)) {
        if (name === 'channel') continue;
        const target = it.targets[name];
        assert.ok(target?.titleKey, `${it.id}: {${name}} has a title`);
        if (target.pattern && target.default) assert.match(target.default, new RegExp(target.pattern), it.id);
        for (const lang of ['en', 'sk']) assert.ok(JSON.parse(fs.readFileSync(new URL(`${it.extension}/locales/${lang}.json`, EXT), 'utf8'))[target.titleKey], `${it.id}: ${target.titleKey} in ${lang}`);
      }
    }
  }
});

test('a target with a default is filled, one without is left to choose', () => {
  assert.equal(item('playout.layerOn').address, 'playout/program/layer/10/on');
  assert.equal(item('dmx.cue').address, 'dmx/cuelist/1/current');
  assert.equal(item('audio.fader').address, 'audio/program/{strip}/fader');
  for (const id of ['audio.fader', 'audio.mute', 'audio.muteGroup', 'playout.output']) {
    assert.ok(isUnchosen(item(id).address) && !isValidAddress(item(id).address), id);
    assert.equal(isActionIncomplete(item(id).actions[0], items), true, id);
  }
  assert.equal(isActionIncomplete({ op: 'set', key: 'audio/foh/ch/1/mute', value: true }, items), false);
});

test('a fader needs a level too, whichever strip it is for; 0 dB is one', () => {
  assert.equal(hintFor('audio/foh/{strip}/fader', items)?.required, true);
  assert.equal(isActionIncomplete({ op: 'set', key: 'audio/foh/ch/1/fader', value: null }, items), true);
  assert.equal(isActionIncomplete({ op: 'set', key: 'audio/foh/ch/1/fader', value: 0 }, items), false);
});

test('a dropped cue fills its channel and defaults the same way', () => {
  assert.equal(cueFromDrop({ item: 'playout.output', channel: 'aux' }, { items }).actions[0].key, 'playout/aux/output/{output}/on');
  assert.equal(cueFromDrop({ item: 'playout.layerOn', channel: 'aux' }, { items }).actions[0].key, 'playout/aux/layer/10/on');
});

test('the show check calls a cue with nothing chosen unfinished, not invalid', async () => {
  const ask = () => Promise.reject(new Error('nobody is asked'));
  const problems = await checkCues([{ id: 'a', actions: [item('audio.fader').actions[0]] }], { items, request: ask, hub: '', declares: () => true });
  assert.deepEqual(problems.map((p) => p.code), ['empty']);
});
