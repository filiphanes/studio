/**
 * Logic panel: every rule of the studio in one folding list, the open one with its visual editor (../builder.js).
 *
 * A folded row is the rule's enabled dot, its name, what feeds what, its status and Run; the open row's name is
 * edited in place. Edits are saved as they are made. An enabled rule is only saved while it is complete, so the
 * version that runs is never a half-typed one; a disabled rule is saved as it is and finished later.
 * The selected id, like the open/help state, is view state (`ctx.state`), not KV.
 */
export const icon = 'actions'; // the panel menu reads this literal (core/src/manifest.rs discover_panels)
export const role = 'configure';

import { idFrom } from '@studio/keyexpr';
import { CSS } from '../style.js';
import { ruleBuilder, ruleProblems } from '../builder.js';
import { emptyRule, feedsItself, isOldRule, sourceAddresses, targetAddresses } from '@studio/rule';
import { FUNCTION_NAMES } from '@studio/formula';
import { REVEAL_CHANNEL, ruleKey } from '@studio/link-rule';

const SAVE_MS = 450;
const collator = new Intl.Collator(undefined, { numeric: true }); // one for every comparison: localeCompare reads its options each time

const same = (a, b) => {
  try {
    return JSON.stringify(a) === JSON.stringify(b);
  } catch {
    return a === b;
  }
};

/** Write a node's property where it differs: every row's status is looked at each second. */
const put = (node, prop, value) => {
  if (node && node[prop] !== value) node[prop] = value;
};

