/** Cue items and their targets (cues.js), without a hub:  node test/run.mjs ext/rundown/test/cues.test.mjs */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import test from 'node:test';
import { isUnchosen, isValidAddress } from '../address.js';
import { checkCues } from '../check.js';
import { clipLength, clipOf, cueFromDrop, cueItemsFrom, hintFor, isActionIncomplete, withClip } from '../cues.js';
import { CONTINUES, GROUP_MODES, TRANSITIONS } from '@studio/rundown-format';

const EXT = new URL('../../', import.meta.url);
const entries = fs.readdirSync(EXT).flatMap((extension) => {
  const file = new URL(`${extension}/manifest.json`, EXT);
  const cues = fs.existsSync(file) ? JSON.parse(fs.readFileSync(file, 'utf8')).contributes?.['rundown.cue'] : null;
  return Object.entries(cues ?? {}).map(([id, entry]) => ({ extension, id, ...entry }));
});
const items = cueItemsFrom(entries, { channelOf: () => 'program' });
const item = (id) => items.find((x) => x.id === id);

test('the cue vocabularies in the format module are the manifest enums', () => {
  const manifest = JSON.parse(fs.readFileSync(new URL('../manifest.json', import.meta.url), 'utf8'));
  const list = manifest.properties['rundown/list/*'].properties;
  const cue = manifest.properties['rundown/list/*/cues/*'].properties;
  assert.deepEqual(CONTINUES, cue.continue.enum);
  assert.deepEqual(GROUP_MODES, cue.group.enum);
  assert.deepEqual(TRANSITIONS, list.transition.enum.filter(Boolean));
  assert.deepEqual(cue.transition.enum, list.transition.enum);
});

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

test('a media cue has a trim and a speed of its own, right after its file, and lasts that long', () => {
  const file = { op: 'set', key: 'media/foyer/file', value: '/files/ograf/media/a.mp4' };
  const volume = { op: 'set', key: 'media/foyer/volume', value: 50 };
  const actions = withClip([file, volume], 0, { start: 2, speed: 2 }, items);
  assert.deepEqual(actions, [file, { op: 'set', key: 'media/foyer/in', value: 2 }, { op: 'set', key: 'media/foyer/speed', value: 2 }, volume]);
  assert.deepEqual({ ...clipOf(file, actions, items), keys: null }, { keys: null, start: 2, end: 0, speed: 2, of: [1, 2] });
  assert.equal(clipLength({ actions }, 12, items), 5);
  assert.equal(clipLength({ actions: withClip(actions, 0, { end: 6 }, items) }, 12, items), 2);
  assert.equal(clipLength({ actions: [file] }, 12, items), 12);
  assert.deepEqual(withClip(actions, 0, { start: 0, speed: 1 }, items), [file, volume], 'a default is no action');
  assert.equal(clipOf(volume, actions, items), null);
});
