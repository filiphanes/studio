/**
 * Pure tests for public/schema-registry.js: pattern resolution and the soft validation the generated forms
 * rely on. No hub, no browser.
 */
import assert from 'node:assert/strict';
import test from 'node:test';
import {
  applyAtPath,
  commandsFor,
  defaultsFor,
  deref,
  emptyValue,
  linkableRecords,
  matchSchema,
  parametersBeside,
  resolveRef,
  schemaEntries,
  validate,
  schemaAt,
} from '../public/schema-registry.js';

const entries = schemaEntries([
  {
    id: 'media',
    $defs: { channelArg: { type: 'object', properties: { channel: { type: 'string' } } } },
    properties: {
      'config/media/channels': { type: 'array', items: { $ref: '#/$defs/channel' }, $defs: { channel: { type: 'object' } } },
      'media/**': { type: 'object' },
      'config/ograf/renderers': { type: 'array' }, // foreign: dropped
      'not a key': { type: 'object' }, // invalid: dropped
      'media/bad': 'not a schema', // not an object: dropped
    },
    commands: {
      stop: { input: { $ref: '#/$defs/channelArg' } },
      restart: {}, // no input: nothing to resolve
    },
    events: {
      error: { data: { type: 'object' } },
      levels: { key: 'media/*/levels', data: { type: 'string', contentMediaType: 'application/octet-stream' } },
      foreign: { key: 'ograf/x' }, // foreign stream: dropped
    },
  },
]);

test('schemaEntries keeps only owned, valid entries', () => {
  assert.deepEqual(
    entries.map((e) => `${e.kind}:${e.pattern}`).sort(),
    ['bus:media/*/levels', 'command:media.stop', 'event:event/media/error', 'kv:config/media/channels', 'kv:media/**'],
  );
});

test('linkableRecords reads a presenter record from its own declaration', () => {
  const declared = schemaEntries([
    {
      id: 'quiz',
      properties: {
        'quiz/question': { type: 'integer' },
        'quiz/live': {
          type: 'object',
          readOnly: true,
          properties: {
            question: { type: 'string', titleKey: 'live.question', 'x-ui': { link: true } },
            score: { type: 'number' },
            visible: { type: 'boolean', titleKey: 'live.visible', 'x-ui': { link: 'visible' } },
          },
        },
      },
    },
    { id: 'plain', properties: { 'plain/live': { type: 'object', readOnly: true, properties: { text: { type: 'string' } } } } },
  ]);
  const [record] = linkableRecords(declared);
  assert.equal(record.extId, 'quiz');
  assert.equal(record.pattern, 'quiz/live');
  assert.deepEqual(record.fields, [{ path: 'question', titleKey: 'live.question', title: null }]);
  assert.equal(record.visibility, 'visible');
  assert.equal(linkableRecords(declared).length, 1, 'a read-only record without link markers adds no suggestion');
});

test('matchSchema prefers an exact key, then the most specific wildcard', () => {
  assert.equal(matchSchema(entries, 'kv', 'config/media/channels').pattern, 'config/media/channels');
  assert.equal(matchSchema(entries, 'kv', 'media/channels').pattern, 'media/**');
  assert.equal(matchSchema(entries, 'bus', 'media/main/levels').pattern, 'media/*/levels');
  const stop = matchSchema(entries, 'command', 'media.stop');
  assert.equal(deref(stop.schema, stop.root).properties.channel.type, 'string');
  const channels = matchSchema(entries, 'kv', 'config/media/channels');
  assert.equal(deref(channels.schema.items, channels.root).type, 'object', 'a schema-local $defs still resolves');
  assert.equal(matchSchema(entries, 'command', 'media.restart'), null);
  assert.equal(matchSchema(entries, 'kv', 'tmux/x'), null);
  assert.equal(matchSchema(entries, 'bus', 'config/media/channels'), null);
});

test('specificity: more literal tokens wins over a shorter wildcard', () => {
  const list = schemaEntries([
    { id: 'a', properties: { 'a/**': { type: 'object' }, 'a/*/name': { type: 'string' } } },
  ]);
  assert.equal(matchSchema(list, 'kv', 'a/b/name').pattern, 'a/*/name');
  assert.equal(matchSchema(list, 'kv', 'a/b/other').pattern, 'a/**');
});

