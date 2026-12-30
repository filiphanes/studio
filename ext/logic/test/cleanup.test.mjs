/** logic.cleanup contribution helpers: templates, entries and generated-link matching (no hub). */
import assert from 'node:assert/strict';
import test from 'node:test';
import { cleanupEntries, cleanupSpecs, cleanupTarget, fillTemplate, isGone, linkTargetOf, matchTemplate, watchPatternOf } from '../cleanup.js';

test('cleanup templates: placeholders capture one chunk, wildcards match a key expression', () => {
  assert.deepEqual(matchTemplate('dmx/effect/{id}', 'dmx/effect/12'), { id: '12' });
  assert.equal(matchTemplate('dmx/effect/{id}', 'dmx/effect/12/live'), null);
  assert.equal(matchTemplate('dmx/effect/{id}/@follow/{field}', 'dmx/effect/12/@follow/size/1'), null, 'the field is one chunk');
  assert.deepEqual(matchTemplate('dmx/effect/{id}/@follow/{field}', 'dmx/effect/12/@follow/size'), { id: '12', field: 'size' });
  assert.deepEqual(matchTemplate('dmx/effect/{id}/@follow/**', 'dmx/effect/12/@follow/size/1/2'), { id: '12' });
  assert.equal(fillTemplate('dmx/effect/{id}', { id: '12' }), 'dmx/effect/12');
  assert.equal(fillTemplate('dmx/effect/{id}', {}), null);
  assert.equal(watchPatternOf('dmx/effect/{id}'), 'dmx/effect/*');
});

test('cleanup entries: only well-formed logic.cleanup entries, and only generated links match', () => {
  const manifest = {
    id: 'dmx',
    contributes: {
      'logic.cleanup': {
        effects: { object: 'dmx/effect/{id}', target: 'dmx/effect/{id}/@follow/**' },
        bad: { object: '', target: 'x' },
        other: { object: 'dmx/group/{id}', target: 'dmx/group/{id}/@follow/**' },
      },
      'playout.sampler': { effect: { address: 'dmx/effect/{id}' } },
    },
  };
  const specs = cleanupEntries(manifest, 'dmx');
  assert.deepEqual(specs.map((s) => `${s.extension}.${s.id}`), ['dmx.effects', 'dmx.other']);
  const specsMap = cleanupSpecs(new Map([['dmx', { manifest }], ['nothing', {}]]));
  assert.equal(specsMap.length, 2);
  const spec = specs[0];
  assert.deepEqual(cleanupTarget(spec, { link: { target: 'dmx/effect/3/@follow/size', source: 'a/b' } }), { key: 'dmx/effect/3', vars: { id: '3' } });
  assert.equal(cleanupTarget(spec, { link: { target: 'dmx/effect/3/@follow/size' } }), null, 'no source: not a generated link');
  assert.equal(cleanupTarget(spec, { then: [{ to: 'dmx/effect/3/@follow/size', from: 'x' }] }), null, 'hand-written rules have no link');
  assert.equal(linkTargetOf({ link: { target: 'x', source: 'y' } }), 'x');
  assert.equal(linkTargetOf({ code: 'x' }), null);
});

test('a record is gone only when a storage that answers does not have it', async () => {
  const [key, witness] = ['dmx/effect/3', 'logic/rule/link-a'];
  const from = (...answers) => async (k) => {
    const answer = answers.shift();
    if (answer instanceof Error) throw answer;
    return answer?.[k];
  };
  const [has, lacks, silent] = [{ [key]: {}, [witness]: {} }, { [witness]: {} }, {}];
  assert.equal(await isGone(from(lacks, lacks, lacks), key, witness), true);
  assert.equal(await isGone(from(has), key, witness), false);
  assert.equal(await isGone(from(silent, silent, silent), key, witness), false, 'no storage answered');
  assert.equal(await isGone(from(silent, lacks, has), key, witness), false, 'it answers only now');
  for (const at of [0, 1, 2]) {
    const answers = [lacks, lacks, lacks];
    answers[at] = new Error('offline');
    assert.equal(await isGone(from(...answers), key, witness), false, `a failed read (${at})`);
  }
});
