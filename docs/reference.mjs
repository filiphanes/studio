#!/usr/bin/env node
// The interface reference of every extension, generated from its manifest (`properties`, `commands`, `events`)
// and its English catalog (`locales/en.json`), so the reference cannot drift from the code.
//
//   node docs/reference.mjs            write docs/reference/<id>.md and docs/reference/README.md (stale extras removed)
//   node docs/reference.mjs --check    write nothing; list stale, missing or extra files and exit 1
//
// Zero dependencies, Node 22+. `renderAll(root)` returns the files as a Map (relative path → content), which
// test/docs-reference.test.mjs compares with the committed ones.
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { withManifestKeys } from '../public/schema-registry.js';

export const REPO = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const OUT = path.join('docs', 'reference');
const MAX_DEPTH = 6; // nesting of $ref / items when naming a type
const hasOwn = (o, k) => Object.prototype.hasOwnProperty.call(o, k);
const isObj = (v) => v !== null && typeof v === 'object' && !Array.isArray(v);
const cmp = (a, b) => (a < b ? -1 : a > b ? 1 : 0);
const sortedKeys = (o) => Object.keys(isObj(o) ? o : {}).sort(cmp);
const unique = (list) => [...new Set(list)];

// ---- Markdown cells -------------------------------------------------------------------------------------------

/** A value in code font; `|` is escaped so it stays inside its table cell. */
const code = (value) => {
  const text = String(value).replace(/\r?\n/g, ' ').replace(/\|/g, '\\|');
  const fence = text.includes('`') ? '``' : '`';
  return `${fence}${text}${fence}`;
};

/**
 * Prose for a table cell or a paragraph: `<` is escaped so placeholders like `<alias>` do not read as HTML, and `*`
 * so that a wildcard such as `lyrics/**` cannot open emphasis.
 */
const prose = (value) =>
  String(value).replace(/\r?\n/g, ' ').replace(/</g, '&lt;').replace(/\*/g, '\\*').replace(/\|/g, '\\|').trim();

const cell = (value) => (value === undefined || value === null || value === '' ? '' : value);

function table(headers, rows) {
  const line = (cells) => `| ${cells.map(cell).join(' | ')} |`;
  return [line(headers), line(headers.map(() => '---')), ...rows.map(line)].join('\n');
}

// ---- Manifest and catalog -------------------------------------------------------------------------------------

/**
 * `$ref` as public/schema-registry.js resolves it: `#/$defs/<name>` in the schema's own `$defs` first, then the
 * manifest's, and the siblings of the `$ref` win over its target.
 */
function resolvePointer(doc, ref) {
  if (typeof ref !== 'string' || !ref.startsWith('#/')) return null;
  let node = doc;
  for (const raw of ref.slice(2).split('/')) {
    const key = raw.replace(/~1/g, '/').replace(/~0/g, '~');
    if (!isObj(node) || !hasOwn(node, key)) return null;
    node = node[key];
  }
  return node;
}

function deref(schema, scope) {
  let s = schema;
  for (let i = 0; i < MAX_DEPTH && isObj(s) && typeof s.$ref === 'string'; i++) {
    const { $ref, ...rest } = s;
    const target = resolvePointer(scope, $ref);
    s = isObj(target) ? { ...target, ...rest } : rest;
  }
  return isObj(s) ? s : {};
}

/** The scope of one schema: its own `$defs` over the manifest's. */
const scopeOf = (schema, manifestDefs) => ({ $defs: { ...manifestDefs, ...(isObj(schema?.$defs) ? schema.$defs : {}) } });

const lookupText = (catalog, key) => (typeof key === 'string' && typeof catalog[key] === 'string' ? catalog[key] : null);

/** A label: its catalog key first, then the literal text, then nothing. */
const labelOf = (schema, catalog, keyField, literalField) => {
  const fromKey = lookupText(catalog, schema[keyField]);
  if (fromKey) return fromKey;
  return typeof schema[literalField] === 'string' && schema[literalField] ? schema[literalField] : null;
};

// ---- Types, values and fields ---------------------------------------------------------------------------------