test('a $ref property keeps the target title, never a derived key', () => {
  const [e] = schemaEntries([
    {
      id: 'quiz',
      $defs: { values: { type: 'array', titleKey: 'schemas.values' } },
      properties: { 'quiz/board': { type: 'object', properties: { name: { type: 'string' }, values: { $ref: '#/$defs/values' } } } },
    },
  ]);
  assert.equal(e.schema.properties.values.titleKey, undefined, 'no derived key on the $ref wrapper');
  assert.equal(e.schema.properties.values.titleKeyDerived, undefined);
  assert.equal(deref(e.schema.properties.values, e.root).titleKey, 'schemas.values', 'the target title survives');
  assert.equal(e.schema.properties.name.titleKey, 'schemas.board.name', 'a plain property still derives one');
});

test('resolveRef and deref stay inside the schema document', () => {
  const root = { $defs: { name: { type: 'string', title: 'Name' } }, items: { $ref: '#/$defs/name' } };
  assert.deepEqual(resolveRef('#/$defs/name', root), { type: 'string', title: 'Name' });
  assert.equal(resolveRef('https://example.test/s.json', root), null);
  assert.deepEqual(deref(root.items, root), { type: 'string', title: 'Name' });
  assert.deepEqual(deref({ $ref: '#/$defs/name', title: 'Local' }, root), { type: 'string', title: 'Local' });
});

test('validate reports required, type and range errors with paths', () => {
  const schema = {
    type: 'object',
    required: ['name'],
    properties: {
      name: { type: 'string', minLength: 2 },
      volume: { type: 'number', minimum: 0, maximum: 100 },
      kind: { type: 'string', enum: ['any', 'image'] },
      id: { type: 'string', pattern: '^[a-z]+$' },
      count: { type: 'integer' },
    },
  };
  const errors = validate({ volume: 120, kind: 'video', id: 'Bad', count: 1.5, name: 'x' }, schema);
  const rules = errors.map((e) => e.rule).sort();
  assert.deepEqual(rules, ['enum', 'maximum', 'minLength', 'pattern', 'type']);
  assert.deepEqual(errors.find((e) => e.rule === 'minLength').path, ['name']);
  assert.deepEqual(errors.find((e) => e.rule === 'maximum').path, ['volume']);
  assert.deepEqual(validate({ name: 'ok' }, schema), []);
  assert.equal(validate({}, schema).find((e) => e.rule === 'required').path.join('.'), 'name');
});

test('a field that is undefined is absent, as in the JSON it becomes', () => {
  const schema = { type: 'object', properties: { error: { type: 'string' } }, additionalProperties: { type: 'number' } };
  assert.deepEqual(validate({ error: undefined, pid: undefined }, schema), []);
  assert.deepEqual(validate({ error: undefined }, { ...schema, required: ['error'] }).map((e) => e.rule), ['required']);
  assert.equal(validate({ error: null }, schema).length, 1);
});

test('validate walks arrays and nested objects', () => {
  const schema = {
    type: 'array',
    minItems: 1,
    items: { type: 'object', required: ['id'], properties: { id: { type: 'string' } } },
  };
  const errors = validate([{}, { id: 2 }], schema);
  assert.deepEqual(errors.map((e) => [e.rule, e.path.join('.')]), [
    ['required', '0.id'],
    ['type', '1.id'],
  ]);
});

test('applyAtPath copies only the containers along the path', () => {
  const value = { name: 'a', channels: [{ id: 'x', name: 'one' }, { id: 'y', name: 'two' }], other: { keep: true } };
  const next = applyAtPath(value, ['channels', 1, 'name'], 'TWO');
  assert.equal(next.channels[1].name, 'TWO');
  assert.equal(value.channels[1].name, 'two'); // untouched
  assert.equal(next.other, value.other); // untouched branches keep identity
  assert.deepEqual(applyAtPath('legacy string', ['path'], 'song'), { path: 'song' });
  assert.deepEqual(applyAtPath({ time: '10:00', title: 'a' }, ['time'], undefined), { title: 'a' }, 'an emptied field is no field');
  assert.equal(applyAtPath({ a: 1 }, [], 7), 7);
});

