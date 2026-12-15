/**
 * gdtf.test.mjs — the GDTF importer's tests: server/gdtf.js with its zip.js and
 * xml.js helpers.
 *
 * Ports every case of ext/dmx/engine/src/server/test_gdtf.c (the packages are the
 * same XML, built as stored ZIPs), the GDTF expectations of the 'dmx/@import'
 * subtest in ext/dmx/test/host.test.mjs as committed (its GDTF_XML and PNG, against its rig),
 * and the behaviour the C had and this port keeps or fixes on purpose.
 *
 * Run: node --test ext/dmx-files/test
 */
import assert from 'node:assert/strict';
import { Buffer } from 'node:buffer';
import fs from 'node:fs';
import test from 'node:test';
import zlib from 'node:zlib';
import { importGdtf, mediaSanitize, mediaSanitizePrefix } from '../server/gdtf.js';
import { readZipEntry } from '../server/zip.js';
import { decodeEntities, xmlAttr, xmlNext, xmlOpen, xmlTextCopy } from '../server/xml.js';

// @fixtures:begin
// Synthetic packages for the tests below; each builds the bytes of one .gdtf file.
// Only Buffer and zlib are used from the outside.

const XML_SPOT_A = [
  '<?xml version="1.0" encoding="UTF-8"?>',
  '<GDTF DataVersion="1.2">',
  ' <FixtureType Name="Spot &quot;X&quot;" Manufacturer="M&amp;M Lights"',
  '              FixtureTypeID="308EA87D-7164-42DE-8106-A6D273F57A51">',
  '  <AttributeDefinitions>',
  '   <FeatureGroups>',
  '    <FeatureGroup Name="Dim" Pretty="Dimmer"><Feature Name="Dimmer"/></FeatureGroup>',
  '    <FeatureGroup Name="Clr" Pretty="Color"><Feature Name="ColorAdd"/></FeatureGroup>',
  '    <FeatureGroup Name="Pos" Pretty="Position"><Feature Name="PanTilt"/></FeatureGroup>',
  '    <FeatureGroup Name="Gbo" Pretty="Gobo"><Feature Name="Gobo1"/></FeatureGroup>',
  '    <FeatureGroup Name="Bm" Pretty="Beam"><Feature Name="Zoom"/></FeatureGroup>',
  '    <FeatureGroup Name="Atm" Pretty="Atmospherics"><Feature Name="Fog"/></FeatureGroup>',
  '   </FeatureGroups>',
  '   <Attributes>',
  '    <Attribute Name="Dimmer" Feature="Dim.Dimmer"/>',
  '    <Attribute Name="ColorAdd_RGB" Feature="Clr.ColorAdd"/>',
  '    <Attribute Name="ColorAdd_R" Feature="Clr.ColorAdd"/>',
  '    <Attribute Name="ColorAdd_G" Feature="Clr.ColorAdd"/>',
  '    <Attribute Name="ColorAdd_B" Feature="Clr.ColorAdd"/>',
  '    <Attribute Name="Pan" Feature="Pos.PanTilt"/>',
  '    <Attribute Name="Tilt" Feature="Pos.PanTilt"/>',
  '    <Attribute Name="Gobo1" Feature="Gbo.Gobo1"/>',
  '    <Attribute Name="Zoom" Feature="Bm.Zoom"/>',
  '    <Attribute Name="Strobe" Feature="Bm.Strobe"/>',
  '    <Attribute Name="Fog" Feature="Atm.Fog"/>',
  '   </Attributes>',
  '  </AttributeDefinitions>',
  '  <Wheels><Wheel Name="Gobo Wheel"><Slot Name="Open"/><Slot Name="Gobo A" MediaFileName="goboa"/></Wheel></Wheels>',
  '',
].join('\n');
const XML_SPOT_STD = [
  '  <DMXModes>',
  '   <DMXMode Name="Standard">',
  '    <DMXChannels>',
  '     <DMXChannel Offset="1" Default="0/1"><LogicalChannel Attribute="Dimmer" Master="Grand"><ChannelFunction DMXFrom="0/1" Name="Dim" Default="0/1"/></LogicalChannel></DMXChannel>',
  '     <DMXChannel Offset="2,3,4" Default="0/1"><LogicalChannel Attribute="ColorAdd_RGB"><ChannelFunction Attribute="ColorAdd_R" DMXFrom="0/1" Name="Red" Default="0/1"/><ChannelFunction Attribute="ColorAdd_G" DMXFrom="85/1" Name="Green" Default="0/1"/><ChannelFunction Attribute="ColorAdd_B" DMXFrom="170/1" Name="Blue" Default="0/1"/></LogicalChannel></DMXChannel>',
  '     <DMXChannel Offset="5,6" Default="128/1"><LogicalChannel Attribute="Pan"><ChannelFunction DMXFrom="0/1" Name="Pan" Default="128/1" PhysicalFrom="-270" PhysicalTo="270"/></LogicalChannel></DMXChannel>',
  '     <DMXChannel Offset="7,8" Default="128/1"><LogicalChannel Attribute="Tilt"><ChannelFunction DMXFrom="0/1" Name="Tilt" Default="128/1"/></LogicalChannel></DMXChannel>',
  '     <DMXChannel Offset="9" Default="0/1"><LogicalChannel Attribute="Gobo1"><ChannelFunction DMXFrom="0/1" Name="Gobo 1" Default="0/1"><ChannelSet Name="Open" DMXFrom="0/1"/><ChannelSet Name="Gobo A" DMXFrom="10/1"/><ChannelSet Name="Gobo B" DMXFrom="30/1"/></ChannelFunction></LogicalChannel></DMXChannel>',
  '     <DMXChannel Offset="10" Default="128/1"><LogicalChannel Attribute="Zoom"><ChannelFunction DMXFrom="0/1" Name="Zoom" Default="128/1"/></LogicalChannel></DMXChannel>',
  '    </DMXChannels>',
  '   </DMXMode>',
  '',
].join('\n');
const XML_SPOT_EXT = [
  '   <DMXMode Name="Extended">',
  '    <DMXChannels>',
  '     <DMXChannel Offset="1" Default="0/1"><LogicalChannel Attribute="Dimmer"><ChannelFunction DMXFrom="0/1" Name="Dim"/></LogicalChannel></DMXChannel>',
  '     <DMXChannel Offset="2,3,4"><LogicalChannel Attribute="ColorAdd_RGB"><ChannelFunction Attribute="ColorAdd_R" DMXFrom="0/1" Name="Red"/><ChannelFunction Attribute="ColorAdd_G" DMXFrom="85/1" Name="Green"/><ChannelFunction Attribute="ColorAdd_B" DMXFrom="170/1" Name="Blue"/></LogicalChannel></DMXChannel>',
  '     <DMXChannel Offset="5,6"><LogicalChannel Attribute="Pan"><ChannelFunction DMXFrom="0/1" Name="Pan" Default="128/1"/></LogicalChannel></DMXChannel>',
  '     <DMXChannel Offset="7,8"><LogicalChannel Attribute="Tilt"><ChannelFunction DMXFrom="0/1" Name="Tilt" Default="128/1"/></LogicalChannel></DMXChannel>',
  '     <DMXChannel Offset="None" Default="0/1"><LogicalChannel Attribute="Dimmer"><ChannelFunction DMXFrom="0/1" Name="Virtual Dim"/></LogicalChannel></DMXChannel>',
  '     <DMXChannel DMXBreak="2" Offset="1" Default="0/1"><LogicalChannel Attribute="Strobe"><ChannelFunction DMXFrom="0/1" Name="Strobe"/></LogicalChannel></DMXChannel>',
  '     <DMXChannel Offset="11" Default="0/1"><LogicalChannel Attribute="Fog"><ChannelFunction DMXFrom="0/1" Name="Fog"/></LogicalChannel></DMXChannel>',
  '    </DMXChannels>',
  '   </DMXMode>',
  '  </DMXModes>',
  ' </FixtureType>',
  '</GDTF>',
  '',
].join('\n');
const XML_BAD = [
  '<?xml version="1.0"?>',
  '<GDTF><FixtureType Name="Broken><DMXModes></GDTF>',
].join('\n');
const XML_EMPTY = [
  '<GDTF><FixtureType Name="E" Manufacturer="M"></FixtureType></GDTF>',
].join('\n');
const ENT_DOC = [
  '<A Name="AT&amp;T &amp; Sons &#x26; Co.&#65; b&x;y">t&amp;t</A>',
].join('\n');
const GDTF_XML = [
  '<?xml version="1.0" encoding="UTF-8"?>',
  '<GDTF DataVersion="1.2">',
  ' <FixtureType Name="Test Spot" Manufacturer="Acme" Thumbnail="thumb" FixtureTypeID="308EA87D-7164-42DE-8106-A6D273F57A52">',
  '  <AttributeDefinitions>',
  '   <FeatureGroups>',
  '    <FeatureGroup Name="Dim" Pretty="Dimmer"><Feature Name="Dimmer"/></FeatureGroup>',
  '    <FeatureGroup Name="Gbo" Pretty="Gobo"><Feature Name="Gobo1"/></FeatureGroup>',
  '   </FeatureGroups>',
  '   <Attributes>',
  '    <Attribute Name="Dimmer" Feature="Dim.Dimmer"/>',
  '    <Attribute Name="Gobo1" Feature="Gbo.Gobo1"/>',
  '   </Attributes>',
  '  </AttributeDefinitions>',
  '  <Wheels><Wheel Name="Gobo Wheel"><Slot Name="Open"/><Slot Name="Gobo A" MediaFileName="goboa"/></Wheel></Wheels>',
  '  <DMXModes>',
  '   <DMXMode Name="Standard">',
  '    <DMXChannels>',
  '     <DMXChannel Offset="1" Default="0/1"><LogicalChannel Attribute="Dimmer"><ChannelFunction DMXFrom="0/1" Name="Dim" Default="0/1"/></LogicalChannel></DMXChannel>',
  '     <DMXChannel Offset="2" Default="0/1"><LogicalChannel Attribute="Gobo1"><ChannelFunction DMXFrom="0/1" Name="Gobo 1" Default="0/1"><ChannelSet Name="Open" DMXFrom="0/1"/><ChannelSet Name="Gobo A" DMXFrom="10/1"/></ChannelFunction></LogicalChannel></DMXChannel>',
  '    </DMXChannels>',
  '   </DMXMode>',
  '  </DMXModes>',
  ' </FixtureType>',
  '</GDTF>',
  '',
].join('\n');

