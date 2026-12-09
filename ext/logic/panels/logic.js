/**
 * Logic panel: one folding editor for every reactive function.
 *
 * A rule is `{ name, enabled, in, out, code }` (ext/logic/common.js): inputs and outputs are aliases of keys
 * (Zenoh keys: `kv/…` for stored state, any other key for the bus; an input may have a default), the code reads `inp.<alias>` and writes
 * `out.<alias>`, and the backend runs it whenever an input changes (once every input without a default has a
 * value). The open function shows its inputs and outputs as two small tables above the code.
 *
 * The list folds to the name and trigger (Run) button; only the open function has an editor, and its
 * name is edited in place in the row. The code editor grows with its lines, up to 90 % of the panel.
 * The selected id, like the open/help state, is view state (`ctx.state`), not KV.
 */
export const icon = 'actions'; // the panel menu reads this literal (core/src/manifest.rs discover_panels)
export const role = 'configure';

import { idFrom } from '@studio/keyexpr';
import { CSS } from '../style.js';
import { emptyRule, inputOf, isAlias, isLegacyRule, isRuleKey, preview, ruleProblems } from '../common.js';
import { REVEAL_CHANNEL, ruleKey } from '@studio/link-rule';

const SAVE_MS = 450;

const same = (a, b) => {
  try {
    return JSON.stringify(a) === JSON.stringify(b);
  } catch {
    return a === b;
  }
};