test('the parameters of a record are the writable single values declared beside it', () => {
  const list = schemaEntries([
    {
      id: 'demo',
      properties: {
        'demo/list/*': { type: 'object', properties: { name: { type: 'string' } } },
        'demo/list/*/level': { type: 'number', minimum: 0, maximum: 1, default: 1 },
        'demo/list/*/mode': { $ref: '#/$defs/mode' },
        'demo/list/*/live': { type: 'object', readOnly: true, properties: {} },
        'demo/list/*/clock': { type: 'number', readOnly: true },
        'demo/list/*/part/*': { type: 'number' },
        'demo/list/*/playhead': { type: 'number', 'x-ui': { live: false } },
        'demo/other/*': { type: 'object' },
        'demo/*/layer/*/on': { type: 'boolean' },
        'demo/*/layer/*/name': { type: ['string', 'null'] },
        'demo/*/layer/*/level': { type: ['number', 'string'] },
      },
      $defs: { mode: { type: 'string', enum: ['a', 'b'] } },
    },
  ]);
  const { extId, schema } = parametersBeside(list, 'demo/list/3');
  assert.equal(extId, 'demo');
  assert.deepEqual(Object.entries(schema.properties).map(([k, p]) => [k, p.type]), [['level', 'number'], ['mode', 'string']]);
  assert.equal(parametersBeside(list, 'demo/other/1'), null);
  assert.equal(parametersBeside(list, 'unknown/1'), null);
  assert.deepEqual(Object.keys(parametersBeside(list, 'demo/main/layer/10').schema.properties), ['name', 'on'], 'the key need not hold a record');
});

test('the commands of an object are those whose input names its key and needs nothing else', () => {
  const channel = { type: 'string' };
  const layerArg = { type: 'object', properties: { channel, layer: { type: 'integer' } }, required: ['layer'] };
  const layer = 'demo/{channel}/layer/{layer}';
  const list = schemaEntries([
    {
      id: 'demo',
      commands: {
        clear: { input: { $ref: '#/$defs/layerArg', 'x-ui': { for: layer, order: 2, confirm: true } } },
        play: { input: { $ref: '#/$defs/layerArg', 'x-ui': { for: layer, order: 1, icon: 'play' } } },
        move: { input: { ...layerArg, properties: { ...layerArg.properties, to: { type: 'integer' } }, required: ['layer', 'to'], 'x-ui': { for: layer } } },
        stopAll: { input: { type: ['object', 'null'], properties: { channel }, 'x-ui': { for: 'channel/demo/{channel}' } } },
        reset: { input: { $ref: '#/$defs/layerArg' } }, // for no object
        next: {},
      },
      $defs: { layerArg },
    },
  ]);
  assert.deepEqual(commandsFor(list, 'demo/main/layer/10'), [
    { id: 'demo.play', arg: { channel: 'main', layer: 10 }, icon: 'play', confirm: false },
    { id: 'demo.clear', arg: { channel: 'main', layer: 10 }, icon: undefined, confirm: true },
  ]);
  assert.deepEqual(commandsFor(list, 'channel/demo/main').map((c) => [c.id, c.arg]), [['demo.stopAll', { channel: 'main' }]]);
  for (const key of ['demo/main/layer', 'demo/main/output/10', 'other/main/layer/10']) assert.deepEqual(commandsFor(list, key), [], key);
});

test('defaults and empty values follow the schema', () => {
  const schema = {
    type: 'object',
    properties: {
      name: { type: 'string', default: 'Program' },
      frameRate: { type: 'integer', default: 50 },
      auto: { type: 'boolean' },
      nested: { type: 'object', properties: { x: { type: 'string', default: 'y' } } },
    },
  };
  assert.deepEqual(defaultsFor(schema), { name: 'Program', frameRate: 50, nested: { x: 'y' } });
  assert.deepEqual(emptyValue({ type: 'array' }), []);
  assert.deepEqual(emptyValue({ type: 'object' }), {});
  assert.deepEqual(
    emptyValue({ type: 'object', properties: { kind: { type: 'string', default: 'any' }, name: { type: 'string' } } }),
    { kind: 'any' },
    'a new repeater item starts with its defaults',
  );
  assert.equal(emptyValue({ type: 'boolean' }), false);
  assert.equal(emptyValue({ type: 'string' }), '');
});

test('the schema of a place inside a value, read-only when anything around it is', () => {
  const root = {
    type: 'object',
    properties: { cues: { type: 'array', items: { $ref: '#/$defs/cue' } }, live: { type: 'object', readOnly: true, properties: { n: { type: 'number' } } } },
    additionalProperties: { type: 'string' },
    $defs: { cue: { type: 'object', properties: { at: { type: 'number' } } } },
  };
  assert.deepEqual(schemaAt(root, ['cues', 3, 'at']), { schema: { type: 'number' }, readOnly: false });
  assert.deepEqual(schemaAt(root, ['live', 'n']), { schema: { type: 'number' }, readOnly: true });
  assert.deepEqual(schemaAt(root, ['anything']), { schema: { type: 'string' }, readOnly: false });
  assert.equal(schemaAt(root, ['cues', 3, 'missing']), null);
  assert.equal(schemaAt(root, []).schema, root);
});