const PNG = Buffer.from('89504e470d0a1a0a0000000d49484452000000010000000108060000001f15c4890000000d49444154789c6360000000000500010d0a2db40000000049454e44ae426082', 'hex');

/** A ZIP entry to be deflated (default: stored). `usize`, `body` override the
    declared size and the compressed bytes, to build broken entries. */
function deflated(data, extra = {}) {
  return { data, method: 8, ...extra };
}

/** A stored ZIP of `files` (name → data). Values may be deflated() specs. */
function zipOf(files) {
  const locals = [];
  const central = [];
  let offset = 0;
  for (const [name, value] of Object.entries(files)) {
    const spec = value !== null && typeof value === 'object' && !Buffer.isBuffer(value) ? value : { data: value };
    const raw = Buffer.from(spec.data);
    const method = spec.method ?? 0;
    const body = spec.body ?? (method === 8 ? zlib.deflateRawSync(raw) : raw);
    const usize = spec.usize ?? raw.length;
    const fname = Buffer.from(name);
    const crc = zlib.crc32(raw);
    const local = Buffer.alloc(30);
    local.writeUInt32LE(0x04034b50, 0);
    local.writeUInt16LE(20, 4);
    local.writeUInt16LE(method, 8);
    local.writeUInt32LE(crc, 14);
    local.writeUInt32LE(body.length, 18);
    local.writeUInt32LE(usize, 22);
    local.writeUInt16LE(fname.length, 26);
    const cen = Buffer.alloc(46);
    cen.writeUInt32LE(0x02014b50, 0);
    cen.writeUInt16LE(20, 4);
    cen.writeUInt16LE(20, 6);
    cen.writeUInt16LE(method, 10);
    cen.writeUInt32LE(crc, 16);
    cen.writeUInt32LE(body.length, 20);
    cen.writeUInt32LE(usize, 24);
    cen.writeUInt16LE(fname.length, 28);
    cen.writeUInt32LE(offset, 42);
    locals.push(local, fname, body);
    central.push(cen, fname);
    offset += 30 + fname.length + body.length;
  }
  const cd = Buffer.concat(central);
  const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50, 0);
  end.writeUInt16LE(Object.keys(files).length, 8);
  end.writeUInt16LE(Object.keys(files).length, 10);
  end.writeUInt32LE(cd.length, 12);
  end.writeUInt32LE(offset, 16);
  return Buffer.concat([...locals, cd, end]);
}

