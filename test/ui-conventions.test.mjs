// The UI rules of AGENTS.md ("UI") that a reader can check without a browser: every panel
// declares its icon and role, icons and translation keys exist, both catalogs carry the same keys, panels call
// commands instead of requesting them, destructive actions take a second click instead of a dialog, and panel CSS uses the
// theme's variables. A new panel or extension is covered without listing it here.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { deref, schemaEntries, withManifestKeys } from '../public/schema-registry.js';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const EXT = path.join(ROOT, 'ext');
const ROLES = new Set(['operate', 'browse', 'sequence', 'monitor', 'inspect', 'configure', 'system']);

const readJson = (f) => JSON.parse(fs.readFileSync(f, 'utf8'));
const exists = (f) => fs.existsSync(f);
const jsIn = (dir) => (exists(dir) ? fs.readdirSync(dir).filter((f) => f.endsWith('.js')).map((f) => path.join(dir, f)) : []);
const rel = (f) => path.relative(ROOT, f);

const extensions = fs
  .readdirSync(EXT, { withFileTypes: true })
  .filter((d) => d.isDirectory() && exists(path.join(EXT, d.name, 'manifest.json')))
  .map((d) => d.name);

/** The browser modules of an extension that render UI: panels, contributed views and their shared module. */
function uiFiles(id) {
  const dir = path.join(EXT, id);
  return [...jsIn(path.join(dir, 'panels')), ...jsIn(dir).filter((f) => /^(inspect|library)-/.test(path.basename(f))), ...['common.js'].map((f) => path.join(dir, f)).filter(exists)];
}

const ICONS = new Set([...fs.readFileSync(path.join(ROOT, 'public', 'icons.js'), 'utf8').matchAll(/^ {2}([a-zA-Z][a-zA-Z0-9]*):/gm)].map((m) => m[1]));
const shellCatalog = readJson(path.join(ROOT, 'public', 'locales', 'en.json'));
const catalog = (id, lang) => {
  const f = path.join(EXT, id, 'locales', `${lang}.json`);
  return exists(f) ? readJson(f) : {};
};

/** Lines (1-based) of `re`'s matches in `src`, with the match. */
function hits(src, re) {
  const out = [];
  for (const m of src.matchAll(re)) out.push({ line: src.slice(0, m.index).split('\n').length, m });
  return out;
}

