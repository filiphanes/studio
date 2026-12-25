/**
 * What a backend may import of the hub, wherever its folder is (docs/extensions.md "The hub's modules"):
 *
 *   @studio/<name>        the modules that panels import by the same name (public/importmap.json)
 *   @studio/node/<name>   the helpers for Node.js in this folder: SDK below
 *
 * An extension in the user's folder (`ext/` in the hub's working folder) may also use the paths of a checkout,
 * `../../public/…` and `../../sdk/…`, so that a copy of a bundled one runs there as it is.
 *
 * host.js loads this before the backend. A test of an extension: `node --import <hub>/sdk/node/names.js --test`.
 */
import fs from 'node:fs';
import { registerHooks } from 'node:module';
import { pathToFileURL } from 'node:url';

const ROOT = new URL('../../', import.meta.url).href;
const SDK = ['ext-http', 'files', 'osc', 'pace', 'values'];

const { imports } = JSON.parse(fs.readFileSync(new URL('public/importmap.json', ROOT), 'utf8'));
const names = new Map([
  ...Object.entries(imports).map(([name, file]) => [name, `${ROOT}public${file}`]),
  ...SDK.map((name) => [`@studio/node/${name}`, `${ROOT}sdk/node/${name}.js`]),
]);

/** The folder above the extensions folder, where a checkout has public/ and sdk/. */
const above = (() => {
  const { dir } = JSON.parse(process.env.STUDIO_EXTENSION || '{}');
  return dir ? new URL('../../', `${pathToFileURL(fs.realpathSync(dir)).href}/`).href : ROOT;
})();

function hubFile(specifier, parent) {
  if (specifier.startsWith('@studio/')) {
    const file = names.get(specifier);
    if (file) return file;
    throw Object.assign(new Error(`This hub has no module ${specifier} (imported from ${parent}): docs/extensions.md "The hub's modules"`), { code: 'ERR_MODULE_NOT_FOUND' });
  }
  if (above === ROOT || !specifier.startsWith('../') || !parent?.startsWith(above)) return null;
  const file = new URL(specifier, parent).href;
  return ['public/', 'sdk/'].some((folder) => file.startsWith(above + folder)) ? ROOT + file.slice(above.length) : null;
}

registerHooks({
  resolve: (specifier, context, next) => next(hubFile(specifier, context.parentURL) ?? specifier, context),
});