const fam = (name, blend, reactGm) => ({ name, blend, reactGm });
const ct = (name, family, blend, reactGm, defaultValue = 0) => ({ name, family, blend, reactGm, defaultValue });
const ftRec = (name) => ({ name, image: '', gobos: [], channels: [] });

/** Show states the import runs against: the test_gdtf.c seeds, the host test's rig,
    and filled tables that hit the model caps (32 families, 256 channel types, 128 fixture types). */
const SEEDS = {
  none: () => ({}),
  reuse: () => ({
    families: new Map([[1, fam('Dimmers', 'htp', true)], [2, fam('Color', 'ltp', false)], [3, fam('Position', 'ltp', false)]]),
    channelTypes: new Map([
      [1, ct('intensity', 1, 'htp', true)],
      [2, ct('red', 2, 'ltp', false)],
      [3, ct('green', 2, 'ltp', false)],
      [4, ct('blue', 2, 'ltp', false)],
      [5, ct('pan', 3, 'ltp', false, 0.5)],
      [6, ct('tilt', 3, 'ltp', false, 0.5)],
    ]),
  }),
  'host-rig': () => ({
    families: new Map([[1, fam('Dimmers', 'htp', true)], [2, fam('Color', 'ltp', false)]]),
    channelTypes: new Map([
      [1, ct('Intensity', 1, 'htp', true)],
      [2, ct('Red', 2, 'ltp', false)],
      [3, ct('Green', 2, 'ltp', false)],
      [4, ct('Blue', 2, 'ltp', false)],
    ]),
    fixtureTypes: new Map([[1, ftRec('Dimmer')], [2, ftRec('RGB')]]),
  }),
  'full-families': () => ({
    families: new Map(Array.from({ length: 32 }, (_, i) => [i + 1, fam(`F${i + 1}`, 'ltp', false)])),
  }),
  'full-chtypes': () => ({
    families: new Map([[1, fam('Filler', 'ltp', false)]]),
    channelTypes: new Map(Array.from({ length: 256 }, (_, i) => [i + 1, ct(`c${i + 1}`, 1, 'ltp', false)])),
  }),
  'full-ftypes': () => ({
    fixtureTypes: new Map(Array.from({ length: 128 }, (_, i) => [i + 1, ftRec(`T${i + 1}`)])),
  }),
};

const SPOT_XML = XML_SPOT_A + XML_SPOT_STD + XML_SPOT_EXT;

/** One DMXMode with the given channel XML, inside a FixtureType with a Dimmer and gobo groups. */
function fixtureXml({ head = '', attrs = '', wheels = '', modes }, name = 'Test', manufacturer = 'Acme') {
  return `<?xml version="1.0"?>\n<GDTF DataVersion="1.2"><FixtureType Name="${name}" Manufacturer="${manufacturer}"${head}>`
    + `<AttributeDefinitions><FeatureGroups>`
    + `<FeatureGroup Name="Dim" Pretty="Dimmer"><Feature Name="Dimmer"/></FeatureGroup>`
    + `<FeatureGroup Name="Gbo" Pretty="Gobo"><Feature Name="Gobo1"/></FeatureGroup>`
    + `</FeatureGroups><Attributes>`
    + `<Attribute Name="Dimmer" Feature="Dim.Dimmer"/><Attribute Name="Gobo1" Feature="Gbo.Gobo1"/>${attrs}`
    + `</Attributes></AttributeDefinitions>${wheels}<DMXModes>${modes}</DMXModes></FixtureType></GDTF>\n`;
}

const DIMMER_CHANNEL = '<DMXChannel Offset="1"><LogicalChannel Attribute="Dimmer"><ChannelFunction Name="Dim"/></LogicalChannel></DMXChannel>';
const mode = (name, channels) => `<DMXMode Name="${name}"><DMXChannels>${channels}</DMXChannels></DMXMode>`;
const GOBO_WHEEL = (slots) => `<Wheels><Wheel Name="Gobo">${slots}</Wheel></Wheels>`;

/** A 2 MB + 1 byte image, refused by the store. */
const BIG_PNG = Buffer.alloc(2 * 1024 * 1024 + 1, 0x41);

