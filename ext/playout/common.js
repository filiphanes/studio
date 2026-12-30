/**
 * What the playout panels share: the engine notice of Inputs and Outputs, their status cell, the remove action and
 * the ordering of records. Every function takes what it needs; nothing here keeps state of its own.
 */
import { extensionStatus } from '@studio/extensions';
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
  ctx.onExtensionsChange((id, change) => id === 'gst' && change.status && update());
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

/** The first of `nameOf(1)`, `nameOf(2)`, … that no record is called; the panel passes the translated label. */
export { numberedName } from './server/records.js';

/** A backend request with the panel's error toast when it fails; resolves to the reply or null. */
export const requestRecord = (ctx, key, arg, message) =>
  ctx.bus.request(key, arg).catch((err) => {
    ctx.toast?.(message ? `${message}: ${err.message}` : err.message, 'error');
    return null;
  });

/** Sorts `[id, record]` entries by the record's `order`, then name, then id. */
export const byOrder = ([a, ra], [b, rb]) =>
  (Number(ra?.order) || 0) - (Number(rb?.order) || 0) || String(ra?.name || a).localeCompare(String(rb?.name || b)) || a.localeCompare(b);

// ───────────────────────── header editing ─────────────────────────

/** A header input edited in place: Enter commits, Escape or blur ends it; one at a time. */
export function inlineHeaderEditor(ctx) {
  let active = null;
  return ({ label, value, width = '64px', onCommit, onFinish }) => {
    if (active) return;
    const field = ctx.header.addInput({ value: String(value), title: label, grow: false });
    field.el.style.width = width;
    field.el.setAttribute('aria-label', label);
    active = field;
    let done = false;
    const finish = (commit) => {
      if (done) return;
      done = true;
      active = null;
      const raw = field.value;
      field.remove();
      if (commit) onCommit(raw.trim());
      onFinish?.();
    };
    field.el.addEventListener(
      'keydown',
      (e) => {
        if (e.key === 'Enter') {
          e.preventDefault();
          e.stopPropagation();
          finish(true);
        } else if (e.key === 'Escape') {
          e.preventDefault();
          e.stopPropagation();
          finish(false);
        }
      },
      true,
    );
    field.el.addEventListener('blur', () => finish(true));
    field.focus();
    field.el.select();
  };
}