test('every panel declares a known icon and role', () => {
  const problems = [];
  for (const id of extensions) {
    for (const f of jsIn(path.join(EXT, id, 'panels'))) {
      const src = fs.readFileSync(f, 'utf8');
      const icon = src.match(/^export\s+const\s+icon\s*=\s*['"]([A-Za-z0-9_-]+)['"]/m)?.[1];
      const role = src.match(/^export\s+const\s+role\s*=\s*['"]([a-z]+)['"]/m)?.[1];
      if (!icon) problems.push(`${rel(f)}: no literal \`export const icon\``);
      else if (!ICONS.has(icon)) problems.push(`${rel(f)}: icon "${icon}" is not in public/icons.js`);
      if (!role) problems.push(`${rel(f)}: no literal \`export const role\``);
      else if (!ROLES.has(role)) problems.push(`${rel(f)}: unknown role "${role}"`);
    }
  }
  assert.deepEqual(problems, []);
});

test('icons named in UI code and manifests exist', () => {
  const problems = [];
  for (const id of extensions) {
    for (const f of uiFiles(id)) {
      const src = fs.readFileSync(f, 'utf8');
      for (const { line, m } of [...hits(src, /\bicon:\s*'([a-zA-Z][a-zA-Z0-9]*)'/g), ...hits(src, /\biconEl\(\s*'([a-zA-Z][a-zA-Z0-9]*)'/g)]) {
        if (!ICONS.has(m[1])) problems.push(`${rel(f)}:${line}: icon "${m[1]}"`);
      }
    }
    const contributes = readJson(path.join(EXT, id, 'manifest.json')).contributes ?? {};
    for (const [point, entries] of Object.entries(contributes)) {
      for (const [entry, def] of Object.entries(entries ?? {})) {
        if (typeof def?.icon === 'string' && !ICONS.has(def.icon)) problems.push(`ext/${id}/manifest.json: contributes.${point}.${entry}.icon "${def.icon}"`);
      }
    }
  }
  assert.deepEqual(problems, []);
});

test('both catalogs carry the same keys', () => {
  const problems = [];
  // Slovak plurals add `.few`/`.many` forms English does not have.
  const extra = (k) => /\.(few|many)$/.test(k);
  const compare = (where, en, sk) => {
    for (const k of Object.keys(en)) if (!(k in sk)) problems.push(`${where}: "${k}" missing in sk`);
    for (const k of Object.keys(sk)) if (!(k in en) && !extra(k)) problems.push(`${where}: "${k}" missing in en`);
  };
  compare('public/locales', shellCatalog, readJson(path.join(ROOT, 'public', 'locales', 'sk.json')));
  for (const id of extensions) if (exists(path.join(EXT, id, 'locales'))) compare(`ext/${id}/locales`, catalog(id, 'en'), catalog(id, 'sk'));
  assert.deepEqual(problems, []);
});

test("literal t('…') keys exist in the extension's catalog or the shell's", () => {
  const problems = [];
  for (const id of extensions) {
    const own = catalog(id, 'en');
    const has = (k) => k in own || k in shellCatalog || `${k}.other` in own || `${k}.other` in shellCatalog;
    for (const f of uiFiles(id)) {
      const src = fs.readFileSync(f, 'utf8');
      for (const { line, m } of hits(src, /(?<![\w.])t\(\s*'([a-zA-Z0-9_.-]+)'/g)) if (!has(m[1])) problems.push(`${rel(f)}:${line}: "${m[1]}"`);
    }
  }
  assert.deepEqual(problems, []);
});

// A destructive control asks for a second click (`confirm: true`, also a menu item). The
// browser's native confirm() is never used.
test('panels go through the commands API and never use native confirm()', () => {
  const problems = [];
  for (const id of extensions) {
    for (const f of uiFiles(id)) {
      const src = fs.readFileSync(f, 'utf8');
      for (const { line } of hits(src, /\.request\(\s*[`'"][^`'"]*\/@command\//g)) problems.push(`${rel(f)}:${line}: request on <ext>/@command/* (use ctx.commands.run, or ctx.commands.request for the reply)`);
      for (const { line } of hits(src, /(?<![\w.])(?:window\.)?confirm\(/g)) problems.push(`${rel(f)}:${line}: native confirm() (use confirm: true, or a toast)`);
    }
  }
  assert.deepEqual(problems, []);
});

test('header controls come from the header API', () => {
  const problems = [];
  for (const id of extensions) {
    for (const f of uiFiles(id)) {
      const src = fs.readFileSync(f, 'utf8');
      // A custom control (a range slider, a tally) may go in with header.add; selects and buttons have their API.
      for (const { line } of hits(src, /header\.add\(\s*(?:select|button)\(/g)) problems.push(`${rel(f)}:${line}: raw element in the header (use addSelect/addButton)`);
    }
  }
  assert.deepEqual(problems, []);
});

test('panel CSS uses the theme variables, not hex colors', () => {
  const problems = [];
  // Pure white/black stay allowed (ink on a fill, color-mix lightening), like the shell's own stylesheet.
  const allowed = new Set(['#fff', '#ffffff', '#000', '#000000']);
  for (const id of extensions) {
    for (const f of uiFiles(id)) {
      const src = fs.readFileSync(f, 'utf8');
      for (const { line, m } of hits(src, /(?<=[:\s,(])#(?:[0-9a-fA-F]{8}|[0-9a-fA-F]{6}|[0-9a-fA-F]{3,4})\b/g)) {
        const text = src.split('\n')[line - 1];
        if (allowed.has(m[0].toLowerCase()) || /data color/i.test(text)) continue; // a color that is data says so
        problems.push(`${rel(f)}:${line}: ${m[0]}`);
      }
    }
  }
  assert.deepEqual(problems, []);
});

test('text that cannot be selected says so to Safari too', () => {
  const problems = [];
  const files = [path.join(ROOT, 'public/styles.css'), ...extensions.flatMap(uiFiles)];
  for (const f of files) {
    const src = fs.readFileSync(f, 'utf8');
    for (const { line, m } of hits(src, /(?<![-\w])user-select:/g)) {
      const rule = src.slice(src.lastIndexOf('{', m.index), src.indexOf('}', m.index));
      if (!rule.includes('-webkit-user-select:')) problems.push(`${rel(f)}:${line}`);
    }
  }
  assert.deepEqual(problems, []);
});

test('what can be undone is a record that a page may write and that is kept', () => {
  const problems = [];
  let count = 0;
  for (const id of extensions) {
    const manifest = readJson(path.join(EXT, id, 'manifest.json'));
    for (const [key, schema] of Object.entries(manifest.properties ?? {})) {
      if (!('undo' in schema)) continue;
      count++;
      if (schema.undo !== true) problems.push(`${id}: ${key}: "undo" is true or left out`);
      const def = schema.$ref ? manifest.$defs[schema.$ref.split('/').pop()] : {};
      const own = { ...def, ...schema };
      if (own.readOnly || own.persist === false) problems.push(`${id}: ${key} is ${own.readOnly ? 'read-only' : 'not persisted'}`);
    }
  }
  assert.ok(count > 20);
  assert.deepEqual(problems, []);
});

test('no two extensions ship a factory layout with the same id', () => {
  // The shell seeds one layout per id, the first extension's: the second would never be seen.
  const owner = new Map();
  const problems = [];
  for (const id of extensions) {
    const dir = path.join(EXT, id, 'layouts');
    for (const f of exists(dir) ? fs.readdirSync(dir) : []) {
      if (owner.has(f)) problems.push(`layouts/${f}: ${owner.get(f)} and ${id}`);
      owner.set(f, id);
    }
  }
  assert.deepEqual(problems, []);
});

test('a field that searches its owner (x-ui.suggest, x-ui.pick) names a request that extension serves, or the keys to offer', () => {
  const graphics = path.join(ROOT, 'ograf', 'graphics');
  const files = [
    ...extensions.map((id) => path.join(EXT, id, 'manifest.json')),
    ...fs.readdirSync(graphics, { recursive: true }).filter((f) => f.endsWith('.ograf.json')).map((f) => path.join(graphics, f)),
  ];
  const wrong = [];
  let checked = 0;
  for (const file of files) {
    JSON.stringify(readJson(file), (key, value) => {
      if (!['suggest', 'pick'].includes(key) || typeof value !== 'string') return value;
      checked++;
      if (!value.includes('@')) {
        // The records it offers: a key pattern, or in a cue item's target a key with `{name}` parts.
        if (!/^[a-z0-9-]+(\/([\w-]+|\*|\{[\w-]+\}))+$/.test(value) || !/[*{]/.test(value)) wrong.push(`${rel(file)}: ${value}`);
        return value;
      }
      const [, id, op] = /^([a-z0-9-]+)\/@([\w-]+)$/.exec(value) ?? [];
      const backend = id && path.join(EXT, id, 'backend.js');
      const src = backend && exists(backend) ? fs.readFileSync(backend, 'utf8') : '';
      // Served by its literal key, or as an entry of the extension's table of requests (`<id>/@${op}`).
      if (!src.includes(`'${value}'`) && !(src.includes(`${id}/@\${op}`) && new RegExp(`^\\s+${op}: `, 'm').test(src))) wrong.push(`${rel(file)}: ${value}`);
      return value;
    });
  }
  assert.ok(checked >= 4, 'the known search fields were found');
  assert.deepEqual(wrong, []);
});

test('a command for an object (x-ui.for) names its own keys and arguments, and a known icon', () => {
  const wrong = [];
  let checked = 0;
  for (const id of extensions) {
    for (const { kind, pattern, schema, root } of schemaEntries([{ id, ...readJson(path.join(EXT, id, 'manifest.json')) }])) {
      const input = kind === 'command' ? deref(schema, root) : {};
      const { for: address, icon } = input['x-ui'] ?? {};
      if (address === undefined) continue;
      checked++;
      if (![`${id}/`, `config/${id}/`, `channel/${id}/`].some((own) => address.startsWith(own))) wrong.push(`${pattern}: ${address}`);
      for (const [, name] of address.matchAll(/\{([\w-]+)\}/g)) if (!input.properties?.[name]) wrong.push(`${pattern}: no argument ${name}`);
      if (icon !== undefined && !ICONS.has(icon)) wrong.push(`${pattern}: icon "${icon}"`);
    }
  }
  assert.ok(checked >= 4, 'the known commands were found');
  assert.deepEqual(wrong, []);
});

test('a manifest does not repeat the catalog keys that are derived for it', () => {
  const problems = [];
  const walk = (id, declared, bare, at) => {
    for (const k of ['titleKey', 'descriptionKey']) if (declared[k] !== undefined && declared[k] === bare[k]) problems.push(`ext/${id}/manifest.json: ${at} needs no ${k} "${declared[k]}"`);
    for (const [k, v] of Object.entries(declared)) if (v && typeof v === 'object' && bare[k]) walk(id, v, bare[k], `${at}/${k}`);
  };
  const without = (v) => (Array.isArray(v) ? v.map(without) : v && typeof v === 'object' ? Object.fromEntries(Object.entries(v).flatMap(([k, x]) => (/^(title|description)Key$/.test(k) && typeof x === 'string' ? [] : [[k, without(x)]]))) : v);
  for (const id of extensions) {
    const manifest = readJson(path.join(EXT, id, 'manifest.json'));
    const { $defs = {}, properties = {} } = manifest;
    walk(id, { $defs, properties }, withManifestKeys(without({ id, $defs, properties })), '');
  }
  assert.deepEqual(problems, []);
});

test('a manifest does not label an enum value with the titleKey.value key it would derive anyway', () => {
  const problems = [];
  const walk = (id, node, at) => {
    if (!node || typeof node !== 'object') return;
    const titleKey = node.titleKey;
    for (const [value, key] of Object.entries(node['x-ui']?.labels ?? {})) {
      if (titleKey && key === `${titleKey}.${value}`) problems.push(`ext/${id}/manifest.json: ${at} labels "${value}" as "${key}"`);
    }
    for (const [k, v] of Object.entries(node.properties ?? {})) walk(id, v, `${at}.${k}`);
    if (node.items) walk(id, node.items, `${at}[]`);
    if (node.additionalProperties) walk(id, node.additionalProperties, `${at}.*`);
  };
  for (const id of extensions) {
    const manifest = withManifestKeys({ id, ...readJson(path.join(EXT, id, 'manifest.json')) });
    for (const [k, v] of Object.entries(manifest.$defs ?? {})) walk(id, v, `$defs.${k}`);
    for (const [k, v] of Object.entries(manifest.properties ?? {})) walk(id, v, k);
  }
  assert.deepEqual(problems, []);
});

test("an extension imports the hub's modules by name (@studio/…), never by their place in the repository", () => {
  const problems = [];
  for (const f of fs.readdirSync(EXT, { recursive: true }).filter((x) => /\.m?js$/.test(x) && !x.includes('node_modules'))) {
    for (const { line, m } of hits(fs.readFileSync(path.join(EXT, f), 'utf8'), /(?:from|import\()\s*'((?:\.\.\/)+(?:public|sdk)\/[^']+)'/g)) problems.push(`ext/${f}:${line}: ${m[1]}`);
  }
  assert.deepEqual(problems, []);
});