/** A short name for a schema's type: `string or null`, `array of object`, `map of string`, `any` for no type. */
function typeName(schema, scope, depth = 0) {
  if (depth > MAX_DEPTH) return 'any';
  const s = deref(schema, scope);
  const alternatives = Array.isArray(s.anyOf) ? s.anyOf : Array.isArray(s.oneOf) ? s.oneOf : null;
  if (alternatives && s.type === undefined) return unique(alternatives.map((a) => typeName(a, scope, depth + 1))).join(' or ');
  let types = s.type === undefined ? [] : Array.isArray(s.type) ? s.type : [s.type];
  if (types.length === 0) {
    if (isObj(s.properties)) types = ['object'];
    else if (s.items !== undefined) types = ['array'];
    else return 'any';
  }
  return unique(
    types.map((t) => {
      if (t === 'array') return s.items !== undefined ? `array of ${typeName(s.items, scope, depth + 1)}` : 'array';
      if (t === 'object' && isObj(s.additionalProperties) && !isObj(s.properties)) {
        return `map of ${typeName(s.additionalProperties, scope, depth + 1)}`;
      }
      return t;
    }),
  ).join(' or ');
}

// A string that reads as a JSON literal (`""`, `"null"`) is quoted, so it cannot be mistaken for `null`.
const enumValue = (v) => (typeof v === 'string' && v !== '' && v !== 'null' ? v : JSON.stringify(v));
const MAX_DEFAULT = 100; // a longer default (a list of objects) is left to the manifest
const spanText = (min, max, one, many) => {
  const word = (n) => (n === 1 ? one : many);
  if (typeof min === 'number' && typeof max === 'number') return `${min}–${max} ${many}`;
  if (typeof min === 'number') return `at least ${min} ${word(min)}`;
  if (typeof max === 'number') return `at most ${max} ${word(max)}`;
  return '';
};
const rangeText = (min, max) => {
  if (typeof min === 'number' && typeof max === 'number') return `${min}–${max}`;
  if (typeof min === 'number') return `≥ ${min}`;
  if (typeof max === 'number') return `≤ ${max}`;
  return '';
};

/** Values and constraints of one schema, as short parts: enum values, range, length, pattern, unit, default. */
function constraintParts(schema, scope) {
  const s = deref(schema, scope);
  const parts = [];
  if (Array.isArray(s.enum)) parts.push(s.enum.map((v) => code(enumValue(v))).join(', '));
  if (s.const !== undefined) parts.push(`only ${code(JSON.stringify(s.const))}`);
  const range = rangeText(s.minimum, s.maximum);
  if (range) parts.push(range);
  const length = spanText(s.minLength, s.maxLength, 'char', 'chars');
  if (length) parts.push(length);
  const items = spanText(s.minItems, s.maxItems, 'item', 'items');
  if (items) parts.push(items);
  if (isObj(s.items)) {
    const each = constraintParts(s.items, scope).filter((p) => !p.startsWith('default'));
    if (each.length) parts.push(`each item ${each.join('; ')}`);
  }
  if (typeof s.pattern === 'string') parts.push(`pattern ${code(s.pattern)}`);
  if (typeof s.unit === 'string') parts.push(`unit ${prose(s.unit)}`);
  const fallback = JSON.stringify(s.default);
  if (fallback !== undefined && fallback.length <= MAX_DEFAULT) parts.push(`default ${code(fallback)}`);
  if (typeof s.contentMediaType === 'string') parts.push(`media type ${code(s.contentMediaType)}`);
  return parts;
}

/** The object schema whose fields describe a value: the object itself, or the items of an array of objects. */
function recordOf(schema, scope) {
  const s = deref(schema, scope);
  if (isObj(s.properties)) return s;
  if (s.items !== undefined) {
    const item = deref(s.items, scope);
    if (isObj(item.properties)) return item;
  }
  return null;
}

/** `name: type (parts)` for every field of a record, sorted; `depth` > 0 also lists the fields of object fields. */
function fieldList(schema, scope, depth) {
  const s = deref(schema, scope);
  if (!isObj(s.properties)) return '';
  const required = new Set(Array.isArray(s.required) ? s.required : []);
  return sortedKeys(s.properties)
    .map((name) => {
      const p = deref(s.properties[name], scope);
      const parts = [];
      if (required.has(name)) parts.push('required');
      if (p.readOnly === true) parts.push('read-only');
      parts.push(...constraintParts(p, scope));
      let text = `${code(name)}: ${typeName(p, scope)}`;
      if (parts.length) text += ` (${parts.join('; ')})`;
      const nested = depth > 0 ? recordOf(p, scope) : null;
      const inner = nested ? fieldList(nested, scope, depth - 1) : '';
      if (inner) text += ` {${inner}}`;
      return text;
    })
    .join('; ');
}

