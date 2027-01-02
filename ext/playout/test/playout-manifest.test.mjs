/**
 * The playout manifest: every key is declared with the right read-only and
 * persist flags, the schemas stay inside the supported subset (no oneOf/anyOf, local $refs that resolve), every
 * title exists in both catalogs, the reserved ids, and the backend wiring on an in-memory KV (an invalid write is
 * restored with event/playout/error, reserved input ids are refused, the engine mirror, playout/@schema).
 *
 *   node test/run.mjs ext/playout/test/playout-manifest.test.mjs
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import test from 'node:test';
import { deref, matchSchema, resolveRef, schemaEntries, validate, withManifestKeys } from '@studio/schema-registry';
import { matchKey } from '@studio/keyexpr';
import { MEDIA_SPEED } from '@studio/media-channel';
import { createParams, reservedChannelIds } from '@studio/node/params';
import { EASINGS } from '../easing.js';
import { INPUT_KIND_UI, OUTPUT_KIND_UI, addableKinds } from '../kinds.js';
import { createSchemas, inputRecordProblem, keyProblem, outputRecordProblem, producerProblem, PRODUCER_TYPES, schemaReply, seedChannels, sourceChoices, writeProblem } from '../server/interface.js';

const read = (rel) => JSON.parse(fs.readFileSync(new URL(`../${rel}`, import.meta.url), 'utf8'));
const manifest = read('manifest.json');
const en = read('locales/en.json');
const sk = read('locales/sk.json');

/** Every key: pattern → [readOnly, persist]. */
const KEYS = {
  'config/playout/node': [false, true],
  'config/playout/recording': [false, true],
  'channel/playout/*': [false, true],
  'playout/*/layer/*/producer': [false, true],
  'playout/*/layer/*/next': [false, true],
  'playout/*/layer/*/transition': [false, true],
  'playout/*/layer/*/mix': [false, false],
  'playout/*/layer/*/paused': [false, true],
  'playout/*/layer/*/position': [false, true],
  'playout/*/layer/*/loop': [false, true],
  'playout/*/layer/*/speed': [false, true],
  'playout/*/layer/*/in': [false, true],
  'playout/*/layer/*/out': [false, true],
  'playout/*/layer/*/on': [false, true],
  'playout/*/layer/*/fade': [false, true],
  'playout/*/layer/*/transform': [false, true],
  'playout/*/layer/*/blend': [false, true],
  'playout/*/layer/*/gate': [false, true],
  'playout/*/layer/*/comp': [false, true],
  'playout/*/layer/*/eq': [false, true],
  'playout/*/layer/*/volume': [false, true],
  'playout/*/layer/*/mute': [false, true],
  'playout/*/layer/*/label': [false, true],
  'playout/*/layer/*/live': [true, true],
  'playout/*/stinger': [false, true],
  'playout/*/master': [false, true],
  'playout/*/masterMute': [false, true],
  'playout/*/masterProcessor': [false, true],
  'playout/*/live': [true, true],
  'playout/*/output/*': [false, true],
  'playout/*/output/*/on': [false, true],
  'playout/*/output/*/status': [true, false],
  'playout/input/*': [false, true],
  'playout/input/*/status': [true, false],
  'playout/input/*/tally': [true, false],
  'playout/recording/track/*': [false, true],
  'playout/recording/devices': [true, false],
  'playout/recording/state': [true, false],
  'playout/recording/wanted': [true, true],
};

/** Every object node of a JSON value, with its path. */
function* nodes(value, path = []) {
  if (Array.isArray(value)) for (let i = 0; i < value.length; i++) yield* nodes(value[i], [...path, i]);
  else if (value && typeof value === 'object') {
    yield [value, path];
    for (const [k, v] of Object.entries(value)) yield* nodes(v, [...path, k]);
  }
}

test('manifest: the extension declaration', () => {
  assert.equal(manifest.id, 'playout');
  assert.equal(manifest.enabled, false);
  assert.equal(manifest.backend, 'backend.js');
  assert.deepEqual(manifest.http, ['/playout/whep']);
  assert.deepEqual(manifest.outputs, [{ id: 'view', channel: true, url: 'view.html?channel={channel}' }]);
  assert.deepEqual(Object.keys(manifest.contributes['rundown.cue']).sort(), ['layerOn', 'move', 'next', 'output', 'play', 'take']);
  const cue = manifest.contributes['rundown.cue'];
  assert.equal(cue.play.address, 'playout/{channel}/layer/{layer}/producer');
  assert.equal(cue.next.address, 'playout/{channel}/layer/{layer}/next');
  assert.equal(cue.take.address, '$command.playout.play');
  assert.equal(cue.layerOn.address, 'playout/{channel}/layer/{layer}/on');
  assert.equal(cue.move.address, 'playout/{channel}/layer/{layer}/transform');
  for (const id of ['play', 'next', 'layerOn', 'move']) assert.equal(cue[id].targets.layer.default, '10', `${id}: layer 10 until another is chosen`);
  assert.equal(cue.output.address, 'playout/{channel}/output/{output}/on');
  assert.equal(cue.output.targets.output.default, undefined, 'no output exists by default: it is chosen');
  for (const [id, item] of Object.entries(cue)) assert.ok(item.match && !item.match.includes('{'), `${id}: match uses *`);
});

