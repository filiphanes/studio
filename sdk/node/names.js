/**
 * What a backend may import of the hub, wherever its folder is (docs/extensions.md "The hub's modules"):
 *
 *   @studio/<name>        the modules that panels import by the same name (public/importmap.json)
 *   @studio/node/<name>   the helpers for Node.js in this folder: SDK below
 *
 * host.js loads this before the backend, and test/run.mjs before the tests. A test of your own extension:
 * `node --import <hub>/sdk/node/names.js --test`.
 */
import fs from 'node:fs';
import { registerHooks } from 'node:module';

const ROOT = new URL('../../', import.meta.url).href;
const SDK = ['ext-http', 'files', 'osc', 'pace', 'values', 'commands', 'params', 'zenoh']; // the last three for tests: a backend has them in its ctx

const { imports } = JSON.parse(fs.readFileSync(new URL('public/importmap.json', ROOT), 'utf8'));
const names = new Map([
  ...Object.entries(imports).map(([name, file]) => [name, `${ROOT}public${file}`]),
  ...SDK.map((name) => [`@studio/node/${name}`, `${ROOT}sdk/node/${name}.js`]),
]);

function hubFile(specifier, parent) {
  if (!specifier.startsWith('@studio/')) return null;
  const file = names.get(specifier);
  if (file) return file;
  throw Object.assign(new Error(`This hub has no module ${specifier} (imported from ${parent}): docs/extensions.md "The hub's modules"`), { code: 'ERR_MODULE_NOT_FOUND' });
}

registerHooks({
  resolve: (specifier, context, next) => next(hubFile(specifier, context.parentURL) ?? specifier, context),
});
