/**
 * i18n: a tiny message-catalog runtime, import-mapped as `@studio/i18n`,
 * so the shell and every extension use the same locale.
 *
 *   t('ext.restart')                          → "Restart" / "Reštartovať"
 *   t('kv.count', { n: 3 })                   → plural via Intl.PluralRules: kv.count.one|few|many|other
 *   t('toast.reloaded', { name })             → "{name} reloaded"
 *   localized(def, 'title')                   → def.i18n?.[lang]?.title ?? def.title
 *
 * Catalogs are flat JSON files: /locales/<lang>.json for the shell and
 * /ext/<id>/locales/<lang>.json for extensions (the hub derives the language
 * list from that folder and reports it in ext.<id>). Lookup order: extension/lang → extension/en →
 * shell/lang → shell/en → the key itself.
 *
 * `locale` is a VanJS state, so t() inside a VanJS binding re-renders on a
 * language switch. Panels are remounted by the shell on a switch, so
 * imperative code can call t() once.
 */
import van from 'vanjs-core';

export const LANGUAGES = { en: 'English', sk: 'Slovenčina' };
export const FALLBACK = 'en';

const catalogs = new Map(); // ns → Map(lang → messages)
const loads = new Map(); // `${ns}|${base}` → { rev, promise }
const plurals = new Map();
const listeners = new Set();

const store = {
  get: (k) => {
    try {
      return localStorage.getItem(k);
    } catch {
      return null;
    }
  },
  set: (k, v) => {
    try {
      localStorage.setItem(k, v);
    } catch {
      /* private mode */
    }
  },
};

function detect() {
  const saved = store.get('studio.lang');
  if (saved && saved in LANGUAGES) return saved;
  for (const l of navigator.languages ?? [navigator.language]) {
    const base = String(l).slice(0, 2).toLowerCase();
    if (base === 'cs') return 'sk'; // Czech speakers read Slovak comfortably
    if (base in LANGUAGES) return base;
  }
  return FALLBACK;
}

export const locale = van.state(detect());
// Bumped when any catalog arrives, so t() inside a binding re-renders when a lazily loaded
// extension catalog makes a title/description available.
export const catalogVersion = van.state(0);
document.documentElement.lang = locale.val;

export function setLocale(lang) {
  if (!(lang in LANGUAGES) || lang === locale.val) return;
  locale.val = lang;
  store.set('studio.lang', lang);
  document.documentElement.lang = lang;
  for (const fn of listeners) {
    try {
      fn(lang);
    } catch (err) {
      console.error('[i18n] listener threw', err);
    }
  }
}

export const onLocaleChange = (fn) => {
  listeners.add(fn);
  return () => listeners.delete(fn);
};

export function register(ns, lang, messages) {
  let byLang = catalogs.get(ns);
  if (!byLang) catalogs.set(ns, (byLang = new Map()));
  byLang.set(lang, { ...(byLang.get(lang) ?? {}), ...messages });
  catalogVersion.val++;
}

/** Fetch `<baseUrl>locales/<lang>.json` for each language. Cached per namespace and revision. */
export function loadCatalogs(ns, baseUrl, langs = [], { rev = null } = {}) {
  const key = `${ns}|${baseUrl}`;
  const prev = loads.get(key);
  if (prev && prev.rev === rev) return prev.promise;
  const promise = Promise.all(
    langs.map(async (lang) => {
      const url = new URL(`locales/${lang}.json`, new URL(baseUrl, location.href));
      if (rev != null) url.searchParams.set('v', rev);
      const res = await fetch(url, { cache: 'no-cache' });
      if (!res.ok) throw new Error(`${url.pathname} → HTTP ${res.status}`);
      register(ns, lang, await res.json());
    }),
  ).catch((err) => {
    console.warn(`[i18n] ${ns}: ${err.message}`);
    if (loads.get(key)?.promise === promise) loads.delete(key); // not cached: the next load tries again
  });
  loads.set(key, { rev, promise });
  return promise;
}

const get = (ns, lang, key) => catalogs.get(ns)?.get(lang)?.[key];

function find(ns, lang, key) {
  return get(ns, lang, key) ?? get(ns, FALLBACK, key) ?? (ns !== 'shell' ? (get('shell', lang, key) ?? get('shell', FALLBACK, key)) : undefined);
}

export function t(key, params, ns = 'shell') {
  catalogVersion.val; // read inside VanJS bindings → reactive to late catalog loads
  const lang = locale.val; // read inside VanJS bindings → reactive
  let msg;
  if (params && typeof params.n === 'number') {
    let rules = plurals.get(lang);
    if (!rules) plurals.set(lang, (rules = new Intl.PluralRules(lang)));
    msg = find(ns, lang, `${key}.${rules.select(params.n)}`) ?? find(ns, lang, `${key}.other`);
  }
  msg ??= find(ns, lang, key) ?? key;
  return params ? msg.replace(/\{(\w+)\}/g, (m, p) => (params[p] ?? m)) : msg;
}

/**
 * A string of one extension's own catalog, or null: no shell fallback. Titles of declarations use it — their locale
 * key is the declaration's path in the manifest (`panels.<id>`, `commands.<id>`, `outputs.<id>`,
 * `contributes.<point>.<id>`, plus `.description`) — so a missing title falls back to the caller's default (the id),
 * never to an unrelated shell string with the same key.
 */
export function ownText(key, ns) {
  catalogVersion.val; // reactive to late catalog loads, like t()
  return ns ? (get(ns, locale.val, key) ?? get(ns, FALLBACK, key) ?? null) : null;
}

/** Translated field of a record carrying `i18n: { sk: { title } }`, else the record's own field. */
export const localized = (obj, field) => obj?.i18n?.[locale.val]?.[field] ?? obj?.[field];

export const formatDate = (d, opts) => new Date(d).toLocaleDateString(locale.val, opts);
export const formatNumber = (n, opts) => new Intl.NumberFormat(locale.val, opts).format(n);

/** A namespaced view for one extension: { t, localized, locale, lang, formatDate, formatNumber, onLocaleChange }. */
export function scoped(ns) {
  return {
    t: (key, params) => t(key, params, ns),
    localized,
    locale,
    get lang() {
      return locale.val;
    },
    languages: LANGUAGES,
    formatDate,
    formatNumber,
    onLocaleChange,
  };
}