test('manifest: every key pattern is declared, with readOnly and persist as in the key table', () => {
  const declared = Object.keys(manifest.properties);
  assert.deepEqual(declared.sort(), Object.keys(KEYS).sort());
  for (const [pattern, [readOnly, persist]] of Object.entries(KEYS)) {
    const s = manifest.properties[pattern];
    assert.equal(s.readOnly === true, readOnly, `${pattern} readOnly`);
    assert.equal(s.persist !== false, persist, `${pattern} persist`);
    assert.ok(s.titleKey, `${pattern} has a titleKey`);
  }
  // Each key resolves to its own declaration (no broader pattern shadows it).
  const entries = schemaEntries([manifest]);
  for (const pattern of declared) {
    const concrete = pattern.replace('channel/playout/*', 'channel/playout/main').replace(/\/\*\/layer\/\*\//, '/main/layer/10/').replace(/^playout\/\*\//, 'playout/main/').replace('/output/*', '/output/srt').replace('playout/input/*', 'playout/input/cam1');
    assert.equal(matchSchema(entries, 'kv', concrete)?.pattern, pattern, concrete);
  }
});

test('manifest: a layer plays at the speeds of a media transport', () => {
  const speed = manifest.properties['playout/*/layer/*/speed'];
  assert.deepEqual({ min: speed.minimum, max: speed.maximum }, MEDIA_SPEED);
});

test('graph: a number field takes exactly the values its schema allows', () => {
  const inputs = manifest.properties['playout/input/*'].properties;
  const outputs = manifest.properties['playout/*/output/*'].properties;
  const region = { regionWidth: 10, regionHeight: 10 };
  const cases = [
    ...['port', 'channels', 'payload'].map((field) => [inputRecordProblem, { kind: 'aes67' }, field, inputs[field]]),
    ...['frameRate'].map((field) => [inputRecordProblem, { kind: 'screen' }, field, inputs[field]]),
    ...['regionX', 'regionY'].map((field) => [inputRecordProblem, { kind: 'screen', ...region }, field, inputs[field]]),
    ...['width', 'height'].map((field) => [outputRecordProblem, { kind: 'screen' }, field, outputs[field]]),
  ];
  for (const [problemOf, record, field, { type, minimum, maximum }] of cases) {
    for (const ok of [minimum, maximum]) assert.equal(problemOf({ ...record, [field]: ok }), null, `${record.kind} ${field} ${ok}`);
    for (const bad of [minimum - 1, maximum + 1, String(minimum), ...(type === 'integer' ? [minimum + 0.5] : [])]) {
      assert.match(problemOf({ ...record, [field]: bad }) ?? '', new RegExp(`number from ${minimum} to ${maximum}$`), `${record.kind} ${field} ${JSON.stringify(bad)}`);
    }
  }
  const { maxLength } = inputs.window;
  assert.equal(inputRecordProblem({ kind: 'screen', window: 'x'.repeat(maxLength) }), null);
  assert.match(inputRecordProblem({ kind: 'screen', window: 'x'.repeat(maxLength + 1) }), new RegExp(`longer than ${maxLength} characters`));
});

test('manifest: commands, events and streams', () => {
  assert.deepEqual(Object.keys(manifest.commands).sort(), ['clear', 'cut', 'multiview', 'pause', 'play', 'record', 'stinger', 'stop', 'stopOutputs', 'stopRecording']);
  assert.deepEqual(manifest.commands.play.keys, ['a']);
  assert.equal(manifest.commands.play.scope, 'panel');
  assert.deepEqual(manifest.commands.cut.keys, ['c']);
  assert.equal(manifest.commands.cut.scope, 'panel');
  assert.equal(manifest.commands.stopOutputs.idempotent, true);
  assert.deepEqual(manifest.$defs.layerArg.properties.channel.type, 'string');
  assert.deepEqual(manifest.$defs.layerArg.properties.layer.type, 'integer');
  assert.deepEqual(manifest.$defs.layerArg.required, ['layer']);
  for (const id of ['cut', 'stop', 'pause', 'clear']) assert.equal(manifest.commands[id].input.$ref, '#/$defs/layerArg', id);
  for (const name of ['error', 'input', 'output', 'stinger']) assert.ok(manifest.events[name] && !manifest.events[name].key, `event/playout/${name}`);
  assert.equal(manifest.events.meter.key, 'playout/*/@meter');
  // A stinger is a compound take, so its command takes only the channel and its event carries the result.
  assert.deepEqual(Object.keys(manifest.commands.stinger.input.properties), ['channel']);
  assert.equal(manifest.commands.stinger.input.required, undefined);
  assert.deepEqual(manifest.commands.stinger.output.properties.state.enum, ['started']);
  assert.deepEqual(manifest.events.stinger.data.properties.state.enum, ['played', 'cancelled', 'failed']);
  assert.deepEqual(manifest.events.stinger.data.required, ['channel', 'state', 'file']);
  assert.deepEqual(manifest.properties['playout/*/stinger'].required, ['file']);
  const kinds = schemaEntries([manifest]).reduce((acc, e) => ({ ...acc, [e.kind]: (acc[e.kind] ?? 0) + 1 }), {});
  assert.deepEqual(kinds, { kv: 39, command: 8, event: 4, bus: 2 });
});

test('the input and output kind menus use the manifest enums and catalogs', () => {
  const inputs = manifest.properties['playout/input/*'].properties.kind.enum;
  const outputs = manifest.properties['playout/*/output/*'].properties.kind.enum;
  const menus = [
    [addableKinds(inputs, INPUT_KIND_UI).map((item) => item.kind), inputs.filter((kind) => !['page', 'media'].includes(kind))],
    [addableKinds(outputs, OUTPUT_KIND_UI).map((item) => item.kind), outputs],
  ];
  for (const [menu, expected] of menus) assert.deepEqual(menu, expected);
  for (const kind of new Set([...inputs, ...outputs])) for (const catalog of [en, sk]) assert.ok(catalog[`kind.${kind}`], `kind.${kind}`);
  for (const [ui, kinds] of [[INPUT_KIND_UI, inputs], [OUTPUT_KIND_UI, outputs]]) {
    for (const kind of Object.keys(ui.icons)) assert.ok(kinds.includes(kind), kind);
    for (const kind of ui.skip) assert.ok(kinds.includes(kind), kind);
  }
});

test('schemas: no oneOf/anyOf anywhere; a union is one object with a type enum', () => {
  for (const [node, path] of nodes(manifest)) {
    for (const k of ['oneOf', 'anyOf', 'allOf', 'not']) assert.ok(!(k in node), `${k} at ${path.join('.')}`);
  }
  const producer = manifest.$defs.producer;
  assert.deepEqual(producer.properties.type.enum, PRODUCER_TYPES);
  assert.deepEqual(producer.required, ['type']);
  assert.deepEqual(manifest.$defs.transition.properties.style.enum, [
    'cut', 'mix', 'dip', 'wipe', 'push', 'slide', 'sting',
    'glitch', 'flash', 'whipLeft', 'whipRight', 'punch', 'pixelate', 'zoomBlur', 'spin', 'roll', 'negative', 'ripple',
  ]);
  assert.deepEqual(manifest.$defs.easing.enum, [...EASINGS]);
});

test('schemas: every $ref is local and resolves', () => {
  let refs = 0;
  for (const [node, path] of nodes(manifest)) {
    if (typeof node.$ref !== 'string') continue;
    refs++;
    assert.ok(node.$ref.startsWith('#/$defs/'), `${path.join('.')}: ${node.$ref}`);
    assert.ok(resolveRef(node.$ref, { $defs: manifest.$defs }), `${path.join('.')}: ${node.$ref} resolves`);
  }
  assert.ok(refs > 10, `${refs} refs`);
  for (const e of schemaEntries([manifest])) assert.ok(deref(e.schema, e.root) && !deref(e.schema, e.root).$ref, `${e.kind} ${e.pattern}`);
});

test('locales: every titleKey, descriptionKey, enum label and declaration title exists in en and sk', () => {
  const keys = new Set(['name', 'description']);
  for (const [node] of nodes(withManifestKeys(manifest))) if (node.titleKey) keys.add(node.titleKey);
  for (const [node] of nodes(manifest)) {
    for (const k of ['titleKey', 'descriptionKey']) if (typeof node[k] === 'string') keys.add(node[k]);
    if (node['x-ui']?.labels) for (const label of Object.values(node['x-ui'].labels)) keys.add(label);
  }
  for (const id of Object.keys(manifest.commands)) keys.add(`commands.${id}`).add(`commands.${id}.description`);
  for (const o of manifest.outputs) keys.add(`outputs.${o.id}`);
  for (const id of Object.keys(manifest.contributes['rundown.cue'])) keys.add(`contributes.rundown.cue.${id}`);
  for (const id of ['layers', 'switcher', 'multiview', 'inputs', 'outputs', 'audio', 'channels']) keys.add(`panels.${id}`);
  for (const key of keys) {
    assert.ok(typeof en[key] === 'string' && en[key], `en: ${key}`);
    assert.ok(typeof sk[key] === 'string' && sk[key], `sk: ${key}`);
  }
  assert.deepEqual(Object.keys(sk).sort(), Object.keys(en).sort(), 'en and sk carry the same keys');
});

test('reserved ids: the SDK guard reserves only the reserved channel ids', () => {
  const reserved = reservedChannelIds(manifest);
  for (const id of reserved) assert.ok(['input', 'recording', 'thumb'].includes(id), `unexpected reserved id ${id}`);
  assert.ok(reserved.has('input') && reserved.has('recording'), JSON.stringify([...reserved]));
});

test('input ids: channel-key collisions and malformed ids are refused', () => {
  const schemas = createSchemas(manifest);
  for (const id of ['master', 'masterMute', 'masterProcessor', 'live', 'stinger', 'output', 'layer']) {
    assert.equal(keyProblem(`playout/input/${id}`)?.code, 'reserved', id);
    assert.equal(keyProblem(`playout/input/${id}/status`)?.code, 'reserved', `${id}/status`);
    assert.equal(writeProblem(schemas, `playout/input/${id}`, {})?.code, 'reserved', id);
  }
  // These addresses really do collide with channel schemas; reserving them avoids different client-side matches.
  assert.equal(matchSchema(schemas.entries, 'kv', 'playout/input/stinger').pattern, 'playout/*/stinger');
  const collisions = schemas.entries.filter((e) => e.kind === 'kv' && matchKey(e.pattern, 'playout/input/output/status')).map((e) => e.pattern);
  assert.ok(collisions.includes('playout/input/*/status') && collisions.includes('playout/*/output/*'));
  assert.equal(keyProblem('playout/input/a=b')?.code, 'invalid-id');
  assert.equal(keyProblem('playout/input/cam1'), null);
  // live also matches the read-only channel record, so the SDK refuses a client write before the backend sees it.
  assert.equal(matchSchema(schemas.entries, 'kv', 'playout/input/live').schema.readOnly, true);
  assert.equal(writeProblem(schemas, 'playout/input/master', -6)?.code, 'reserved');
  assert.equal(keyProblem('playout/main/layer/0/on')?.code, 'invalid-id');
  assert.equal(keyProblem('playout/main/layer/10/on'), null);
  assert.equal(keyProblem('playout/main/output/a=b')?.code, 'invalid-id');
});

test('producers: the fields per type, null and the schema subset', () => {
  const schemas = createSchemas(manifest);
  const ok = [
    null,
    { type: 'color', color: '#000000' },
    { type: 'media', file: 'ograf/media/clip.mp4', transition: { style: 'mix', duration: 0.5, easing: 'easeInOutSine' } },
    { type: 'page', url: '/ograf/renderer.html', width: 1920, height: 1080, frameRate: 50 },
    { type: 'input', input: 'cam1' },
    { type: 'route', channel: 'aux', layer: 1 },
  ];
  for (const p of ok) assert.equal(writeProblem(schemas, 'playout/main/layer/10/producer', p), null, JSON.stringify(p));
  assert.equal(writeProblem(schemas, 'playout/main/layer/10/next', { type: 'input', input: 'cam1', auto: true }), null);
  const bad = ['loud', 3, { color: '#000000' }, { type: 'gif' }, { type: 'media' }, { type: 'color', color: 'red' }, { type: 'transport', live: 'media/program/live' }, { type: 'route', channel: 'aux', layers: [1, 9] }, { type: 'color', color: '#000000', transition: { style: 'zoom', duration: 1, easing: 'linear' } }];
  for (const p of bad) assert.ok(writeProblem(schemas, 'playout/main/layer/10/producer', p), JSON.stringify(p));
  assert.ok(producerProblem({ type: 'page' }));
  // A page input is an output page opened in the engine browser; it needs a URL.
  const pageInput = { name: 'Gfx', order: 0, kind: 'page', audio: { gain: 0, delay: 0 }, pageUrl: '/n/ograf/renderer.html?renderer=main', width: 1280, height: 720, frameRate: 25 };
  assert.equal(writeProblem(schemas, 'playout/input/gfx', pageInput), null);
  assert.equal(writeProblem(schemas, 'playout/input/gfx', { ...pageInput, pageUrl: '' })?.code, 'invalid');
});

test('outputs and inputs: an invalid SRT or RTMP URI is refused at the write', () => {
  const schemas = createSchemas(manifest);
  const out = (over) => ({ name: 'Out', kind: 'stream', uri: 'srt://127.0.0.1:9000', mode: 'listener', video: { bitrate: 6000, keyint: 50 }, audio: { bitrate: 128 }, ...over });
  const write = (value) => writeProblem(schemas, 'playout/main/output/pgm', value);
  assert.equal(write(out()), null);
  assert.equal(write(out({ uri: 'srt://127.0.0.1:9000?latency' }))?.code, 'invalid');
  assert.match(write(out({ uri: 'srt://127.0.0.1:9000?latency' })).message, /no value/);
  assert.equal(write(out({ uri: 'srt://:9000', mode: 'caller' }))?.code, 'invalid');
  assert.equal(write(out({ uri: 'srt://:9000', mode: 'rendezvous' }))?.code, 'invalid');
  assert.equal(write(out({ uri: 'srt://0.0.0.0:9000', mode: 'rendezvous', autoReconnect: false, waitForConnection: false, latency: 0.25, passphrase: '0123456789', pbkeylen: 32 })), null);
  assert.equal(write(out({ passphrase: 'short' }))?.code, 'invalid', 'the builder’s libsrt 10–79 rule');
  assert.equal(write(out({ pbkeylen: 20 }))?.code, 'invalid', 'the manifest enum');
  assert.equal(write(out({ mode: 'auto', uri: 'rtmp://host/app', key: 'k' })), null);
  assert.equal(write(out({ uri: 'rtmp:///app' }))?.code, 'invalid');
  const input = (over) => ({ name: 'Cam', order: 0, kind: 'stream', uri: 'srt://127.0.0.1:9000', audio: { gain: 0, delay: 0 }, ...over });
  const inWrite = (value) => writeProblem(schemas, 'playout/input/cam1', value);
  assert.equal(inWrite(input()), null);
  assert.equal(inWrite(input({ mode: 'rendezvous', pbkeylen: 16, passphrase: '0123456789' })), null);
  assert.equal(inWrite(input({ mode: 'caller', uri: 'srt://:9000' }))?.code, 'invalid', 'a caller needs a host');
  assert.equal(inWrite(input({ uri: 'srt://:9000' })), null, 'no host: it listens on every interface');
  assert.equal(inWrite(input({ uri: 'srt://host:9000?latency' }))?.code, 'invalid');
  // NDI and DeckLink are validated at the write too, not only at graph build.
  assert.equal(write(out({ uri: 'ndi://Studio Program' })), null);
  assert.match(write(out({ uri: 'ndi://' }))?.message, /needs a name/);
  assert.equal(write(out({ uri: 'ndi://x', stream: 'audio' })), null);
  assert.match(write(out({ uri: 'ndi://x', stream: 'both' }))?.message, /stream/);
  assert.equal(write(out({ kind: 'decklink', decklinkMode: '1080p25', audioChannels: 8, keyer: 'internal' })), null);
  assert.match(write(out({ kind: 'decklink', decklinkMode: '1080p27' }))?.message, /decklinkMode/);
  assert.match(write(out({ kind: 'decklink', deviceNumber: -1 }))?.message, /deviceNumber/);
  assert.match(write(out({ kind: 'decklink', keyer: 'hardware' }))?.message, /keyer/);
  assert.equal(inWrite(input({ uri: 'ndi://HOST (Camera)', bandwidth: 10 })), null);
  assert.match(inWrite(input({ uri: 'ndi://' }))?.message, /needs a name/);
  assert.match(inWrite(input({ uri: 'ndi://x', bandwidth: 101 }))?.message, /bandwidth/);
  assert.match(inWrite(input({ kind: 'decklink', audioChannels: 4 }))?.message, /audioChannels/);
  const screen = { name: 'Desk', order: 0, kind: 'screen', display: 0, cursor: true, regionX: 0, regionY: 0, regionWidth: 0, regionHeight: 0, audio: { gain: 0, delay: 0 } };
  assert.equal(inWrite(screen), null);
  assert.equal(inWrite({ ...screen, window: '0x1A2B' }), null);
  assert.equal(inWrite({ ...screen, regionX: 10, regionY: 20, regionWidth: 400, regionHeight: 300 }), null);
  assert.match(inWrite({ ...screen, regionWidth: 400 })?.message, /regionHeight/);
  assert.match(inWrite({ ...screen, window: '1', regionWidth: 400, regionHeight: 300 })?.message, /not both/);
  assert.match(inWrite({ ...screen, cursor: 'yes' })?.message, /cursor/);
  const aes = { name: 'AES', order: 1, kind: 'aes67', address: '239.69.1.1', port: 5004, encoding: 'L24', channels: 8, sampleRate: 48000, payload: 96, latency: 0.01, multicastIface: 'en0', audio: { gain: 0, delay: 0 } };
  assert.equal(inWrite(aes), null);
  assert.match(inWrite({ ...aes, address: 'not-an-ip' })?.message, /address/);
  assert.match(inWrite({ ...aes, port: 70000 })?.message, /port/);
  assert.match(inWrite({ ...aes, encoding: 'L32' })?.message, /encoding/);
  assert.match(inWrite({ ...aes, channels: 33 })?.message, /channels/);
  assert.match(inWrite({ ...aes, sampleRate: 32000 })?.message, /sampleRate/);
  assert.match(inWrite({ ...aes, payload: 95 })?.message, /payload/);
  assert.match(inWrite({ ...aes, multicastIface: 'en0 en1' })?.message, /multicastIface/);
});

test('channels: main is seeded and validates', () => {
  const seeded = seedChannels(manifest.config.channels);
  assert.deepEqual(Object.keys(seeded), ['main']);
  assert.deepEqual(seeded.main, { name: 'Program', width: 1920, height: 1080, frameRate: 60, sampleRate: 48000, audioChannels: 2, background: '#000000', tally: true, order: 0 });
  const e = matchSchema(schemaEntries([manifest]), 'kv', 'channel/playout/main');
  assert.deepEqual(validate(seeded.main, e.schema, e.root), []);
  assert.deepEqual(Object.keys(seedChannels(undefined)), ['main']);
});

test('playout/@schema: producer fields per type, the pickers and the catalog', () => {
  const state = { inputs: [['cam2', { name: 'Cam 2', order: 1, kind: 'stream' }], ['cam1', { name: 'Cam 1', order: 0, kind: 'stream' }]], channels: [['main', { name: 'Program', order: 0 }]], devices: [{ id: 'dev0', name: 'FaceTime', class: 'Video/Source', caps: ['video/x-raw,width=1920,height=1080,framerate=30/1', 'video/x-raw,width=1280,height=720,framerate=60/1', 'video/x-raw,width=1080,height=1920,framerate=30/1'] }], layers: new Map([['main', new Map([['10', new Set(['producer'])], ['2', new Set(['on'])]])]]), media: [['main', { name: 'Playback', order: 0 }]] };
  const address = 'playout/main/layer/10/producer';
  const all = schemaReply(manifest, { address, actions: [] }, state);
  assert.equal(all.extId, 'playout');
  assert.deepEqual(all.dependsOn, [address]);
  assert.deepEqual(all.schema.properties.input.enum, ['cam1', 'cam2']);
  assert.deepEqual(all.schema.properties.channel.enum, ['main']);
  assert.ok(!('auto' in all.schema.properties), 'auto only on next');
  assert.ok(all.root.$defs.transition, 'the root resolves the transition');
  const input = schemaReply(manifest, { address, actions: [{ address, value: { type: 'input' } }] }, state).schema;
  assert.deepEqual(Object.keys(input.properties).sort(), ['input', 'transition', 'type']);
  assert.deepEqual(input.required, ['type', 'input']);
  const next = schemaReply(manifest, { address: 'playout/main/layer/10/next', actions: [{ address: 'playout/main/layer/10/next', value: { type: 'page' } }] }, state).schema;
  assert.deepEqual(Object.keys(next.properties).sort(), ['auto', 'frameRate', 'height', 'transition', 'type', 'url', 'width']);
  const rec = schemaReply(manifest, { address: 'playout/input/cam1' }, state).schema;
  assert.deepEqual(rec.properties.device.enum, ['dev0']);
  assert.deepEqual(rec.properties.deviceMode.enum, ['1920x1080@30', '1280x720@60', '1080x1920@30']);
  assert.deepEqual(rec.properties.channel.enum, ['main'], 'the media channel picker');
  assert.equal(schemaReply(manifest, { address: 'playout/input/master' }, state), null);
  assert.equal(schemaReply(manifest, { address: 'playout/main/master' }, state), null);
  const cat = schemaReply(manifest, {}, state);
  assert.deepEqual(cat.inputs.map((i) => i.id), ['cam1', 'cam2']);
  assert.deepEqual(cat.channels, [{ id: 'main', name: 'Program', layers: [2, 10] }]);
  assert.deepEqual(cat.devices, [{ id: 'dev0', name: 'FaceTime', class: 'Video/Source', modes: ['1920x1080@30', '1280x720@60', '1080x1920@30'] }]);
  assert.deepEqual(cat.media, [{ id: 'main', name: 'Playback' }]);
  assert.deepEqual(Object.keys(cat.producers), PRODUCER_TYPES);
});

test('playout/@sources: the channels and then the inputs as WHEP targets, by name or id', () => {
  const state = { channels: [['multi', { name: 'Multiview', order: 1 }], ['main', { name: 'Program', order: 0 }]], inputs: [['cam2', { name: 'Kamera vľavo', order: 1 }], ['cam1', { order: 0 }]] };
  const values = (req) => sourceChoices(req, state).items.map((it) => it.value);
  assert.deepEqual(values(), ['main', 'multi', 'input/cam1', 'input/cam2']);
  assert.deepEqual(sourceChoices({ q: 'VLAVO kam' }, state).items, [{ value: 'input/cam2', label: 'Kamera vľavo', hint: 'input/cam2', icon: 'sources' }]);
  assert.deepEqual(values({ q: 'input/' }), ['input/cam1', 'input/cam2']);
  assert.deepEqual(values({ limit: 1 }), ['main']);
  assert.deepEqual(sourceChoices(), { items: [] });
});

// ── the backend on an in-memory KV (the SDK's params/channels pipeline, no hub) ──

/** An in-memory stand-in for the bus KV: ordered asynchronous watch deliveries, revisions, replay, CAS. */
function fakeKv() {
  const store = new Map();
  const revs = new Map();
  const watchers = new Set();
  let rev = 0;
  const deliver = (key, value, revision) => {
    for (const w of watchers) if (matchKey(w.pattern, key)) queueMicrotask(() => w.fn(key, value, { operation: value === undefined ? 'DEL' : 'PUT', revision, initial: false }));
  };
  const put = async (key, value, { create } = {}) => {
    if (create && store.has(key)) throw Object.assign(new Error(`${key} exists`), { code: 'exists' });
    store.set(key, structuredClone(value));
    const revision = ++rev;
    revs.set(key, revision);
    deliver(key, structuredClone(value), revision);
    return { ok: true, revision };
  };
  const remove = async (key) => {
    store.delete(key);
    const revision = ++rev;
    revs.set(key, revision);
    deliver(key, undefined, revision);
    return { ok: true, revision };
  };
  return {
    stored: store,
    put,
    delete: remove,
    // The owner's direct writes (sdk/node/host.js ownerKv).
    store: (key, value) => (value === undefined ? remove(key) : put(key, value)),
    fetch: async (key) => structuredClone(store.get(key)),
    keys: async (pattern) => [...store.keys()].filter((k) => matchKey(pattern, k)),
    watch(pattern, fn) {
      const w = { pattern, fn };
      const initial = [...store].filter(([k]) => matchKey(pattern, k)).map(([k, v]) => [k, structuredClone(v), revs.get(k)]);
      let resolve;
      const ready = new Promise((r) => (resolve = r));
      queueMicrotask(() => {
        for (const [k, v, revision] of initial) fn(k, v, { operation: 'PUT', revision, initial: true });
        watchers.add(w);
        resolve();
      });
      const off = () => watchers.delete(w);
      off.ready = ready;
      return off;
    },
  };
}

const settle = () => new Promise((r) => setTimeout(r, 20));

async function startBackend(seed = {}, kv = fakeKv()) {
  for (const [k, v] of Object.entries(seed)) await kv.put(k, v);
  const events = [];
  const ev = { error: (name, message, fields = {}) => events.push({ name, message: message instanceof Error ? message.message : message, code: fields.code ?? message?.code, address: fields.address }), emit() {}, info() {}, warn() {} };
  const params = createParams({ id: 'playout', kv, events: ev, properties: manifest.properties, $defs: manifest.$defs, warn: () => {} });
  const served = new Map();
  const bus = {
    subscribe: () => () => {},
    now: () => Date.now(),
    publish() {},
    // One agent, `za`, is up: the ext/gst/<agent> records it wrote count (public/agent-records.js).
    alive(pattern, fn) {
      if (pattern === 'svc/studio-agent/*') fn('svc/studio-agent/za', true);
      const off = () => {};
      off.ready = Promise.resolve();
      return off;
    },
    serve(key, fn) {
      served.set(key, fn);
      const stop = () => served.delete(key);
      stop.ready = Promise.resolve();
      return stop;
    },
  };
  const commands = { registerAll: async () => {} }; // the commands are not under test here
  const ctx = { config: manifest.config, bus, kv, params, commands, events: ev, log: () => {}, warn: () => {} };
  const { activate } = await import('../backend.js');
  const stop = await activate(ctx);
  await params.start();
  await settle();
  // A client's write: a set request to the owner.
  const request = (key, value) => params.request(key, value);
  return { kv, events, served, stop, params, request };
}

test('backend: seeds main, refuses an invalid volume, a reserved input id and a read-only key', async () => {
  const b = await startBackend({ 'ext/gst/test': { enabled: false, status: 'disabled', restarts: 0, rev: 1, zid: 'za' } });
  assert.equal(b.kv.stored.get('channel/playout/main')?.tally, true);

  await b.request('playout/main/layer/10/volume', -6);
  await assert.rejects(b.request('playout/main/layer/10/volume', 'loud'), (err) => err.code === 'invalid');
  assert.equal(b.kv.stored.get('playout/main/layer/10/volume'), -6, 'the refused value is never written');

  // What the schema cannot say is checked by the backend: a producer without its field.
  await assert.rejects(b.request('playout/main/layer/10/producer', { type: 'media' }), (err) => err.code === 'invalid');
  assert.equal(b.kv.stored.has('playout/main/layer/10/producer'), false);
  await b.request('playout/main/layer/10/producer', { type: 'color', color: '#202020' });
  assert.deepEqual(b.kv.stored.get('playout/main/layer/10/producer'), { type: 'color', color: '#202020' });

  await assert.rejects(b.request('playout/input/master', -3), (err) => err.code === 'invalid' && /reserved/.test(err.message));
  await assert.rejects(b.request('playout/input/live', { layers: [], onAir: [], next: [] }), (err) => err.code === 'read-only');
  await b.request('playout/input/cam1', { name: 'Cam 1', order: 0, kind: 'stream', audio: { gain: 0, delay: 0 }, uri: 'srt://127.0.0.1:9000' });
  await settle();
  assert.equal(b.kv.stored.has('playout/input/master'), false);
  assert.equal(b.kv.stored.get('playout/input/cam1')?.kind, 'stream');

  // The reserved channel ids, through the SDK guard.
  await assert.rejects(b.request('channel/playout/input', { name: 'Nope' }), (err) => err.code === 'invalid');
  assert.equal(b.kv.stored.has('channel/playout/input'), false);

  // playout/@schema answers from the live state.
  const cat = await b.served.get('playout/@schema')({});
  assert.deepEqual(cat.inputs.map((i) => i.id), ['cam1']);
  assert.deepEqual(cat.channels, [{ id: 'main', name: 'Program', layers: [10] }]);
  b.stop();
});

test('backend: an NDI record without the runtime is unavailable, emits ndi-runtime, and the channel keeps running', async () => {
  const b = await startBackend({
    'ext/gst/test': { enabled: true, status: 'running', restarts: 0, rev: 1, zid: 'za' },
    'gst/main/status': { version: '0.1.0', gstreamer: '1.28.9', gpu: { backend: 'metal', adapter: 'Apple M', software: false }, browser: null, elements: {}, encoders: { video: [], audio: [] } },
    'playout/input/cam': { name: 'Camera', order: 0, kind: 'stream', audio: { gain: 0, delay: 0 }, uri: 'ndi://HOST (Camera)', always: true },
  });
  await settle();
  const status = b.kv.stored.get('playout/input/cam/status');
  assert.equal(status?.state, 'unavailable');
  assert.match(status?.error, /ndisrc/);
  const event = b.events.find((e) => e.code === 'ndi-runtime');
  assert.ok(event, 'event/playout/error carries the runtime code');
  assert.equal(event.address, 'playout/input/cam');
  assert.ok(b.kv.stored.has('gst/main/channel/main'), 'the channel still has its graph');
  assert.equal(b.kv.stored.has('gst/main/producer/in=cam'), false, 'the NDI graph is not written');
  // A write with an invalid NDI field is refused at the write, before any graph.
  await assert.rejects(
    b.request('playout/input/cam', { name: 'Camera', order: 0, kind: 'stream', audio: { gain: 0, delay: 0 }, uri: 'ndi://HOST (Camera)', bandwidth: 200, always: true }),
    (err) => err.code === 'invalid',
  );
  assert.equal(b.kv.stored.get('playout/input/cam')?.bandwidth, undefined, 'the invalid record is never written');
  b.stop();
});