const PACKAGES = {
  spot: () => zipOf({ 'description.xml': SPOT_XML }),
  bad: () => zipOf({ 'description.xml': XML_BAD }),
  empty: () => zipOf({ 'description.xml': XML_EMPTY }),
  garbage: () => Buffer.from('garbage!'),
  'no-description': () => zipOf({ 'other.txt': 'hi' }),
  host: () => zipOf({ 'description.xml': GDTF_XML, 'thumb.png': PNG, 'wheels/goboa.png': PNG }),
  'host-deflated': () => zipOf({ 'description.xml': deflated(GDTF_XML), 'thumb.png': deflated(PNG), 'wheels/goboa.png': deflated(PNG) }),
  'thumb-svg': () => zipOf({ 'description.xml': fixtureXml({ head: ' Thumbnail="pic"', modes: mode('Std', DIMMER_CHANNEL) }), 'pic.svg': '<svg/>' }),
  'thumb-too-big': () => zipOf({ 'description.xml': fixtureXml({ head: ' Thumbnail="pic"', modes: mode('Std', DIMMER_CHANNEL) }), 'pic.png': BIG_PNG, 'pic.svg': '<svg/>' }),
  'thumb-empty': () => zipOf({ 'description.xml': fixtureXml({ head: ' Thumbnail="pic"', modes: mode('Std', DIMMER_CHANNEL) }), 'pic.png': Buffer.alloc(0) }),
  'wheel-selfclose': () => zipOf({
    'description.xml': fixtureXml({
      wheels: '<Wheels><Wheel Name="Prism"/><Wheel Name="Gobo"><Slot Name="Open" MediaFileName="open"/></Wheel></Wheels>',
      modes: mode('Std', '<DMXChannel Offset="2"><LogicalChannel Attribute="Gobo1"><ChannelFunction Name="Gobo 1"><ChannelSet Name="Open"/></ChannelFunction></LogicalChannel></DMXChannel>'),
    }),
    'wheels/open.png': PNG,
  }),
  'slot-attr-order': () => zipOf({
    'description.xml': fixtureXml({
      wheels: GOBO_WHEEL('<Slot MediaFileName="gobo1" Name="Open"/>'),
      modes: mode('Std', '<DMXChannel Offset="2"><LogicalChannel Attribute="Gobo1"><ChannelFunction Name="Gobo 1"><ChannelSet Name="Open"/></ChannelFunction></LogicalChannel></DMXChannel>'),
    }),
    'wheels/gobo1.png': PNG,
  }),
  'long-url': () => zipOf({
    'description.xml': fixtureXml({ head: ' Thumbnail="thumbnail_image_long"', modes: mode('Std', DIMMER_CHANNEL) }, 'F'.repeat(29), 'M'.repeat(30)),
    'thumbnail_image_long.png': PNG,
  }),
  'many-modes': () => {
    const modes = Array.from({ length: 17 }, (_, i) => mode(`M${i + 1}`, DIMMER_CHANNEL)).join('');
    return zipOf({ 'description.xml': fixtureXml({ head: ' Thumbnail="t"', modes }, 'Multi'), 't.png': PNG });
  },
  offsets: () => zipOf({
    'description.xml': fixtureXml({
      modes: mode('Offs', [
        '<DMXChannel Offset="1,None"><LogicalChannel Attribute="Dimmer"/></DMXChannel>',
        '<DMXChannel Offset="2,x"><LogicalChannel Attribute="Pan"/></DMXChannel>',
        '<DMXChannel Offset="None"><LogicalChannel Attribute="Tilt"/></DMXChannel>',
        '<DMXChannel Offset=""><LogicalChannel Attribute="Zoom"/></DMXChannel>',
        '<DMXChannel Offset="600"><LogicalChannel Attribute="Focus"/></DMXChannel>',
        '<DMXChannel Offset="3 ,4"><LogicalChannel Attribute="Iris"/></DMXChannel>',
      ].join('')),
    }),
  }),
  breaks: () => zipOf({
    'description.xml': fixtureXml({
      modes: mode('Brk', [
        DIMMER_CHANNEL.replace('Offset="1"', 'DMXBreak="x" Offset="1"'),
        '<DMXChannel DMXBreak="2" Offset="2"><LogicalChannel Attribute="Pan"/></DMXChannel>',
        '<DMXChannel Offset="3"></DMXChannel>',
        `<DMXChannel Offset="4"><LogicalChannel Attribute="${'A'.repeat(130)}"/></DMXChannel>`,
        '<DMXChannel DMXBreak="99999999999999999999999" Offset="5"><LogicalChannel Attribute="Tilt"/></DMXChannel>',
      ].join('')),
    }),
  }),
  'warnings-cap': () => zipOf({
    'description.xml': fixtureXml({
      modes: mode('M'.repeat(80), [
        DIMMER_CHANNEL,
        `<DMXChannel Offset="None"><LogicalChannel Attribute="${'L'.repeat(100)}"/></DMXChannel>`,
        ...Array.from({ length: 9 }, (_, i) => `<DMXChannel Offset="None"><LogicalChannel Attribute="Chan${i}"/></DMXChannel>`),
      ].join('')),
    }),
  }),
  'stopped-early': () => zipOf({
    'description.xml': fixtureXml({
      modes: mode('Good', DIMMER_CHANNEL) + '<DMXMode Name="Cut"><DMXChannels><DMXChannel Offset="1"><LogicalChannel Attribute="Dimmer',
    }),
  }),
  'per-byte-unknown': () => zipOf({
    'description.xml': fixtureXml({
      modes: mode('Unk', '<DMXChannel Offset="1,2"><LogicalChannel Attribute="Foo"><ChannelFunction Name="Alpha"/><ChannelFunction Name="Beta"/></LogicalChannel></DMXChannel>'),
    }),
  }),
  'wheel-new-gobo': () => zipOf({
    'description.xml': fixtureXml({
      wheels: GOBO_WHEEL('<Slot Name="Extra" MediaFileName="extra"/>'),
      modes: mode('Std', DIMMER_CHANNEL),
    }),
    'wheels/extra.png': PNG,
  }),
  'many-gobos': () => {
    const sets = Array.from({ length: 40 }, (_, i) => `<ChannelSet Name="S${i}"/>`).join('');
    return zipOf({
      'description.xml': fixtureXml({
        modes: mode('Gob', `<DMXChannel Offset="1"><LogicalChannel Attribute="Gobo1"><ChannelFunction Name="G">${sets}</ChannelFunction></LogicalChannel></DMXChannel>`),
      }),
    });
  },
  utf8: () => zipOf({
    'description.xml': fixtureXml({ modes: mode('Std', DIMMER_CHANNEL) }, 'Spöt', 'Mäder'),
  }),
  'deflated-spot': () => zipOf({ 'description.xml': deflated(SPOT_XML) }),
  'deflate-too-big': () => zipOf({ 'description.xml': deflated(SPOT_XML, { usize: 10 }) }),
  'deflate-truncated': () => {
    const body = zlib.deflateRawSync(Buffer.from(SPOT_XML));
    return zipOf({ 'description.xml': deflated(SPOT_XML, { body: body.subarray(0, body.length - 8) }) });
  },
  'wrong-method': () => zipOf({ 'description.xml': { data: SPOT_XML, method: 12, body: Buffer.from('x') } }),
};

