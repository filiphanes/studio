/**
 * Registry records → what the UI shows. The hub writes panels.* and outputs.* records as the declaration plus the
 * as load facts ({ module, icon? } / { url }); actions.* records are written by extension backends at runtime
 * (ctx.actions.register) as { keys?, scope? }. Legacy { extension, panel|output|action } records still read.
 * The extension's name, translations, locales
 * and revision live once in ext.<id>: each def takes that record as its second argument, so one panel record does
 * not repeat the whole extension description and locale list. Records from elsewhere may still embed the optional
 * `id`, `baseUrl`, `rev`, `extensionName`, `extensionI18n` and `locales` fields; they win over the ext.<id> values.
 *
 *   panelDef(record, id, ext)   panels.<ext>.<panel>  → { id, panel, extension, extensionName, title, icon,
 *                                                       description, moduleUrl, baseUrl, locales, i18n, rev }
 *   outputDef(record, id, ext)  outputs.<ext>.<id>    → { id, extension, extensionName, title, url, i18n }
 *   actionDef(record, id, ext)  actions.<ext>.<id>    → { id, extension, group, title?, description?, keys, scope,
 *                                                       publish?, i18n }
 * Panel/output records are only `{ module, icon? }` / `{ url }`; their titles and descriptions are locale keys
 * `panels.<ext>.<id>` / `outputs.<ext>.<id>` (plus `.description`) in the extension catalog.
 * `i18n` is per language: the item's own strings (legacy records) plus `extensionName`, which is what
 * `localized()` reads. New action records are `{ keys?, scope? }`; title and description are locale keys
 * `actions.<ext>.<id>` and `.description` in the extension catalog.
 */

/** The item's translations with the extension's localized name added (as `extensionName`). */
function mergeI18n(own, extensionI18n) {
  const out = {};
  for (const lang of new Set([...Object.keys(own ?? {}), ...Object.keys(extensionI18n ?? {})])) {
    out[lang] = { ...(own?.[lang] ?? {}), ...(extensionI18n?.[lang]?.name ? { extensionName: extensionI18n[lang].name } : {}) };
  }
  return Object.keys(out).length ? out : null;
}

/** Record id: the writer's `id` when it has one, else `<ext>/<panel>` / `<ext>.<action>`. */
export const recordId = (r, kind) => r.id ?? (r.extension && r[kind]?.id ? `${r.extension}${kind === 'action' ? '.' : '/'}${r[kind].id}` : '');
const baseUrlOf = (r, ext) => r.baseUrl ?? ext?.baseUrl ?? (r.extension ? `/ext/${r.extension}/` : '');

const splitId = (id, sep) => {
  const at = String(id ?? '').indexOf(sep);
  return at < 0 ? ['', String(id ?? '')] : [String(id).slice(0, at), String(id).slice(at + 1)];
};

export function panelDef(r, id, ext = null) {
  const p = r.panel ?? r; // { module, icon? } or a legacy { extension, panel: {…} }
  const [ownExt, panel] = splitId(id ?? recordId(r, 'panel'), '/');
  const extension = r.extension ?? ownExt;
  const ownI18n = p.i18n; // legacy records only; titles live in the locale catalogs
  return {
    id: id ?? recordId(r, 'panel'),
    panel: p.id ?? panel,
    extension,
    extensionName: r.extensionName ?? ext?.name ?? extension,
    title: p.title ?? p.id ?? panel,
    icon: p.icon ?? null,
    description: p.description ?? '',
    moduleUrl: p.module ?? null, // the panel's ES module, relative to baseUrl
    baseUrl: baseUrlOf(r, ext),
    locales: r.locales ?? ext?.locales ?? [],
    i18n: mergeI18n(ownI18n, r.extensionI18n ?? ext?.i18n),
    rev: r.rev ?? ext?.rev ?? null,
  };
}

export function outputDef(r, id, ext = null) {
  const o = r.output ?? r;
  const [ownExt, output] = splitId(id ?? recordId(r, 'output'), '/');
  const extension = r.extension ?? ownExt;
  const baseUrl = baseUrlOf(r, ext);
  const url = /^(https?:)?\/\//.test(o.url) ? o.url : `${baseUrl}${String(o.url ?? '').replace(/^\.?\//, '')}`;
  const ownI18n = o.i18n; // legacy records only; titles live in the locale catalogs
  return {
    id: id ?? recordId(r, 'output'),
    extension,
    extensionName: r.extensionName ?? ext?.name ?? extension,
    title: o.title ?? o.id ?? output,
    url,
    i18n: mergeI18n(ownI18n, r.extensionI18n ?? ext?.i18n),
  };
}

export function actionDef(r, id, ext = null) {
  const a = r.action ?? r; // { extension, action } (legacy) or the flat { keys?, scope? }
  const dot = String(id ?? '').indexOf('.');
  const extension = r.extension ?? (dot > 0 ? id.slice(0, dot) : '');
  return {
    id: id ?? recordId(r, 'action'),
    extension,
    group: r.extensionName ?? ext?.name ?? extension,
    ...(a.title ? { title: a.title } : {}),
    ...(a.description ? { description: a.description } : {}),
    keys: Array.isArray(a.keys) ? a.keys.map((k) => String(k).toLowerCase()) : [],
    scope: a.scope === 'panel' ? 'panel' : 'global',
    ...(a.publish?.subject ? { publish: { subject: a.publish.subject, ...('value' in a.publish ? { value: a.publish.value } : {}) } } : {}),
    i18n: mergeI18n(a.i18n, r.extensionI18n ?? ext?.i18n),
  };
}