/** Title and description of a declaration, in the owner's catalog (a literal `title`/`description` as fallback). */
function labelsOf(schema, catalog) {
  return {
    title: labelOf(schema, catalog, 'titleKey', 'title'),
    description: labelOf(schema, catalog, 'descriptionKey', 'description'),
  };
}

/** A sentence ends with punctuation: a catalog line without it gets a full stop, so the next sentence reads apart. */
const sentence = (text) => (/[.!?)"”]$/.test(text) ? text : `${text}.`);

/** A bold title (with its description after it), or whichever of the two exists. */
function titled(title, description) {
  if (title && description) return `**${prose(title)}${/[.!?:]$/.test(title) ? '' : '.'}** ${sentence(prose(description))}`;
  if (title) return `**${prose(title)}**`;
  if (description) return sentence(prose(description));
  return '';
}

/** A property's (or field's) description cell: its title and description, then the fields of a record. */
function describeValue(schema, scope, catalog) {
  const eff = deref(schema, scope);
  const { title, description } = labelsOf(eff, catalog);
  const record = recordOf(eff, scope);
  const fields = record ? fieldList(record, scope, 1) : '';
  return [titled(title, description), fields ? `${isObj(eff.properties) ? 'Fields' : 'Each item'}: ${fields}` : '']
    .filter(Boolean)
    .join(' ');
}

// ---- Sections -------------------------------------------------------------------------------------------------

function parametersSection(manifest, catalog, manifestDefs) {
  const props = manifest.properties ?? {};
  const keys = sortedKeys(props).filter((k) => !k.startsWith('channel/'));
  if (keys.length === 0) return '';
  const rows = keys.map((key) => {
    const schema = props[key];
    const scope = scopeOf(schema, manifestDefs);
    const eff = deref(schema, scope);
    const notes = [];
    if (eff.readOnly === true) notes.push('read-only output');
    if (eff.persist === false) notes.push('not persisted');
    if (eff.undo === true) notes.push('can be undone');
    return [
      code(key),
      typeName(eff, scope),
      constraintParts(eff, scope).join('; '),
      notes.join('; '),
      describeValue(eff, scope, catalog),
    ];
  });
  return [
    '## Parameters',
    '',
    'KV keys this extension owns. A `*` in a key stands for an id chosen in that place (a channel, a layer, a source).',
    '',
    table(['Key', 'Type', 'Values', 'Notes', 'Description'], rows),
  ].join('\n');
}

function channelsSection(manifest, catalog, manifestDefs) {
  const props = manifest.properties ?? {};
  const patterns = sortedKeys(props).filter((k) => k.startsWith('channel/'));
  if (patterns.length === 0) return '';
  const blocks = patterns.map((pattern) => {
    const schema = props[pattern];
    const scope = scopeOf(schema, manifestDefs);
    const record = deref(schema, scope);
    const required = new Set(Array.isArray(record.required) ? record.required : []);
    const fields = isObj(record.properties) ? sortedKeys(record.properties) : [];
    const rows = fields.map((name) => {
      const p = deref(record.properties[name], scope);
      const notes = [];
      if (required.has(name)) notes.push('required');
      if (p.readOnly === true) notes.push('read-only output');
      return [code(name), typeName(p, scope), constraintParts(p, scope).join('; '), notes.join('; '), describeValue(p, scope, catalog)];
    });
    const { title, description } = labelsOf(record, catalog);
    const intro = `${code(pattern)}: one record per channel; the \`*\` is the channel's id.${record.undo === true ? ' Its edits can be undone.' : ''}`;
    const body = rows.length ? table(['Field', 'Type', 'Values', 'Notes', 'Description'], rows) : 'No fields are declared.';
    return [[titled(title, description), intro].filter(Boolean).join(' '), '', body].join('\n');
  });
  return ['## Channels', '', blocks.join('\n\n')].join('\n');
}

function commandsSection(id, manifest, catalog, manifestDefs) {
  const commands = manifest.commands ?? {};
  const names = sortedKeys(commands);
  if (names.length === 0) return '';
  const rows = names.map((name) => {
    const def = commands[name];
    const scope = scopeOf(def.input ?? {}, manifestDefs);
    const title = lookupText(catalog, def.titleKey ?? `commands.${name}`) ?? (typeof def.title === 'string' ? def.title : null);
    const description = lookupText(catalog, def.descriptionKey ?? `commands.${name}.description`) ?? (typeof def.description === 'string' ? def.description : null);
    let argument = 'none';
    if (def.input !== undefined) {
      const input = deref(def.input, scope);
      const fields = fieldList(input, scope, 1);
      const parts = constraintParts(input, scope);
      argument = typeName(input, scope) + (fields ? `: ${fields}` : '') + (parts.length ? ` (${parts.join('; ')})` : '');
    }
    const keys = Array.isArray(def.keys) ? def.keys : [];
    const keyText = keys.length ? keys.map((k) => code(k)).join(', ') + (def.scope === 'panel' ? ' (panel scope)' : '') : '—';
    const text = [titled(title, description)];
    if (def.output !== undefined) {
      const out = deref(def.output, scope);
      const fields = fieldList(out, scope, 1);
      text.push(`Reply: ${typeName(out, scope)}${fields ? `: ${fields}` : ''}.`);
    }
    const flags = [def.safe === true && 'safe', def.idempotent === true && 'idempotent'].filter(Boolean);
    if (flags.length) text.push(`(${flags.join(', ')})`);
    return [`${code(`${id}.${name}`)} (${code(`${id}/@command/${name}`)})`, argument, keyText, text.filter(Boolean).join(' ')];
  });
  return [
    '## Commands',
    '',
    'Run a command with a query on its wire key; the reply is the `run` result. The argument is checked against the schema shown.',
    '',
    table(['Command', 'Argument', 'Default keys', 'Description'], rows),
  ].join('\n');
}

function eventsSection(id, manifest, catalog, manifestDefs) {
  const events = manifest.events ?? {};
  // sorted by the key a reader sees: `event/<ext>/<name>`, or the stream key of an event that has one
  const entries = sortedKeys(events)
    .map((name) => ({ def: events[name], shown: typeof events[name].key === 'string' ? events[name].key : `event/${id}/${name}` }))
    .sort((a, b) => cmp(a.shown, b.shown));
  if (entries.length === 0) return '';
  const rows = entries.map(({ def, shown }) => {
    const scope = scopeOf(def.data ?? {}, manifestDefs);
    const event = code(shown);
    let data = '—';
    if (isObj(def.data)) {
      const d = deref(def.data, scope);
      const fields = fieldList(d, scope, 1);
      const parts = constraintParts(d, scope);
      data = typeName(d, scope) + (fields ? `: ${fields}` : '') + (parts.length ? ` (${parts.join('; ')})` : '');
    }
    const descriptionSource = { descriptionKey: def.descriptionKey ?? def.data?.descriptionKey, description: def.description ?? def.data?.description };
    const description = labelOf(descriptionSource, catalog, 'descriptionKey', 'description');
    return [event, data, description ? sentence(prose(description)) : ''];
  });
  const intro = 'An event is published on `event/<ext>/<name>`; a stream (one with a key) is published on that key instead.';
  return ['## Events', '', intro, '', table(['Event', 'Data', 'Description'], rows)].join('\n');
}

// ---- Files ----------------------------------------------------------------------------------------------------

/** The reference of one extension: `{ id, name, description, markdown }`. */
export function renderExtension(id, declared, catalog = {}) {
  const manifest = withManifestKeys({ id, ...declared });
  const manifestDefs = isObj(manifest.$defs) ? manifest.$defs : {};
  const name = typeof manifest.name === 'string' ? manifest.name : id;
  const head = [
    `<!-- Generated by \`node docs/reference.mjs\` from ext/${id}/manifest.json and ext/${id}/locales/en.json. Do not edit by hand. -->`,
    `# ${prose(name)}`,
    '',
  ];
  if (manifest.description) head.push(prose(manifest.description), '');
  const meta = [`Extension id ${code(id)}.`];
  if (manifest.enabled === false) meta.push('Off by default (`enabled: false`).');
  head.push(meta.join(' '), '');
  const sections = [
    parametersSection(manifest, catalog, manifestDefs),
    channelsSection(manifest, catalog, manifestDefs),
    commandsSection(id, manifest, catalog, manifestDefs),
    eventsSection(id, manifest, catalog, manifestDefs),
  ].filter(Boolean);
  const markdown = `${[...head, ...sections.flatMap((s) => [s, ''])].join('\n').replace(/\n+$/, '')}\n`;
  return { id, name, description: manifest.description ?? '', markdown };
}

/** The extensions whose manifests declare any property, command or event, sorted by folder name. */
export function listExtensions(root = REPO) {
  const dir = path.join(root, 'ext');
  if (!fs.existsSync(dir)) return [];
  const out = [];
  for (const entry of fs.readdirSync(dir, { withFileTypes: true }).sort((a, b) => cmp(a.name, b.name))) {
    const file = path.join(dir, entry.name, 'manifest.json');
    if (!entry.isDirectory() || !fs.existsSync(file)) continue;
    const manifest = JSON.parse(fs.readFileSync(file, 'utf8'));
    const declares = ['properties', 'commands', 'events'].some((k) => Object.keys(manifest[k] ?? {}).length > 0);
    if (!declares) continue;
    const catalogFile = path.join(dir, entry.name, 'locales', 'en.json');
    const catalog = fs.existsSync(catalogFile) ? JSON.parse(fs.readFileSync(catalogFile, 'utf8')) : {};
    out.push({ id: manifest.id ?? entry.name, manifest, catalog });
  }
  return out;
}

/** Every generated file: `docs/reference/<id>.md` for each extension, and the index `docs/reference/README.md`. */
export function renderAll(root = REPO) {
  const files = new Map();
  const index = [];
  for (const ext of listExtensions(root)) {
    const { name, description, markdown } = renderExtension(ext.id, ext.manifest, ext.catalog);
    files.set(path.join(OUT, `${ext.id}.md`), markdown);
    index.push({ id: ext.id, name, description });
  }
  const rows = index.map((e) => [`[${prose(e.name)}](${e.id}.md)`, prose(e.description)]);
  const readme = [
    '<!-- Generated by `node docs/reference.mjs` from each ext/<id>/manifest.json. Do not edit by hand. -->',
    '# Extension reference',
    '',
    'The interface of each extension (its parameters, channels, commands and events), generated from its `manifest.json` and English catalog, so it cannot drift from the code. After changing `properties`, `commands` or `events`, run `node docs/reference.mjs`; `test/docs-reference.test.mjs` fails until the files are regenerated.',
    '',
    table(['Extension', 'Description'], rows),
    '',
  ].join('\n');
  files.set(path.join(OUT, 'README.md'), readme);
  return files;
}

/** Compares the generated files with the ones on disk: `{ stale, missing, extra }` (relative paths). */
export function checkAll(root = REPO) {
  const expected = renderAll(root);
  const stale = [];
  const missing = [];
  for (const [rel, content] of expected) {
    const file = path.join(root, rel);
    if (!fs.existsSync(file)) missing.push(rel);
    else if (fs.readFileSync(file, 'utf8') !== content) stale.push(rel);
  }
  const dir = path.join(root, OUT);
  const extra = fs.existsSync(dir)
    ? fs
        .readdirSync(dir)
        .filter((f) => f.endsWith('.md') && !expected.has(path.join(OUT, f)))
        .map((f) => path.join(OUT, f))
        .sort(cmp)
    : [];
  return { stale, missing, extra };
}

/** Writes the generated files, and removes any `.md` in docs/reference that no extension declares now. */
export function writeAll(root = REPO) {
  const expected = renderAll(root);
  const dir = path.join(root, OUT);
  fs.mkdirSync(dir, { recursive: true });
  for (const [rel, content] of expected) {
    const file = path.join(root, rel);
    if (!fs.existsSync(file) || fs.readFileSync(file, 'utf8') !== content) fs.writeFileSync(file, content);
  }
  for (const f of fs.readdirSync(dir)) {
    const rel = path.join(OUT, f);
    if (f.endsWith('.md') && !expected.has(rel)) fs.rmSync(path.join(root, rel));
  }
  return [...expected.keys()];
}

function main(argv) {
  const known = new Set(['--check', '--help', '-h']);
  const unknown = argv.filter((a) => !known.has(a));
  if (argv.includes('--help') || argv.includes('-h') || unknown.length) {
    process.stdout.write('usage: node docs/reference.mjs [--check]\n');
    return unknown.length ? 2 : 0;
  }
  if (argv.includes('--check')) {
    const { stale, missing, extra } = checkAll(REPO);
    if (!stale.length && !missing.length && !extra.length) return 0;
    const lines = [
      'docs/reference is out of date with the extension manifests. Run: node docs/reference.mjs',
      ...stale.map((f) => `  stale    ${f}`),
      ...missing.map((f) => `  missing  ${f}`),
      ...extra.map((f) => `  extra    ${f}`),
    ];
    process.stderr.write(`${lines.join('\n')}\n`);
    return 1;
  }
  const written = writeAll(REPO);
  process.stdout.write(`wrote ${written.length} files to ${OUT}\n`);
  return 0;
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  process.exitCode = main(process.argv.slice(2));
}