// @fixtures:end

/* ── helpers ──────────────────────────────────────────────────────── */

const MANIFEST = JSON.parse(fs.readFileSync(new URL('../../dmx/manifest.json', import.meta.url), 'utf8'));

/** A small JSON Schema check for the keywords the manifest's record schemas use. */
function schemaErrors(schema, value, path = '$') {
  if (schema.$ref) return schemaErrors(resolveRef(schema.$ref), value, path);
  const errors = [];
  const types = [].concat(schema.type ?? []);
  if (types.length) {
    const ok = types.some((t) => (t === 'integer' ? Number.isInteger(value) : t === 'array' ? Array.isArray(value) : t === 'null' ? value === null : typeof value === t && value !== null && !Array.isArray(value)));
    if (!ok) return [`${path}: expected ${types.join('|')}, got ${JSON.stringify(value)}`];
  }
  if (schema.enum && !schema.enum.includes(value)) errors.push(`${path}: ${JSON.stringify(value)} not in enum`);
  if (typeof value === 'number') {
    if (schema.minimum !== undefined && value < schema.minimum) errors.push(`${path}: below minimum`);
    if (schema.maximum !== undefined && value > schema.maximum) errors.push(`${path}: above maximum`);
  }
  if (typeof value === 'string' && schema.maxLength !== undefined && value.length > schema.maxLength) errors.push(`${path}: longer than ${schema.maxLength}`);
  if (value !== null && typeof value === 'object' && !Array.isArray(value)) {
    for (const key of schema.required ?? []) if (!(key in value)) errors.push(`${path}: missing ${key}`);
    for (const [key, sub] of Object.entries(schema.properties ?? {})) if (key in value) errors.push(...schemaErrors(sub, value[key], `${path}.${key}`));
  }
  if (Array.isArray(value) && schema.items) value.forEach((v, i) => errors.push(...schemaErrors(schema.items, v, `${path}[${i}]`)));
  return errors;
}

function resolveRef(ref) {
  const [, group, name] = ref.split('/');
  assert.equal(group, '$defs', `unsupported $ref ${ref}`);
  return MANIFEST.$defs[name];
}

/** The manifest schema of each record kind (dmx/family/*, dmx/channel-type/*, dmx/fixture-type/*). */
function recordErrors(res) {
  const errors = [];
  for (const [id, rec] of res.families) errors.push(...schemaErrors(MANIFEST.properties['dmx/family/*'], rec, `family ${id}`));
  for (const [id, rec] of res.channelTypes) errors.push(...schemaErrors(MANIFEST.properties['dmx/channel-type/*'], rec, `channel-type ${id}`));
  for (const [id, rec] of res.fixtureTypes) errors.push(...schemaErrors(MANIFEST.properties['dmx/fixture-type/*'], rec, `fixture-type ${id}`));
  return errors;
}

const ftNamed = (res, name) => [...res.fixtureTypes.values()].find((f) => f.name === name);
const ctByName = (res, name) => [...res.channelTypes.values()].find((c) => c.name.toLowerCase() === name.toLowerCase());
const famOf = (res, rec) => (res.families.get(rec.family) ?? { name: undefined }).name;
const chanAt = (ft, dmx) => ft.channels.find((c) => c.dmxChannel === dmx);
const ctOf = (res, ft, dmx) => res.channelTypes.get(chanAt(ft, dmx).channelType);

function importFails(bytes, pattern, options) {
  assert.throws(() => importGdtf(bytes, {}, options), (err) => {
    assert.equal(err.code, 'invalid');
    assert.match(err.message, pattern);
    return true;
  });
}

/* ── zip.js ───────────────────────────────────────────────────────── */

test('zip: stored and deflated entries read back; a miss is null', () => {
  const z = zipOf({ 'a.txt': 'alpha', 'b/c.bin': deflated('beta beta beta') });
  assert.equal(Buffer.from(readZipEntry(z, 'a.txt')).toString(), 'alpha');
  assert.equal(Buffer.from(readZipEntry(z, 'b/c.bin')).toString(), 'beta beta beta');
  assert.equal(readZipEntry(z, 'A.txt'), null, 'names are case-sensitive');
  assert.equal(readZipEntry(z, 'missing'), null);
  assert.equal(readZipEntry(Buffer.from('garbage!'), 'a.txt'), null, 'not a zip');
});

test('zip: a deflated entry larger than its declared size, or a truncated one, is refused', () => {
  assert.equal(readZipEntry(PACKAGES['deflate-too-big'](), 'description.xml'), null);
  assert.equal(readZipEntry(PACKAGES['deflate-truncated'](), 'description.xml'), null);
  assert.equal(readZipEntry(PACKAGES['wrong-method'](), 'description.xml'), null, 'methods other than 0 and 8');
});

/* ── xml.js ───────────────────────────────────────────────────────── */