export function mount(el, ctx) {
  ctx.ui.injectCss('logic-panels', CSS);
  const t = (key, params) => ctx.t(key, params);
  const { div, span, button, input, textarea, pre } = ctx.van.tags;

  const rules = new Map(); // id → KV record
  let statuses = {}; // id → backend status
  let openId = ctx.state.get().open ?? null;
  let helpOpen = ctx.state.get().help === true;
  let filter = '';
  let draft = null;
  let rev = 0;
  let dirty = false;
  let saving = false;
  let pendingSave = false;
  let conflict = false;
  let lastSaved = null; // the record we last wrote; its echo is not a competing edit
  let savingSnapshot = null; // the payload of the write in flight
  let saveTimer = 0;
  let statusTimer = 0;
  let disposed = false;
  let lastResult = null;
  let listKey = '';
  const rowViews = new Map(); // id → { root, toggle, nameEl, statusEl, enBtn, body }
  let editor = null; // DOM of the open editor
  let countText = null;
  let resultEl = null;
  let conflictEl = null;

  const entry = () => (openId ? ctx.kv.entry(ruleKey(openId)) : null);
  const currentStatus = (id = openId) => (id ? statuses[id] : null);
  const isOnline = () => ctx.backend.online;
  /** An alias typed twice on one side: the draft (an object) keeps only one, so the rule must not be saved. */
  const duplicateAlias = () => {
    if (!editor?.io) return false;
    return ['in', 'out'].some((side) => {
      const seen = new Set();
      for (const row of editor.io.querySelectorAll(`.lg-io-side.${side} .lg-io-row`)) {
        const alias = row.querySelector('[data-role="alias"]').value.trim();
        const key = row.querySelector('[data-role="key"]').value.trim();
        if (!alias && !key) continue;
        if (seen.has(alias)) return true;
        seen.add(alias);
      }
      return false;
    });
  };
  const canSave = () => !!draft && !isLegacyRule(draft) && ruleProblems(draft).length === 0 && !duplicateAlias();

  // ── small status helpers ────────────────────────────────────────────
  const statusInfo = (id) => {
    const s = currentStatus(id);
    if (!isOnline()) return { text: t('status.offline'), cls: 'off', title: '' };
    if (!s) return { text: '—', cls: 'idle', title: '' };
    if (s.errorKind === 'format') return { text: t('status.oldFormat'), cls: 'err', title: s.lastError ?? '' };
    if (s.compiled === false) return { text: t('status.error'), cls: 'err', title: s.lastError ?? '' };
    if (s.tripped) return { text: t('status.loop'), cls: 'err', title: s.lastError ?? '' };
    if (s.lastError) return { text: t('status.error'), cls: 'err', title: s.lastError };
    if (!s.enabled) return { text: t('status.disabled'), cls: 'off', title: '' };
    if (!s.ready) return { text: t('status.waiting'), cls: 'wait', title: t('status.waitingTitle') };
    if (!s.runs) return { text: t('status.ready'), cls: 'idle', title: '' };
    return { text: t('status.runs', { n: s.runs }), cls: 'ok', title: '' };
  };
  const toggleClass = (node, on) => node.classList.toggle('on', !!on);

  // ── saving ──────────────────────────────────────────────────────────
  const clearSaveTimer = () => {
    if (saveTimer) clearTimeout(saveTimer);
    saveTimer = 0;
  };
  const markDirty = () => {
    if (!draft) return;
    if (isLegacyRule(draft)) {
      // An old record (input[...] and return) takes the new shape on its first edit; its code is rewritten by hand.
      draft.in = {};
      draft.out = {};
      if (editor) editor.legacy.hidden = true;
    }
    dirty = true;
    lastResult = null;
    renderResult();
    updateHeader(openId);
    clearSaveTimer();
    if (!conflict) saveTimer = setTimeout(() => saveNow(), SAVE_MS);
  };

  const saveNow = async ({ force = false } = {}) => {
    if (!draft || !openId || (!force && conflict)) return false;
    clearSaveTimer();
    if (saving) {
      pendingSave = true;
      return false;
    }
    if (!canSave()) {
      updateHeader(openId);
      return false;
    }
    saving = true;
    const saveId = openId;
    updateHeader(saveId);
    const snapshot = structuredClone(draft);
    savingSnapshot = snapshot;
    try {
      const res = await ctx.kv.put(ruleKey(saveId), snapshot, { expect: rev });
      if (openId !== saveId) return true;
      rev = res.revision;
      lastSaved = snapshot;
      dirty = !same(draft, snapshot); // edits made while the write was in flight
      conflict = false;
      rules.set(saveId, snapshot);
      renderConflict();
      if (dirty) saveTimer = setTimeout(() => saveNow(), SAVE_MS);
      setTimeout(() => loadStatus(), 120);
      return true;
    } catch (err) {
      if (openId === saveId) {
        conflict = true;
        renderConflict();
        ctx.toast?.(t('saveConflict'), 'error');
      }
      return false;
    } finally {
      saving = false;
      savingSnapshot = null;
      updateHeader(saveId);
      if (pendingSave) {
        pendingSave = false;
        if (dirty) markDirty();
      }
    }
  };

  const adopt = (value) => {
    if (!value) return;
    clearSaveTimer();
    draft = structuredClone(value);
    rev = entry()?.revision ?? rev;
    dirty = false;
    conflict = false;
    lastSaved = null;
    renderConflict();
    if (!editor && openId) {
      const host = rowViews.get(openId)?.body;
      if (host) buildEditor(host);
    }
    if (editor) {
      const nameInput = rowViews.get(openId)?.nameInput;
      if (nameInput && document.activeElement !== nameInput) nameInput.value = draft.name ?? '';
      if (document.activeElement !== editor.code) editor.code.value = draft.code ?? '';
      renderIo(editor);
      updateGutter(editor);
    }
    updateHeader(openId);
    renderResult();
  };

  const reloadRule = async () => {
    if (!openId) return;
    const value = await ctx.kv.fetch(ruleKey(openId)).catch(() => null);
    if (!value) {
      setOpen(null);
      return;
    }
    adopt(value);
    ctx.toast?.(t('reloaded'), 'info');
  };

  const overwriteRule = async () => {
    if (!draft || !openId) return;
    try {
      const snapshot = structuredClone(draft);
      const res = await ctx.kv.put(ruleKey(openId), snapshot);
      rev = res.revision;
      lastSaved = snapshot;
      dirty = false;
      conflict = false;
      renderConflict();
      updateHeader(openId);
      setTimeout(() => loadStatus(), 120);
    } catch (err) {
      ctx.toast?.(t('saveError', { error: err.message }), 'error');
    }
  };

  // ── row mutations ───────────────────────────────────────────────────
  const writeError = (err) => ctx.toast?.(t('saveError', { error: err.message }), 'error');
  let queue = Promise.resolve();
  const mutate = (id, fn) => {
    queue = queue
      .then(async () => {
        const key = ruleKey(id);
        const cur = await ctx.kv.fetch(key).catch(() => null);
        if (!cur) return;
        const next = fn(structuredClone(cur));
        if (next) await ctx.kv.put(key, next);
      })
      .catch(writeError);
    return queue;
  };

  const toggleEnabled = (id) => {
    if (id === openId && draft) {
      draft.enabled = !draft.enabled;
      markDirty();
    } else {
      mutate(id, (rec) => ({ ...rec, enabled: !rec.enabled }));
    }
  };

  // No prompt: the function is created with a default name and opened, where its name is edited in place.
  const createRule = async () => {
    const base = t('newName');
    let title = base;
    for (let n = 2; [...rules.values()].some((r) => r.name === title); n++) title = `${base} ${n}`;
    title = title.slice(0, 80);
    const id = idFrom(title, [...rules.keys()], { fallback: 'function' });
    try {
      const record = emptyRule(title);
      await ctx.kv.put(ruleKey(id), record, { expect: 0 });
      // The watch may deliver after setOpen; seed the cache so the new row exists when it renders.
      rules.set(id, record);
      setOpen(id);
    } catch (err) {
      writeError(err);
    }
  };

  const duplicate = async (id) => {
    const cur = await ctx.kv.fetch(ruleKey(id)).catch(() => null);
    if (!cur) return;
    const name = `${cur.name ?? id} ${t('copySuffix')}`;
    const nextId = idFrom(name, [...rules.keys()], { fallback: 'function' });
    try {
      const record = { ...structuredClone(cur), name: name.slice(0, 80), enabled: false };
      await ctx.kv.put(ruleKey(nextId), record, { expect: 0 });
      rules.set(nextId, record);
      setOpen(nextId);
    } catch (err) {
      writeError(err);
    }
  };

  // The row's trash button is press-and-hold, so holding it is the confirmation.
  const remove = async (id) => {
    if (!rules.get(id)) return;
    if (id === openId) await saveNow();
    await ctx.kv.delete(ruleKey(id)).catch(writeError);
    if (id === openId) setOpen(null);
  };

  // ── run / test ──────────────────────────────────────────────────────
  const runRule = async (id, { test = false, open = false } = {}) => {
    if (!isOnline()) {
      ctx.toast?.(t('offline'), 'warn');
      return;
    }
    if (test && id !== openId) await setOpen(id);
    if (open && id !== openId) await setOpen(id);
    if (id === openId && dirty) {
      const ok = await saveNow();
      if (!ok) {
        ctx.toast?.(t('saveFirst'), 'warn');
        return;
      }
    }
    try {
      const res = await ctx.commands.request(test ? 'logic/test' : 'logic/run', { id }, { timeout: 8000 });
      if (id === openId) {
        lastResult = { ...res, kind: test ? 'test' : 'run' };
        renderResult();
        if (!test) loadStatus();
      } else {
        ctx.toast?.(t(test ? 'testDone' : 'runDone', { name: rules.get(id)?.name ?? id, ms: Math.round(Number(res?.ms) || 0) }), 'info');
        if (test) setOpen(id);
        else loadStatus();
      }
    } catch (err) {
      if (id === openId) {
        lastResult = { ok: false, error: err.message, outputs: [], ms: 0, kind: test ? 'test' : 'run' };
        renderResult();
      }
      ctx.toast?.(t(test ? 'testFailed' : 'runFailed', { error: err.message }), 'error');
    }
  };

  // ── open / close ────────────────────────────────────────────────────
  async function setOpen(id) {
    if (id === openId) return;
    if (dirty) await saveNow();
    openId = id;
    draft = id ? structuredClone(rules.get(id) ?? null) : null;
    if (draft) rev = entry()?.revision ?? rev;
    else rev = 0;
    dirty = false;
    conflict = false;
    lastSaved = null;
    lastResult = null;
    editor = null;
    resultEl = null;
    conflictEl = null;
    ctx.state.set({ open: openId });
    renderList(true);
    if (openId) requestAnimationFrame(() => editor?.code?.focus());
  }

  const toggleOpen = (id) => {
    if (id === openId) setOpen(null);
    else setOpen(id);
  };

  // ── DOM: rows ───────────────────────────────────────────────────────
  const visible = () =>
    [...rules]
      .filter(([id, rule]) => {
        if (!filter) return true;
        const keys = [...Object.values(rule?.in ?? {}).map((spec) => inputOf(spec).key), ...Object.values(rule?.out ?? {})];
        const hay = `${rule?.name ?? ''} ${keys.join(' ')}`.toLowerCase();
        return hay.includes(filter);
      })
      .sort(([a, x], [b, y]) => String(x?.name ?? a).localeCompare(String(y?.name ?? b), undefined, { numeric: true }));

  const rowStatus = (id) => {
    if (id === openId && draft) {
      if (saving) return { text: t('state.saving'), cls: 'idle', title: '' };
      if (dirty) return { text: t('state.unsaved'), cls: 'wait', title: '' };
    }
    return statusInfo(id);
  };

  const updateHeader = (id) => {
    const view = rowViews.get(id);
    const source = id === openId && draft ? draft : rules.get(id);
    if (!view || !source) return;
    const name = source.name ?? id;
    if (view.nameEl) view.nameEl.textContent = name;
    if (view.nameInput && document.activeElement !== view.nameInput) view.nameInput.value = name;
    view.root.classList.toggle('off', !source.enabled);
    toggleClass(view.enBtn, source.enabled);
    view.enBtn.setAttribute('aria-pressed', String(!!source.enabled));
    view.enBtn.title = t(source.enabled ? 'disable' : 'enable');
    const info = rowStatus(id);
    view.statusEl.textContent = info.text;
    view.statusEl.className = `lg-fn-status ${info.cls}`;
    view.statusEl.title = info.title;
  };

  const rowOf = (id, rule) => {
    const isOpen = id === openId;
    const root = div({ class: `lg-fn${isOpen ? ' open' : ''}${rule.enabled ? '' : ' off'}` });
    const head = div({ class: 'lg-fn-head' });
    const status = span({ class: `lg-fn-status ${rowStatus(id).cls}` }, rowStatus(id).text);
    const en = button(
      {
        type: 'button',
        class: `lg-en${rule.enabled ? ' on' : ''}`,
        title: t(rule.enabled ? 'disable' : 'enable'),
        'aria-label': t(rule.enabled ? 'disable' : 'enable'),
        'aria-pressed': String(!!rule.enabled),
        onclick: () => toggleEnabled(id),
      },
      ctx.ui.iconEl('dot', { size: 10 }),
    );
    let toggle = null;
    let nameEl = null;
    let nameInput = null;
    if (isOpen) {
      toggle = button(
        {
          type: 'button',
          class: 'lg-chev-btn',
          title: t('collapse'),
          'aria-label': t('collapse'),
          'aria-expanded': 'true',
          'aria-controls': `lg-body-${id}`,
          onclick: () => toggleOpen(id),
        },
        span({ class: 'lg-chev', 'aria-hidden': 'true' }, ctx.ui.iconEl('chevronDown', { size: 12 })),
      );
      // The name is edited in place, in the row that already shows it.
      nameInput = input({ class: 'sc-input lg-name-input', value: draft?.name ?? rule.name ?? '', maxlength: '80', spellcheck: false, 'aria-label': t('name'), placeholder: t('name') });
      nameInput.addEventListener('input', () => {
        if (!draft) return;
        draft.name = nameInput.value.slice(0, 80);
        markDirty();
      });
    } else {
      nameEl = span({ class: 'lg-fn-name' }, rule.name ?? id);
      toggle = button(
        {
          type: 'button',
          class: 'lg-fn-toggle',
          'aria-expanded': 'false',
          'aria-controls': `lg-body-${id}`,
          onclick: () => toggleOpen(id),
        },
        span({ class: 'lg-chev', 'aria-hidden': 'true' }, ctx.ui.iconEl('chevronRight', { size: 12 })),
        nameEl,
        status,
      );
    }
    const run = ctx.ui.Btn({ class: 'lg-run', size: 'sm', icon: 'play', label: t('run'), title: t('runTitle'), onClick: () => runRule(id) });
    const actions = div(
      { class: 'lg-acts' },
      ctx.ui.IconBtn({ class: 'lg-act', icon: 'check', title: t('test'), onClick: () => runRule(id, { test: true, open: true }) }),
      ctx.ui.IconBtn({ class: 'lg-act', icon: 'copy', title: t('duplicate'), onClick: () => duplicate(id) }),
      ctx.ui.IconBtn({ class: 'lg-act del', icon: 'trash', title: t('delete'), hold: true, onClick: () => remove(id) }),
    );
    if (isOpen) head.append(en, toggle, nameInput, status, run, actions);
    else head.append(en, toggle, run, actions);
    // The head's context menu (right-click, a long press, the menu key): the row's buttons in one list.
    ctx.ui.contextMenu(head, (e) =>
      e.target.closest?.('input, textarea')
        ? [] // the name field keeps the browser's own menu (copy, paste)
        : [
            { icon: 'play', label: t('run'), onClick: () => runRule(id) },
            { icon: 'check', label: t('test'), onClick: () => runRule(id, { test: true, open: true }) },
            { icon: isOpen ? 'chevronDown' : 'chevronRight', label: t(isOpen ? 'collapse' : 'open'), onClick: () => toggleOpen(id) },
            { icon: 'dot', label: t((id === openId && draft ? draft.enabled : rule.enabled) ? 'disable' : 'enable'), onClick: () => toggleEnabled(id) },
            { icon: 'copy', label: t('duplicate'), onClick: () => duplicate(id) },
            '-',
            { icon: 'trash', label: t('delete'), hold: true, onClick: () => remove(id) },
          ],
    );
    const body = div({ class: 'lg-fn-body', id: `lg-body-${id}`, hidden: !isOpen });
    root.append(head, body);
    rowViews.set(id, { root, nameEl, nameInput, statusEl: status, enBtn: en, body });
    if (isOpen) buildEditor(body);
    return root;
  };

  const listEl = div({ class: 'lg-list' });
  const helpEl = div({ class: 'lg-help-card', hidden: true });
  const emptyEl = div({ class: 'lg-empty', hidden: true });
  const bodyEl = div({ class: 'lg-body' }, helpEl, emptyEl, listEl);
  const root = div({ class: 'lg-panel' }, bodyEl);
  ctx.van.add(el, root);

  const renderHelp = () => {
    helpEl.hidden = !helpOpen;
    if (!helpOpen) return;
    helpEl.replaceChildren(
      div({ class: 'lg-help-title' }, t('helpTitle')),
      div(t('help.inputs')),
      div(t('help.outputs')),
      div(t('help.context')),
      div(t('help.reactive')),
      div(t('help.limits')),
      pre({ class: 'mono' }, t('help.example')),
    );
  };

  const renderList = (force = false) => {
    if (disposed) return;
    const shown = visible();
    const sig = `${shown.map(([id]) => id).join('|')}|${openId ?? ''}|${filter}`;
    if (!force && sig === listKey) {
      for (const [id] of shown) updateHeader(id);
      renderStatusAll();
      return;
    }
    listKey = sig;
    rowViews.clear();
    listEl.replaceChildren(...shown.map(([id, rule]) => rowOf(id, rule)));
    if (editor) updateGutter(); // the editor is attached now, so its content height can be measured
    if (!rules.size) {
      emptyEl.hidden = false;
      emptyEl.replaceChildren(
        div({ class: 'lg-hint' }, t('empty')),
        button({ type: 'button', class: 'sc-btn sc-btn-primary sc-btn-sm', onclick: createRule }, t('add')),
      );
      listEl.hidden = true;
    } else if (!shown.length) {
      emptyEl.hidden = false;
      emptyEl.replaceChildren(div({ class: 'lg-hint' }, t('noMatch')));
      listEl.hidden = true;
    } else {
      emptyEl.hidden = true;
      emptyEl.replaceChildren();
      listEl.hidden = false;
      const openView = openId ? rowViews.get(openId) : null;
      if (!openView && openId) {
        // The open id vanished during a refresh.
        openId = null;
        draft = null;
        editor = null;
        resultEl = null;
        conflictEl = null;
        ctx.state.set({ open: null });
      }
    }
    if (countText) {
      // Without a filter the list itself is the count; "2/7" only earns its space while filtering.
      countText.el.hidden = !filter;
      countText.set(filter ? `${shown.length}/${rules.size}` : '');
    }
  };

  const renderStatusAll = () => {
    for (const id of rowViews.keys()) updateHeader(id);
    renderResult();
  };

  // ── DOM: editor ─────────────────────────────────────────────────────
  const fitCode = (ed, lines) => {
    const cs = getComputedStyle(ed.code);
    const line = parseFloat(cs.lineHeight) || 18;
    const pad = parseFloat(cs.paddingTop) + parseFloat(cs.paddingBottom);
    const min = Math.ceil(line + pad);
    const content = Math.ceil(lines * line + pad);
    // Wrap is off, so the body is exactly one line-height per line (no scrollHeight: it never shrinks).
    ed.codeWrap.style.height = `${Math.max(min, Math.min(content, Math.round(root.getBoundingClientRect().height * 0.9)))}px`;
  };
  const updateGutter = (ed = editor) => {
    if (!ed) return;
    const lines = Math.max(1, (ed.code.value.match(/\n/g)?.length ?? 0) + 1);
    ed.gutter.textContent = Array.from({ length: lines }, (_, i) => String(i + 1)).join('\n');
    ed.gutter.scrollTop = ed.code.scrollTop;
    fitCode(ed, lines);
  };

  const renderConflict = () => {
    if (!conflictEl) return;
    conflictEl.hidden = !conflict;
    if (!conflict) return;
    conflictEl.replaceChildren(
      span(t('conflict')),
      button({ type: 'button', class: 'sc-btn sc-btn-xs', onclick: reloadRule }, t('reload')),
      button({ type: 'button', class: 'sc-btn sc-btn-xs is-danger', onclick: overwriteRule }, t('overwrite')),
    );
  };

  const renderResult = () => {
    if (!resultEl) return;
    const s = currentStatus();
    let node = null;
    if (lastResult?.ok === false) {
      // A failed Test or Run: the one place its message is visible (the row only has room for "error").
      node = div(
        { class: 'lg-result-line err' },
        span({ class: 'lg-result-kind' }, t(lastResult.kind === 'test' ? 'result.test' : 'result.run')),
        span({ class: 'lg-result-text' }, lastResult.error),
        span({ class: 'lg-result-ms' }, t('ms', { ms: Math.round(Number(lastResult.ms) || 0) })),
      );
    } else if (lastResult?.kind === 'test') {
      // A Test writes nothing, so this line is the only place its outputs are reported.
      node = div(
        { class: 'lg-result-line ok' },
        span({ class: 'lg-result-kind' }, t('result.test')),
        span({ class: 'lg-result-text' }, t('result.outputs', { text: lastResult.outputs?.length ? lastResult.outputs.map((o) => `${o.key} = ${preview(o.value)}`).join(' · ') : t('result.none') })),
        span({ class: 'lg-result-ms' }, t('ms', { ms: Math.round(Number(lastResult.ms) || 0) })),
      );
    } else if (!lastResult && !isOnline()) {
      node = div({ class: 'lg-result-line off' }, t('offline'));
    } else if (!lastResult && s?.lastError) {
      node = div({ class: 'lg-result-line err' }, span({ class: 'lg-result-kind' }, t(`error.${s.errorKind ?? (s.compiled === false ? 'compile' : 'run')}`)), span({ class: 'lg-result-text', title: s.lastError }, s.lastError));
    } else if (!lastResult && draft) {
      const problems = ruleProblems(draft);
      if (duplicateAlias()) problems.push({ key: 'problem.duplicate' });
      if (problems.length) node = div({ class: 'lg-result-line err' }, span({ class: 'lg-result-kind' }, t('problem.title')), span({ class: 'lg-result-text' }, [...new Set(problems.map((p) => t(p.key)))].join(' · ')));
    }
    resultEl.replaceChildren(...(node ? [node] : []));
    resultEl.hidden = !node;
  };

  // ── DOM: inputs and outputs ─────────────────────────────────────────
  /** A default as typed: JSON when it parses (0, true, "x", {…}), else the text itself. */
  const parseDefault = (text) => {
    try {
      return JSON.parse(text);
    } catch {
      return text;
    }
  };
  const rowsOf = (ed, side) => [...ed.io.querySelectorAll(`.lg-io-side.${side} .lg-io-row`)];
  const field = (row, role) => row.querySelector(`[data-role="${role}"]`);

  /** Marks aliases and keys the engine would refuse (and an alias used twice on one side). */
  const markIo = (ed = editor) => {
    if (!ed) return;
    for (const side of ['in', 'out']) {
      const rows = rowsOf(ed, side);
      const count = new Map();
      for (const row of rows) count.set(field(row, 'alias').value.trim(), (count.get(field(row, 'alias').value.trim()) ?? 0) + 1);
      for (const row of rows) {
        const alias = field(row, 'alias').value.trim();
        const key = field(row, 'key').value.trim();
        const used = alias || key;
        const badAlias = used && (!isAlias(alias) || count.get(alias) > 1);
        const badKey = used && !isRuleKey(key);
        field(row, 'alias').classList.toggle('bad', !!badAlias);
        field(row, 'alias').title = badAlias ? t(count.get(alias) > 1 ? 'problem.duplicate' : 'problem.alias') : '';
        field(row, 'key').classList.toggle('bad', !!badKey);
        field(row, 'key').title = badKey ? t('problem.key') : '';
      }
    }
  };

  /** The tables' rows back into the draft (a row with neither alias nor key is ignored). */
  const syncIo = () => {
    if (!draft || !editor) return;
    const next = { in: {}, out: {} };
    for (const side of ['in', 'out']) {
      for (const row of rowsOf(editor, side)) {
        const alias = field(row, 'alias').value.trim();
        const key = field(row, 'key').value.trim();
        if (!alias && !key) continue;
        const def = side === 'in' ? field(row, 'def').value.trim() : '';
        next[side][alias] = def ? [key, parseDefault(def)] : key;
      }
    }
    markDirty();
    draft.in = next.in;
    draft.out = next.out;
    markIo();
    renderResult();
  };

  const ioRow = (side, alias = '', spec = '') => {
    const { key, hasDefault, def } = side === 'in' ? inputOf(spec) : { key: spec };
    const cell = (role, value, placeholder, title) => input({ class: 'sc-input', 'data-role': role, value, placeholder, title, spellcheck: false, autocomplete: 'off', 'aria-label': placeholder });
    const parts = [cell('alias', alias, t('alias'), ''), cell('key', key ?? '', t('keyPlaceholder'), '')];
    if (side === 'in') parts.push(cell('def', hasDefault ? JSON.stringify(def ?? null) : '', t('default'), t('defaultTitle')));
    const row = div({ class: 'lg-io-row' }, ...parts);
    row.append(
      ctx.ui.IconBtn({
        class: 'lg-act',
        icon: 'close',
        title: t('removeRow'),
        onClick: () => {
          row.remove();
          syncIo();
        },
      }),
    );
    row.addEventListener('input', syncIo);
    return row;
  };

  const ioSide = (side) => {
    const rows = div({ class: 'lg-io-rows' });
    for (const [alias, spec] of Object.entries(draft?.[side] ?? {})) rows.append(ioRow(side, alias, spec));
    const label = t(side === 'in' ? 'inputs' : 'outputs');
    const add = ctx.ui.IconBtn({
      icon: 'plus',
      size: 'xs',
      title: t(side === 'in' ? 'addInput' : 'addOutput'),
      onClick: () => {
        const row = ioRow(side);
        rows.append(row);
        field(row, 'alias').focus();
      },
    });
    return div({ class: `lg-io-side ${side}` }, div({ class: 'lg-io-title' }, span(label), add), rows);
  };

  /** Rebuild the tables from the draft, unless the operator is typing in them. */
  function renderIo(ed = editor) {
    if (!ed || !draft) return;
    ed.legacy.hidden = !isLegacyRule(draft);
    if (ed.io.contains(document.activeElement)) return;
    ed.io.replaceChildren(ioSide('in'), ioSide('out'));
    markIo(ed);
  }

  const buildEditor = (host) => {
    if (!draft) return;
    const gutter = pre({ class: 'lg-gutter', 'aria-hidden': 'true' });
    const code = textarea({ class: 'lg-code', spellcheck: false, autocomplete: 'off', autocapitalize: 'off', wrap: 'off', maxlength: '20000', 'aria-label': t('code') });
    code.value = draft.code ?? '';
    const result = div({ class: 'lg-result', hidden: true });
    const conflictLine = div({ class: 'lg-conflict', hidden: true });
    const codeWrap = div({ class: 'lg-code-wrap' }, gutter, code);
    const legacy = div({ class: 'lg-legacy', hidden: true }, t('legacy'));
    const io = div({ class: 'lg-io' });
    host.replaceChildren(legacy, io, codeWrap, conflictLine, result);

    editor = { host, gutter, code, codeWrap, io, legacy };
    renderIo(editor);
    resultEl = result;
    conflictEl = conflictLine;

    code.addEventListener('input', () => {
      if (!draft) return;
      draft.code = code.value;
      markDirty();
      updateGutter();
    });
    code.addEventListener('scroll', () => (gutter.scrollTop = code.scrollTop));
    code.addEventListener('keydown', (e) => {
      if ((e.metaKey || e.ctrlKey) && e.key === 'Enter') {
        e.preventDefault();
        runRule(openId);
        return;
      }
      if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === 's') {
        e.preventDefault();
        saveNow({ force: true });
        return;
      }
      if (e.key !== 'Tab') return;
      e.preventDefault();
      const start = code.selectionStart;
      const end = code.selectionEnd;
      if (e.shiftKey) {
        const lineStart = code.value.lastIndexOf('\n', start - 1) + 1;
        const text = code.value.slice(lineStart, end);
        if (text.startsWith('  ')) code.setRangeText(text.replace(/^  /gm, ''), lineStart, end, 'end');
      } else {
        code.setRangeText('  ', start, end, 'end');
      }
      code.dispatchEvent(new Event('input', { bubbles: true }));
    });

    updateGutter();
    renderConflict();
    renderResult();
  };

  // ── data ────────────────────────────────────────────────────────────
  const offRules = ctx.kv.watch('logic/rule/*', (key, value) => {
    const id = key.slice('logic/rule/'.length);
    if (value === undefined) {
      rules.delete(id);
      if (id === openId) {
        openId = null;
        draft = null;
        editor = null;
        resultEl = null;
        conflictEl = null;
        ctx.state.set({ open: null });
      }
    } else {
      rules.set(id, value);
      if (id === openId) {
        if (!draft) adopt(value);
        else if (saving && savingSnapshot && same(value, savingSnapshot)) rev = entry()?.revision ?? rev;
        else if (saving && same(value, draft)) rev = entry()?.revision ?? rev;
        else if (dirty && lastSaved && same(value, lastSaved)) rev = entry()?.revision ?? rev;
        else if (!dirty && !saving) {
          if (!same(value, draft)) adopt(value);
          else rev = entry()?.revision ?? rev;
        } else if (!same(value, draft)) {
          conflict = true;
          renderConflict();
        }
      }
    }
    if (id === openId) updateHeader(id);
    renderList();
  });

  const loadStatus = async () => {
    if (disposed || ctx.suspended || !isOnline()) return;
    try {
      const res = await ctx.bus.request('logic/status', null, { timeout: 1500 });
      if (disposed) return;
      statuses = res?.rules ?? {};
      renderStatusAll();
    } catch {
      /* the ext record drives the offline state */
    }
  };

  const offBackend = ctx.backend.onChange(() => {
    if (!isOnline()) statuses = {};
    renderStatusAll();
    loadStatus();
  });
  const offSuspend = ctx.onSuspend?.((on) => {
    if (!on) {
      loadStatus();
      updateGutter();
    }
  });
  const resizeObserver = typeof ResizeObserver === 'function' ? new ResizeObserver(() => updateGutter()) : null;
  resizeObserver?.observe(root);

  // ── header ──────────────────────────────────────────────────────────
  const filterInput = ctx.header.addInput({
    type: 'search',
    placeholder: t('filter'),
    title: t('filterTitle'),
    grow: false,
    onInput: (value) => {
      filter = String(value ?? '').trim().toLowerCase();
      renderList(true);
    },
  });
  filterInput.el.classList.add('lg-filter');
  countText = ctx.header.addText('', { mono: true, title: t('countTitle') });
  countText.el.hidden = true;
  const helpBtn = ctx.header.addToggle({
    icon: 'info',
    title: t('helpTitle'),
    value: helpOpen,
    onChange: (on) => {
      helpOpen = on;
      ctx.state.set({ help: on });
      renderHelp();
    },
  });
  ctx.header.addSpacer();
  ctx.header.addButton({ icon: 'plus', title: t('add'), onClick: createRule });

  renderHelp();
  if (openId && rules.has(openId)) draft = structuredClone(rules.get(openId));
  else if (openId) draft = null;
  renderList(true);
  statusTimer = setInterval(loadStatus, 1000);
  loadStatus();

  // Another pane of this browser asks to open a function (public/param-links.js: a parameter's "ƒ" menu). The
  // record may arrive a moment after the request, so an unknown id waits for its first watch delivery.
  let revealCh = null;
  try {
    revealCh = new BroadcastChannel(REVEAL_CHANNEL);
    revealCh.onmessage = (e) => {
      const id = e.data?.type === 'reveal' && typeof e.data.id === 'string' ? e.data.id : null;
      if (!id || disposed) return;
      const tryOpen = (n = 0) => {
        if (rules.has(id)) {
          if (openId !== id) setOpen(id);
          requestAnimationFrame(() => rowViews.get(id)?.body?.scrollIntoView?.({ block: 'nearest' }));
        } else if (n < 20) setTimeout(() => tryOpen(n + 1), 100);
      };
      tryOpen();
    };
  } catch {
    /* no BroadcastChannel */
  }

  ctx.addDisposer(() => {
    disposed = true;
    revealCh?.close();
    clearTimeout(saveTimer);
    clearInterval(statusTimer);
    offRules();
    offBackend();
    offSuspend?.();
    resizeObserver?.disconnect();
    helpBtn.remove?.();
    if (dirty) saveNow({ force: true });
  });
}