export function mount(el, ctx) {
  ctx.ui.injectCss('logic-panels', CSS);
  const t = (key, params) => ctx.t(key, params);
  const { div, span, button, input, pre } = ctx.van.tags;

  const rules = new Map(); // id → KV record
  let statuses = {}; // id → backend status
  let openId = ctx.state.get().open ?? null;
  let helpOpen = ctx.state.get().help === true;
  let filter = '';
  let draft = null;
  let dirty = false;
  let saving = false;
  let pendingSave = false;
  let conflict = false;
  let lastSaved = null; // the record we last wrote; its echo is not a competing edit
  let savingSnapshot = null; // the payload of the write in flight
  let saveTimer = 0;
  let statusTimer = 0;
  let disposed = false;
  let listKey = '';
  const rowViews = new Map(); // id → { root, toggle, nameEl, statusEl, enBtn, body }
  let editor = null; // the open rule's builder
  let countText = null;
  let resultEl = null;
  let conflictEl = null;

  const currentStatus = (id = openId) => (id ? statuses[id] : null);
  const isOnline = () => ctx.backend.online;
  const canSave = () => !!draft && !isOldRule(draft) && !!draft.name?.trim() && (!draft.enabled || ruleProblems(draft).length === 0);

  /** Whether a rule holds its targets: it is there while its conditions are met, so there is nothing to run by hand. */
  const holds = (id) => !!(id === openId && draft ? draft : rules.get(id))?.hold;

  // ── small status helpers ────────────────────────────────────────────
  const statusInfo = (id) => {
    const s = currentStatus(id);
    if (!isOnline()) return { text: t('status.offline'), cls: 'off', title: '' };
    if (!s) return { text: '—', cls: 'idle', title: '' };
    if (s.errorKind === 'format') return { text: t('status.oldFormat'), cls: 'err', title: s.lastError ?? '' };
    if (s.errorKind === 'draft') return { text: t('status.draft'), cls: 'idle', title: '' };
    if (s.tripped) return { text: t('status.loop'), cls: 'err', title: s.lastError ?? '' };
    if (s.lastError) return { text: t('status.error'), cls: 'err', title: s.lastError };
    if (!s.enabled) return { text: t('status.disabled'), cls: 'off', title: '' };
    if (!s.ready) return { text: t('status.waiting'), cls: 'wait', title: t('status.waitingTitle') };
    const once = !!rules.get(id)?.once;
    if (!once && !s.met) return { text: t('status.held'), cls: 'idle', title: t('status.heldTitle') };
    if (!s.acted) return { text: t('status.ready'), cls: 'idle', title: '' };
    return { text: t(once ? 'status.fired' : 'status.runs', { n: s.acted }), cls: 'ok', title: '' };
  };
  const toggleClass = (node, on) => node.classList.toggle('on', !!on);

  // ── saving ──────────────────────────────────────────────────────────
  const clearSaveTimer = () => {
    if (saveTimer) clearTimeout(saveTimer);
    saveTimer = 0;
  };
  const markDirty = () => {
    if (!draft) return;
    dirty = true;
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
      await ctx.kv.put(ruleKey(saveId), snapshot);
      if (openId !== saveId) return true;
      lastSaved = snapshot;
      dirty = !same(draft, snapshot); // edits made while the write was in flight
      conflict = false;
      rules.set(saveId, snapshot);
      renderConflict();
      if (dirty) saveTimer = setTimeout(() => saveNow(), SAVE_MS);
      setTimeout(() => loadStatus(), 120);
      return true;
    } catch (err) {
      if (openId === saveId) writeError(err);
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
      editor.refresh();
    }
    updateHeader(openId);
    renderResult();
  };

  const reloadRule = async () => {
    if (!openId) return;
    try {
      const value = await ctx.kv.fetch(ruleKey(openId));
      if (!value) {
        setOpen(null);
        return;
      }
      adopt(value);
      ctx.toast?.(t('reloaded'), 'info');
    } catch (err) {
      ctx.toast?.(err.message, 'error');
    }
  };

  const overwriteRule = async () => {
    if (!draft || !openId) return;
    try {
      const snapshot = structuredClone(draft);
      await ctx.kv.put(ruleKey(openId), snapshot);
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
        const cur = await ctx.kv.fetch(key);
        if (!cur) return;
        const next = fn(structuredClone(cur));
        if (next) await ctx.kv.put(key, next);
      })
      .catch(writeError);
    return queue;
  };

  const toggleEnabled = (id) => {
    const rule = id === openId && draft ? draft : rules.get(id);
    const problems = rule.enabled ? [] : isOldRule(rule) ? [{ key: 'oldFormat' }] : ruleProblems(rule);
    if (problems.length) {
      ctx.toast?.(t('notReady', { what: problemTexts(problems) }), 'warn');
      if (id !== openId) setOpen(id);
      return;
    }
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
    const id = idFrom(title, [...rules.keys()], { fallback: 'rule' });
    try {
      const record = emptyRule(title);
      await ctx.kv.put(ruleKey(id), record, { create: true });
      // The watch may deliver after setOpen; seed the cache so the new row exists when it renders.
      rules.set(id, record);
      setOpen(id);
    } catch (err) {
      writeError(err);
    }
  };

  const duplicate = async (id) => {
    try {
      const cur = await ctx.kv.fetch(ruleKey(id));
      if (!cur) return;
      const name = `${cur.name ?? id} ${t('copySuffix')}`;
      const nextId = idFrom(name, [...rules.keys()], { fallback: 'rule' });
      const record = { ...structuredClone(cur), name: name.slice(0, 80), enabled: false };
      await ctx.kv.put(ruleKey(nextId), record, { create: true });
      rules.set(nextId, record);
      setOpen(nextId);
    } catch (err) {
      writeError(err);
    }
  };

  const remove = async (id) => {
    if (!rules.get(id)) return;
    if (id === openId) await saveNow();
    await ctx.kv.delete(ruleKey(id)).catch(writeError);
    if (id === openId) setOpen(null);
  };

  // ── run ─────────────────────────────────────────────────────────────
  const runRule = async (id) => {
    if (!isOnline()) return ctx.toast?.(t('offline'), 'warn');
    if (id === openId && dirty && !(await saveNow())) return ctx.toast?.(t('saveFirst'), 'warn');
    try {
      const { outputs } = await ctx.commands.request('logic.run', { id }, { timeout: 8000 });
      ctx.toast?.(t(outputs.length ? 'runDone' : 'runNothing', { name: rules.get(id)?.name ?? id }), 'info');
      loadStatus();
    } catch (err) {
      ctx.toast?.(t('runFailed', { error: err.message }), 'error');
    }
  };

  // ── open / close ────────────────────────────────────────────────────
  async function setOpen(id) {
    if (id === openId) return;
    if (dirty) await saveNow();
    openId = id;
    draft = id ? structuredClone(rules.get(id) ?? null) : null;
    dirty = false;
    conflict = false;
    lastSaved = null;
    closeEditor();
    resultEl = null;
    conflictEl = null;
    ctx.state.set({ open: openId });
    renderList(true);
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
        const keys = [...sourceAddresses(rule), ...targetAddresses(rule)];
        const hay = `${rule?.name ?? ''} ${keys.join(' ')}`.toLowerCase();
        return hay.includes(filter);
      })
      .sort(([a, x], [b, y]) => collator.compare(x?.name ?? a, y?.name ?? b));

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
    put(view.nameEl, 'textContent', name);
    if (document.activeElement !== view.nameInput) put(view.nameInput, 'value', name);
    if (view.flowEl) put(view.flowEl, 'textContent', flowOf(source));
    view.root.classList.toggle('off', !source.enabled);
    toggleClass(view.enBtn, source.enabled);
    put(view.run, 'hidden', holds(id));
    put(view.enBtn, 'ariaPressed', String(!!source.enabled));
    put(view.enBtn, 'title', t(source.enabled ? 'disable' : 'enable'));
    const info = rowStatus(id);
    put(view.statusEl, 'textContent', info.text);
    put(view.statusEl, 'className', `lg-fn-status ${info.cls}`);
    put(view.statusEl, 'title', info.title);
  };

  /** What feeds what, in a line: "lyrics/live#index → dmx/scene". */
  const flowOf = (rule) => [sourceAddresses(rule), targetAddresses(rule)].map((list) => list.filter(Boolean).join(', ')).filter(Boolean).join(' → ');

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
    let flowEl = null;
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
      flowEl = span({ class: 'lg-fn-flow' }, flowOf(rule));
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
        flowEl,
        status,
      );
    }
    const run = ctx.ui.Btn({ class: 'lg-run', size: 'sm', icon: 'play', label: t('run'), title: t('runTitle'), onClick: () => runRule(id) });
    run.hidden = holds(id);
    const actions = div(
      { class: 'lg-acts' },
      ctx.ui.IconBtn({ class: 'lg-act', icon: 'copy', title: t('duplicate'), onClick: () => duplicate(id) }),
      ctx.ui.IconBtn({ class: 'lg-act del', icon: 'trash', title: t('delete'), confirm: true, onClick: () => remove(id) }),
    );
    if (isOpen) head.append(en, toggle, nameInput, status, run, actions);
    else head.append(en, toggle, run, actions);
    // The head's context menu (right-click, a long press, the menu key): the row's buttons in one list.
    ctx.ui.contextMenu(head, (e) =>
      e.target.closest?.('input, textarea')
        ? [] // the name field keeps the browser's own menu (copy, paste)
        : [
            ...(holds(id) ? [] : [{ icon: 'play', label: t('run'), onClick: () => runRule(id) }]),
            { icon: isOpen ? 'chevronDown' : 'chevronRight', label: t(isOpen ? 'collapse' : 'open'), onClick: () => toggleOpen(id) },
            { icon: 'dot', label: t((id === openId && draft ? draft : rules.get(id))?.enabled ? 'disable' : 'enable'), onClick: () => toggleEnabled(id) },
            { icon: 'copy', label: t('duplicate'), onClick: () => duplicate(id) },
            '-',
            { icon: 'trash', label: t('delete'), confirm: true, onClick: () => remove(id) },
          ],
    );
    const body = div({ class: 'lg-fn-body', id: `lg-body-${id}`, hidden: !isOpen });
    root.append(head, body);
    rowViews.set(id, { root, nameEl, flowEl, nameInput, statusEl: status, enBtn: en, run, body });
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
      ...['sources', 'conditions', 'modes', 'conversions', 'formula', 'run', 'limits'].map((k) => div(t(`help.${k}`, { functions: FUNCTION_NAMES.join(', ') }))),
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
        closeEditor();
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

  // A folder of rules arrives one by one: the list is built once for all of them.
  const renderListSoon = ctx.ui.rafThrottle(() => renderList());

  const renderStatusAll = () => {
    for (const id of rowViews.keys()) updateHeader(id);
    renderResult();
  };

  // ── DOM: editor ─────────────────────────────────────────────────────
  const closeEditor = () => {
    editor?.dispose();
    editor = null;
  };
  const problemTexts = (problems) => [...new Set(problems.map((p) => t(p.key, p.params)))].join(' · ');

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

  /** The line under the editor: what is missing, what went wrong, or a loop. */
  const renderResult = () => {
    if (!resultEl) return;
    const s = currentStatus();
    const problems = draft && !isOldRule(draft) ? ruleProblems(draft) : [];
    const line = (cls, kind, text) => div({ class: `lg-result-line ${cls}` }, span({ class: 'lg-result-kind' }, kind), span({ class: 'lg-result-text', title: text }, text));
    let node = null;
    if (problems.length) node = line(draft.enabled ? 'err' : 'off', t(draft.enabled ? 'problem.title' : 'problem.draft'), problemTexts(problems));
    else if (!isOnline()) node = div({ class: 'lg-result-line off' }, t('offline'));
    else if (s?.lastError && !s.errorKind && !dirty) node = line('err', t('error.run'), s.lastError);
    else if (draft && feedsItself(new Map(rules).set(openId, draft), openId)) node = line('warn', t('loop'), t('loopText'));
    resultEl.replaceChildren(...(node ? [node] : []));
    resultEl.hidden = !node;
  };

  const buildEditor = (host) => {
    if (!draft) return;
    closeEditor();
    resultEl = div({ class: 'lg-result', hidden: true });
    conflictEl = div({ class: 'lg-conflict', hidden: true });
    if (isOldRule(draft)) {
      // A rule from when Logic was JavaScript: its code stays readable until it is built again.
      const again = () => {
        draft = { ...emptyRule(draft.name), then: [] };
        markDirty();
        buildEditor(host);
      };
      host.replaceChildren(
        div({ class: 'lg-legacy' }, span(t('oldFormat')), button({ type: 'button', class: 'sc-btn sc-btn-xs', onclick: again }, t('buildAgain'))),
        pre({ class: 'lg-old-code mono' }, String(draft.code ?? '')),
        conflictEl,
        resultEl,
      );
    } else {
      editor = ruleBuilder(ctx, {
        get: () => draft,
        edit: (rule) => {
          // A link is one source to one target; led elsewhere, it is a rule of its own.
          if (rule.link && !(rule.then.length === 1 && rule.then[0].to === rule.link.target && sourceAddresses(rule).includes(rule.link.source))) delete rule.link;
          draft = rule;
          markDirty();
        },
      });
      host.replaceChildren(editor.el, conflictEl, resultEl);
    }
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
        closeEditor();
        resultEl = null;
        conflictEl = null;
        ctx.state.set({ open: null });
      }
    } else {
      rules.set(id, value);
      if (id === openId) {
        if (!draft) adopt(value);
        else if (saving && savingSnapshot && same(value, savingSnapshot)) {
          /* our own write's echo */
        } else if (saving && same(value, draft)) {
          /* our own write's echo */
        } else if (dirty && lastSaved && same(value, lastSaved)) {
          /* our own write's echo */
        } else if (!dirty && !saving) {
          if (!same(value, draft)) adopt(value);
        } else if (!same(value, draft)) {
          conflict = true;
          renderConflict();
        }
      }
    }
    if (id === openId) updateHeader(id);
    renderListSoon();
  });

  const loadStatus = async () => {
    if (disposed || ctx.suspended || !isOnline()) return;
    try {
      const res = await ctx.bus.request('logic/@status', null, { timeout: 1500 });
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
    if (!on) loadStatus();
  });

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
    helpBtn.remove?.();
    if (dirty) saveNow({ force: true });
    closeEditor();
  });
}