test('xml: bare and unknown entities survive, known ones decode (test_entity_tolerance)', () => {
  const r = xmlOpen(ENT_DOC);
  assert.equal(xmlNext(r), 'start');
  assert.equal(xmlAttr(r, 'Name', 64), 'AT&T & Sons & Co.A b&x;y');
  let ev;
  do ev = xmlNext(r); while (ev !== 'text' && ev !== 'eof' && ev !== 'error');
  assert.equal(ev, 'text', 'text event seen');
  assert.equal(xmlTextCopy(r, 64), 't&t');
});

test('xml: an attribute whose decoded value does not fit the cap reads as absent', () => {
  const fits = '<A N="' + 'x'.repeat(126) + '"/>';
  const tooLong = '<A N="' + 'x'.repeat(127) + '"/>';
  const r1 = xmlOpen(fits);
  xmlNext(r1);
  assert.equal(xmlAttr(r1, 'N', 128), 'x'.repeat(126));
  const r2 = xmlOpen(tooLong);
  xmlNext(r2);
  assert.equal(xmlAttr(r2, 'N', 128), null);
  assert.equal(decodeEntities('&#x26;&#65;&amp;'), '&A&');
});

test('xml: a malformed attribute is reported with its line', () => {
  const r = xmlOpen(XML_BAD);
  let ev;
  do ev = xmlNext(r); while (ev !== 'error' && ev !== 'eof');
  assert.equal(ev, 'error');
  assert.equal(r.err, 'unterminated attribute (line 2)');
});

/* ── importGdtf: the test_gdtf.c cases ─────────────────────────────── */

test('moving spot: both DMX modes become fixture types (test_full_import)', () => {
  const res = importGdtf(PACKAGES.spot());
  assert.equal(res.manufacturer, 'M&M Lights');
  assert.equal(res.fixture, 'Spot "X"');
  assert.deepEqual([...res.fixtureTypes.values()].map((f) => f.name), ['M&M Lights Spot "X" Standard', 'M&M Lights Spot "X" Extended']);
  assert.deepEqual(recordErrors(res), []);

  const std = ftNamed(res, 'M&M Lights Spot "X" Standard');
  assert.equal(std.channels.length, 8, 'dim, rgb, 2x16bit pan/tilt, gobo, zoom');
  assert.equal(ctOf(res, std, 1).name, 'intensity');
  assert.equal(chanAt(std, 1).res, '8bit');
  assert.equal(chanAt(std, 1).defaultValue, 0);
  assert.equal(famOf(res, ctOf(res, std, 1)), 'Dimmers');
  assert.equal(res.families.get(ctOf(res, std, 1).family).reactGm, true, 'Dimmers reacts to the GM');
  assert.equal(ctOf(res, std, 2).name, 'red', 'RGB split');
  assert.equal(ctOf(res, std, 3).name, 'green');
  assert.equal(ctOf(res, std, 4).name, 'blue');
  assert.equal(ctOf(res, std, 5).name, 'pan');
  assert.equal(chanAt(std, 5).res, '16bit', '2 offsets, one function');
  assert.equal(chanAt(std, 5).defaultValue, Math.fround(128 / 255), 'pan default 128/255');
  assert.equal(ctOf(res, std, 7).name, 'tilt');
  assert.equal(chanAt(std, 7).res, '16bit');
  assert.equal(ctOf(res, std, 9).name, 'gobo1');
  assert.equal(famOf(res, ctOf(res, std, 9)), 'Gobos');
  assert.deepEqual(std.gobos.map((g) => g.name), ['Open', 'Gobo A', 'Gobo B'], 'named ChannelSets become gobo slots');
  assert.equal(ctOf(res, std, 10).name, 'zoom');
  assert.equal(famOf(res, ctOf(res, std, 10)), 'Beams');
});

test('moving spot: the extended mode falls back to a feature-group family and warns (test_full_import)', () => {
  const res = importGdtf(PACKAGES.spot());
  const ext = ftNamed(res, 'M&M Lights Spot "X" Extended');
  assert.equal(ext.channels.length, 7, 'dim + rgb + 2x16bit + fog; break 2 and virtual skipped');
  const fog = ctByName(res, 'fog');
  assert.ok(fog, 'unknown attribute Fog got a channel type');
  assert.equal(famOf(res, fog), 'Atmospherics', 'fallback family = feature-group pretty name');
  assert.equal(fog.blend, 'ltp');
  assert.equal(fog.reactGm, false);
  assert.equal(ctByName(res, 'strobe'), undefined, 'break-2 strobe is not imported');
  assert.deepEqual(res.warnings, [
    "mode Extended: virtual channel 'Dimmer' skipped",
    "mode Extended: 'Strobe' on break 2 skipped (break 1 only)",
  ]);
});

test('existing channel types are reused by name; only gobo1 and zoom are new (test_reuses_existing_channel_types)', () => {
  const res = importGdtf(PACKAGES.spot(), SEEDS.reuse(), { mode: 'Standard' });
  assert.equal(res.fixtureTypes.size, 1);
  const [[ftId, ft]] = [...res.fixtureTypes];
  assert.equal(ftId, 1, 'next free fixture-type id');
  assert.match(ft.name, / Standard$/, 'an explicit mode keeps its suffix');
  assert.deepEqual([...res.channelTypes.keys()], [7, 8], 'exactly gobo1 and zoom are created');
  assert.equal(chanAt(ft, 5).channelType, 5, 'pan maps to the existing channel type 5');
  assert.equal(chanAt(ft, 1).channelType, 1, 'intensity maps to the existing channel type 1');
  assert.deepEqual([...res.families.keys()], [4, 5], 'Gobos and Beams are created as families 4 and 5');
});

