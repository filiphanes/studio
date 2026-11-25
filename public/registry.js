/**
 * Registry records → what the UI shows. The hub writes panel.* and output.* records as load facts
 * ({ module, icon? } / { url }); command.* records are written by extension backends at runtime
 * (ctx.commands.register) as { keys?, scope? }. A backend may also write output.<ext>.<id> records with its own
 * `title` (OGraf renderers). The extension's name, translations and revision live once in the extension info
 * (public/extensions.js), passed as each def's third argument.
 *
 *   panelDef(record, id, ext)   panel.<ext>.<panel>  → { id, panel, extension, extensionName, title, icon,
 *                                                       description, moduleUrl, baseUrl, locales, i18n, rev }
 *   outputDef(record, id, ext)  output.<ext>.<id>    → { id, extension, extensionName, title, url, i18n }
 *   commandDef(record, id, ext)  command.<ext>.<id>    → { id, extension, group, keys, scope, i18n }
 *
 * Titles and descriptions are locale keys `panel.<ext>.<id>`, `output.<ext>.<id>`, `command.<ext>.<id>` (plus
 * `.description`) in the extension catalog. `i18n` carries the extension's localized name (`extensionName`), which
 * is what `localized()` reads.
 */

/** Per language: the extension's localized name as `extensionName`. */
function nameI18n(extensionI18n) {
  const out = {};
  for (const [lang, v] of Object.entries(extensionI18n ?? {})) if (v?.name) out[lang] = { extensionName: v.name };
  return Object.keys(out).length ? out : null;
}

const splitId = (id, sep) => {
  const at = String(id ?? '').indexOf(sep);
  return at < 0 ? ['', String(id ?? '')] : [String(id).slice(0, at), String(id).slice(at + 1)];
};
const baseUrlOf = (ext, extension) => ext?.baseUrl ?? (extension ? `/ext/${extension}/` : '');

export function panelDef(r, id, ext = null) {
  const [extension, panel] = splitId(id, '/');
  return {
    id,
    panel,
    extension,
    extensionName: ext?.name ?? extension,
    title: r.title ?? panel,
    icon: r.icon ?? null,
    description: r.description ?? '',
    moduleUrl: r.module ?? null, // the panel's ES module, relative to baseUrl
    baseUrl: baseUrlOf(ext, extension),
    locales: ext?.locales ?? [],
    i18n: nameI18n(ext?.i18n),
    rev: ext?.rev ?? null,
  };
}

export function outputDef(r, id, ext = null) {
  const [extension, output] = splitId(id, '/');
  const url = /^(https?:)?\/\//.test(r.url) ? r.url : `${baseUrlOf(ext, extension)}${String(r.url ?? '').replace(/^\.?\//, '')}`;
  return {
    id,
    extension,
    extensionName: ext?.name ?? extension,
    title: r.title ?? output,
    url,
    i18n: nameI18n(ext?.i18n),
  };
}

export function commandDef(r, id, ext = null) {
  const [extension] = splitId(id, '.');
  return {
    id,
    extension,
    group: ext?.name ?? extension,
    keys: Array.isArray(r.keys) ? r.keys.map((k) => String(k).toLowerCase()) : [],
    scope: r.scope === 'panel' ? 'panel' : 'global',
    i18n: nameI18n(ext?.i18n),
  };
}
