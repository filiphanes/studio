/**
 * What the playout panels share: the engine notice of Inputs and Outputs, their status cell, the remove action, and
 * the names, ids and defaults of a record the operator adds. Every function takes what it needs; nothing here keeps
 * state of its own.
 */
import { extensionStatus, onExtensionsChange } from '@studio/extensions';
import { idFrom } from '@studio/keyexpr';
import { defaultsFor } from '@studio/schema-registry';
import { schemaFor } from '@studio/schemas';
import { engineNotice, engineRecord } from './engine-notice.js';
import { CONFIG_KEY, nodeOf, watchNode } from './node.js';
import { missingFactories } from './pipelines.js';

const STATUS_CSS = `
.io-state { display:flex; flex-direction:column; justify-content:center; gap:1px; min-width:0; }
.io-state-line { display:flex; align-items:center; gap:5px; min-width:0; }
.io-state-text { min-width:0; overflow:hidden; text-overflow:ellipsis; white-space:nowrap; color:var(--text-dim); }
.io-state:is(.error, .lost, .unavailable) .io-state-text { color:var(--err-text); }
.io-error { min-width:0; overflow:hidden; text-overflow:ellipsis; white-space:nowrap; font:10px/1.15 var(--mono); color:var(--err-text); }
`;

// ───────────────────────── status ─────────────────────────

/** A status state in the panel's language; an unknown state falls back to its token, not a locale key. */
export function stateLabel(t, state) {
  const key = `state.${state}`;
  const text = t(key);
  return text === key ? String(state ?? 'idle') : text;
}

/** What an input's or output's kind is called, or nothing while there is no record. */
export const kindLabel = (t, record) => (record?.kind ? t(`kind.${record.kind}`) : '');

/** An input's state: "Ready", not "Live", because it says the source delivers; on air is the tally's word. */
export const inputStateLabel = (t, state) => (state === 'live' ? t('inputs.ready') : stateLabel(t, state));

/** A table's status cell: the health light, the state's `label`, an `extra` readout beside it and the `error` under it. */
export function statusCell(ctx, { state, label, error = '', pulse = false, extra = null }) {
  const { h, healthLevel, injectCss } = ctx.ui;
  injectCss('playout-io-status', STATUS_CSS);
  const led = h('sc-led', { state: healthLevel(state) || null, pulse });
  return h(
    'div',
    { class: `io-state ${state}`, title: error || label },
    h('div', { class: 'io-state-line' }, led, h('span', { class: 'io-state-text' }, label), extra),
    error ? h('div', { class: 'io-error', title: error }, error) : null,
  );
}

/**
 * The notice over a table while the engine cannot serve it (engine-notice.js), from the backend's state and the engine's
 * own records (the live agents' `ext/gst/<agent>`, `gst/<node>/status`). `{ el, runtimeMark(side, kind) }`: a kind whose
 * optional runtime the node lacks (its status field `elements`) says so in the add menu. It can still be added: the
 * record waits as `unavailable` until the plugin is installed or the node changes.
 */
export function engineBanner(ctx, className) {
  const { t } = ctx;
  let online = ctx.backend.online;
  let status;
  const text = ctx.ui.h('span', {});
  const el = ctx.ui.Banner({ class: className, level: 'warn', hidden: true }, text);
  const update = () => {
    const notice = engineNotice(t, { online, ext: engineRecord(Object.values(extensionStatus('gst')?.agents ?? {})), status });
    text.textContent = notice;
    el.hidden = !notice;
  };
  ctx.addDisposer(onExtensionsChange((id, change) => id === 'gst' && change.status && update()));
  watchNode(ctx.kv, 'status', (value) => {
    status = value;
    update();
  });
  ctx.backend.onChange((up) => {
    online = up;
    update();
  });
  return {
    el,
    runtimeMark(side, kind) {
      const missing = missingFactories(status, side, kind);
      if (!missing.length) return {};
      const node = nodeOf(ctx.kv.get(CONFIG_KEY));
      return { hint: t('runtime.missing', { node }), title: t('runtime.missingTitle', { node, factories: missing.join(', ') }) };
    },
  };
}

/** The table `actions` of a list whose rows can only be removed: a trash button that holds. */
export const removeAction = (title, onRemove) => ({
  width: '32px',
  title: '',
  version: (r) => r.id,
  cell: (r) => [{ icon: 'trash', title, danger: true, confirm: true, onClick: () => onRemove(r.id) }],
});

// ───────────────────────── a new record ─────────────────────────

/** A new record's declared defaults, or `fallback` while the key's schema is not known. */
export function recordDefaults(key, fallback) {
  const hit = schemaFor(key);
  return hit ? (defaultsFor(hit.schema, hit.root) ?? {}) : fallback;
}

/** An id made from the name that none of `taken` has, or null. The backend checks it again. */
export function freeId(name, taken, fallback) {
  const ids = new Set(taken);
  const id = idFrom(name, ids, { max: 40, fallback });
  return ids.has(id) ? null : id;
}

/** The first of `nameOf(1)`, `nameOf(2)`, … that no record is called. */
export function numberedName(records, nameOf) {
  const names = new Set([...records].map((rec) => rec?.name));
  let n = 1;
  while (names.has(nameOf(n))) n++;
  return nameOf(n);
}

/** The `order` that puts a new record last. */
export const nextOrder = (records) => [...records].reduce((max, rec) => Math.max(max, Number(rec?.order) + 1 || 0), 0);

/** Sorts `[id, record]` entries by the record's `order`, then name, then id. */
export const byOrder = ([a, ra], [b, rb]) =>
  (Number(ra?.order) || 0) - (Number(rb?.order) || 0) || String(ra?.name || a).localeCompare(String(rb?.name || b)) || a.localeCompare(b);

/** The first SRT port from `from` that no `urls` entry uses, so two listener defaults do not fight over one socket. */
export function freeSrtPort(urls, from) {
  const used = new Set([...urls].map((url) => Number(/^srt:\/\/[^/?#]*:(\d+)/i.exec(String(url ?? ''))?.[1])));
  let port = from;
  while (used.has(port)) port++;
  return port;
}