test('refusals carry the C importer messages (test_errors)', () => {
  importFails(PACKAGES.garbage(), /description\.xml/);
  importFails(PACKAGES['no-description'](), /description\.xml/);
  importFails(PACKAGES.bad(), /line/);
  importFails(PACKAGES.empty(), /no DMXMode imported/);
  importFails(PACKAGES.spot(), /no DMXMode named Turbo imported/, { mode: 'Turbo' });
});

test('the mode filter is case-blind and keeps the mode suffix', () => {
  const res = importGdtf(PACKAGES.spot(), {}, { mode: 'extended' });
  assert.deepEqual([...res.fixtureTypes.values()].map((f) => f.name), ['M&M Lights Spot "X" Extended']);
});

/* ── importGdtf: the host test's 'dmx/@import' expectations ────────── */

test('dmx/@import (host.test.mjs): a GDTF file becomes fixture-type records and its artwork', () => {
  const res = importGdtf(PACKAGES.host(), SEEDS['host-rig'](), {});
  assert.equal(res.fixtureTypes.size, 1, 'one fixture type');
  const [[id, ft]] = [...res.fixtureTypes];
  assert.equal(id, 3, 'the rig holds fixture types 1 and 2');
  assert.equal(ft.name, 'Acme Test Spot');
  assert.equal(ft.channels.length, 2);
  assert.deepEqual(ft.channels.map((c) => c.channelType), [1, 5], 'Dimmer reuses the rig intensity type, gobo1 is new');
  assert.equal(ft.image, '/files/dmx/media/Acme-Test_Spot-thumb.png');
  const goboA = ft.gobos.find((g) => g.name === 'Gobo A');
  assert.equal(goboA.image, '/files/dmx/media/Acme-Test_Spot-Gobo_Wheel-Gobo_A-goboa.png');
  for (const url of [ft.image, goboA.image]) {
    const file = res.media.find((m) => `/files/dmx/media/${m.name}` === url);
    assert.ok(file, `media for ${url}`);
    assert.deepEqual(file.bytes, PNG);
  }
  assert.deepEqual(recordErrors(res), []);
});

test('dmx/@import: the same package deflated imports the same records', () => {
  const stored = importGdtf(PACKAGES.host(), SEEDS['host-rig'](), {});
  const packed = importGdtf(PACKAGES['host-deflated'](), SEEDS['host-rig'](), {});
  assert.deepEqual(packed.fixtureTypes, stored.fixtureTypes);
  assert.deepEqual(packed.channelTypes, stored.channelTypes);
  assert.deepEqual(packed.media.map((m) => m.name), stored.media.map((m) => m.name));
});

/* ── artwork (gdtf_media.c, media.c) ──────────────────────────────── */

test('artwork: a root thumbnail falls back from .png to .svg', () => {
  const res = importGdtf(PACKAGES['thumb-svg']());
  assert.equal([...res.fixtureTypes.values()][0].image, '/files/dmx/media/Acme-Test-pic.svg');
  assert.deepEqual(res.media.map((m) => m.name), ['Acme-Test-pic.svg']);
});

test('artwork: an image the store refuses (over 2 MB) leaves the thumbnail unset, and the loop stops there', () => {
  const res = importGdtf(PACKAGES['thumb-too-big']());
  assert.equal([...res.fixtureTypes.values()][0].image, '');
  assert.deepEqual(res.media, [], 'the .svg is not tried after the .png was found');
});

test('artwork: an empty image is refused', () => {
  const res = importGdtf(PACKAGES['thumb-empty']());
  assert.equal([...res.fixtureTypes.values()][0].image, '');
  assert.deepEqual(res.media, []);
});

test('artwork: the URL is kept whole past the show image cap (the C cut it to 95 bytes)', () => {
  const res = importGdtf(PACKAGES['long-url']());
  const url = [...res.fixtureTypes.values()][0].image;
  assert.equal(url, `/files/dmx/media/${'M'.repeat(30)}-${'F'.repeat(29)}-thumbnail_image_long.png`);
  assert.equal(url.length, 102);
  assert.equal(res.media[0].name, `${'M'.repeat(30)}-${'F'.repeat(29)}-thumbnail_image_long.png`);
});

test('artwork: a self-closing <Wheel/> owns no slots (the C gave it the next wheel slots)', () => {
  const res = importGdtf(PACKAGES['wheel-selfclose']());
  const ft = [...res.fixtureTypes.values()][0];
  assert.equal(ft.gobos[0].name, 'Open');
  assert.equal(ft.gobos[0].image, '/files/dmx/media/Acme-Test-Gobo-Open-open.png');
  assert.deepEqual(res.media.map((m) => m.name), ['Acme-Test-Gobo-Open-open.png']);
});

test('artwork: a Name attribute after MediaFileName is still the Name (the C read the tail of MediaFileName)', () => {
  const res = importGdtf(PACKAGES['slot-attr-order']());
  const ft = [...res.fixtureTypes.values()][0];
  assert.deepEqual(ft.gobos.map((g) => g.name), ['Open'], 'no stray gobo named after the file');
  assert.equal(ft.gobos[0].image, '/files/dmx/media/Acme-Test-Gobo-Open-gobo1.png');
});

test('artwork: every new fixture type gets the thumbnail, past 16 modes (the C stopped at 16)', () => {
  const res = importGdtf(PACKAGES['many-modes']());
  assert.equal(res.fixtureTypes.size, 17);
  for (const ft of res.fixtureTypes.values()) assert.equal(ft.image, '/files/dmx/media/Acme-Multi-t.png');
  assert.equal(res.media.length, 1, 'the one image is stored once');
});

test('artwork: a wheel slot with no matching ChannelSet becomes a gobo (kept from the C)', () => {
  const res = importGdtf(PACKAGES['wheel-new-gobo']());
  const ft = [...res.fixtureTypes.values()][0];
  assert.deepEqual(ft.gobos, [{ name: 'Extra', image: '/files/dmx/media/Acme-Test-Gobo-Extra-extra.png' }]);
});

test('media names are sanitized: directories stripped, unsafe characters replaced, extension required', () => {
  assert.equal(mediaSanitize('../evil dir/x y.PNG'), 'x_y.PNG');
  assert.equal(mediaSanitize('x.txt'), null);
  assert.equal(mediaSanitize('.png'), null);
  assert.equal(mediaSanitize(''), null);
  assert.equal(mediaSanitizePrefix('..-Acme Test'), '-Acme_Test');
  assert.equal(mediaSanitizePrefix('...'), null);
});

/* ── parse rules (gdtf_import.c) ───────────────────────────────────── */

test('offsets: "1,None" keeps 1; a malformed list keeps the offsets read before it; "None", empty, >512 and trailing blanks are virtual', () => {
  const res = importGdtf(PACKAGES.offsets());
  const ft = [...res.fixtureTypes.values()][0];
  assert.deepEqual(ft.channels.map((c) => [c.dmxChannel, c.res]), [[1, '8bit'], [2, '8bit']]);
  assert.deepEqual(res.warnings, [
    "mode Offs: bad Offset '2,x'",
    "mode Offs: virtual channel 'Tilt' skipped",
    "mode Offs: virtual channel 'Zoom' skipped",
    "mode Offs: bad Offset '600'",
    "mode Offs: virtual channel 'Focus' skipped",
    "mode Offs: bad Offset '3 ,4'",
    "mode Offs: virtual channel 'Iris' skipped",
  ]);
});

test('breaks and attributes: DMXBreak 1 for junk, others skipped; missing or over-long attributes skipped', () => {
  const res = importGdtf(PACKAGES.breaks());
  const ft = [...res.fixtureTypes.values()][0];
  assert.deepEqual(ft.channels.map((c) => c.dmxChannel), [1]);
  assert.deepEqual(res.warnings, [
    "mode Brk: 'Pan' on break 2 skipped (break 1 only)",
    'mode Brk: DMXChannel without Attribute skipped',
    'mode Brk: DMXChannel without Attribute skipped',
    "mode Brk: 'Tilt' on break 9223372036854775807 skipped (break 1 only)",
  ]);
});

test('warnings: at most 8, each cut to 127 bytes', () => {
  const res = importGdtf(PACKAGES['warnings-cap']());
  assert.equal(res.warnings.length, 8);
  // Mode name and attribute are each stored clipped to 63 bytes; the full
  // 159-byte warning is then cut to 127 bytes.
  const full = `mode ${'M'.repeat(63)}: virtual channel '${'L'.repeat(63)}' skipped`;
  assert.equal(full.length, 159);
  assert.equal(res.warnings[0].length, 127);
  assert.equal(res.warnings[0], full.slice(0, 127));
  assert.deepEqual(res.warnings.slice(1), Array.from({ length: 7 }, (_, i) => `mode ${'M'.repeat(63)}: virtual channel 'Chan${i}' skipped`));
});

test('a parse error after a complete mode keeps that mode and warns (stopped early)', () => {
  const res = importGdtf(PACKAGES['stopped-early']());
  assert.deepEqual([...res.fixtureTypes.values()].map((f) => f.name), ['Acme Test Good']);
  assert.equal(res.warnings.length, 1);
  assert.match(res.warnings[0], /^stopped early: description\.xml: unterminated attribute \(line \d+\)$/);
});

test('per-byte functions with unknown names share the channel attribute as their type (kept from the C)', () => {
  const res = importGdtf(PACKAGES['per-byte-unknown']());
  const ft = [...res.fixtureTypes.values()][0];
  assert.deepEqual(ft.channels.map((c) => c.dmxChannel), [1, 2]);
  assert.equal(ft.channels[0].channelType, ft.channels[1].channelType);
  const foo = res.channelTypes.get(ft.channels[0].channelType);
  assert.equal(foo.name, 'foo');
  assert.equal(famOf(res, foo), 'Beams');
});

test('gobos: at most 32 per fixture type', () => {
  const res = importGdtf(PACKAGES['many-gobos']());
  const ft = [...res.fixtureTypes.values()][0];
  assert.equal(ft.gobos.length, 32);
  assert.equal(ft.gobos[31].name, 'S31');
});

test('names are UTF-8 on the records and stored as bytes', () => {
  const res = importGdtf(PACKAGES.utf8());
  assert.equal([...res.fixtureTypes.values()][0].name, 'Mäder Spöt');
  assert.equal(res.manufacturer, 'Mäder');
});

/* ── model caps (dmx_show_internal.h) ─────────────────────────────── */

test('a full family table: new families cannot be made, so a mode with nothing to stage is refused', () => {
  assert.throws(() => importGdtf(PACKAGES.spot(), SEEDS['full-families']()), /no DMXMode imported/);
});

test('a full channel-type table refuses the modes', () => {
  assert.throws(() => importGdtf(PACKAGES.spot(), SEEDS['full-chtypes']()), /no DMXMode imported/);
});

test('a full fixture-type table refuses the import', () => {
  assert.throws(() => importGdtf(PACKAGES.spot(), SEEDS['full-ftypes']()), /no DMXMode imported/);
});

test('a refused package throws, and no partial result is returned', () => {
  assert.throws(() => importGdtf(PACKAGES.empty(), {}), (err) => err.code === 'invalid');
});

test('a single-mode package takes no mode suffix', () => {
  const res = importGdtf(PACKAGES.host(), {}, {});
  assert.deepEqual([...res.fixtureTypes.values()].map((f) => f.name), ['Acme Test Spot']);
});

test('the ids of new records are the next free ids, and existing records are not returned', () => {
  const res = importGdtf(PACKAGES.spot(), SEEDS.reuse(), { mode: 'Standard' });
  assert.ok(![...res.channelTypes.keys()].some((id) => SEEDS.reuse().channelTypes.has(id)));
  assert.ok(![...res.families.keys()].some((id) => SEEDS.reuse().families.has(id)));
});
