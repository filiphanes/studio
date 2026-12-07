/**
 * Displays panel: assign outputs to the hub machine's monitors and manage the windows the
 * `ext/displays` backend launches. The panel is setup/control; the backend is what starts the show
 * with the hub.
 *
 * The layout follows the Rundown Cue inspector: one card per window with labelled fields and the
 * open/close/remove controls in the card header. Browser belongs to the window, since not every
 * window type will be a browser; placement is automatic.
 * A window checked Auto opens when the hub starts. There is no screen map — a select with the
 * detected displays is enough.
 *
 * Displays are detected automatically: the backend reads the hub machine's real displays (CDP
 * `Emulation.getScreenInfos`, or the OS when Safari/Firefox is the output browser) and publishes
 * them in the `screens` field of `displays/status`. The panel asks for a fresh read on mount and when it becomes
 * visible again; the Window Management API is only a fallback when the backend is not running.
 *
 * Each window is its own record `channel/displays/<id>` (one write per window, so two operators editing
 * different windows never collide); live state is `displays/status`.
 */
import van from 'vanjs-core';
import { Banner, Empty, Field, IconBtn, Section, contextMenu, healthLevel, iconEl } from '@studio/ui-kit';
import { extensionOutputs, onExtensionsChange } from '@studio/extensions';
import { idFrom } from '@studio/keyexpr';
import {
  BROWSERS,
  MODES,
  defaultScreen,
  exactScreen,
  isLocalHost,
  planFromChannels,
  windowRecord,
  normalizeScreens,
  screenKey,
  screenLabel,
  supportsScreens,
  requestScreens,
} from '../plan.js';
import { CSS } from '../style.js';


export const icon = 'displays'; // the panel menu reads this literal (core/src/manifest.rs discover_panels)
export const role = 'configure';

const { div, span, button, input, select, option, optgroup, label } = van.tags;
const { 'sc-led': scLed } = van.tags;

const WINDOW_PREFIX = 'channel/displays/';
const STATUS_KEY = 'displays/status';

const sameScreen = (a, b) => !!a && !!b && screenKey(a) === screenKey(b);
const usableScreen = (screen) => !!screen && Number(screen.width) > 1 && Number(screen.height) > 1;

export function mount(el, ctx) {
  ctx.ui.injectCss('displays-panel', CSS);
  // The extension's own catalog (`displays.*`); ctx.t falls back to the shell catalog.
  const t = ctx.t;

  const errorText = (code) => {
    if (!code) return '';
    const key = `displays.error.${code}`;
    const v = t(key);
    return v === key ? String(code) : v;
  };

  /** The status text; the light beside it shows the state's health (`healthLevel`), nothing else. */
  const statusText = (state, error) => {
    if (state === 'starting') return t('displays.status.starting');
    if (state === 'running') return t('displays.status.running');
    if (state === 'error') return `${t('displays.status.error')}${error ? ` — ${errorText(error)}` : ''}`;
    if (state === 'closed') return t('displays.status.closed');
    return t('displays.status.idle');
  };

  const browserLabel = (id, name = '') => {
    if (id === 'auto') return t('displays.browser.auto');
    if (id === 'safari' || id === 'firefox') return name || id.charAt(0).toUpperCase() + id.slice(1);
    return name || id.charAt(0).toUpperCase() + id.slice(1);
  };
  const windowRecords = new Map(); // id → channel/displays/<id> record
  const planOf = () => planFromChannels([...windowRecords], 0);
  const nextId = (name, items) => idFrom(name, (items ?? []).map((i) => i.id), { max: 40, fallback: 'window' });
  let plan = planOf();
  let planJson = '';
  let status = null;
  let backendExt = ctx.backend.status;
  let screens = [];
  let localScreens = [];
  let remoteScreens = [];
  let screensJson = '';
  let browsersJson = '';
  let screenDetails = null;
  let screenError = '';
  let detecting = false;
  let lastDetect = 0;
  const cards = new Map(); // id → { card, led, state, open, close, item, itemScreen }
  let itemScreens = new Map(); // id → the display the backend will actually use
  let alive = true;
  let pendingSave = Promise.resolve();
  let autoTimer = null;

  const root = div({ class: 'sc-view' });
  const notice = div({ hidden: true }); // one Banner per problem, at the top of the body
  const scroll = div({ class: 'sc-scroll' });
  const list = div({ class: 'disp-list' });
  van.add(scroll, Section({ title: t('displays.windows') }, list));
  van.add(root, notice, scroll);
  van.add(el, root);

  // ── data ──────────────────────────────────────────────

  const backendUp = () => ctx.backend.online;
  /** The browser a window will use, resolved against the list the backend reports. */
  const browserInfo = (item) => {
    const id = item.browser || 'auto';
    const all = status?.browsers ?? [];
    const known = id === 'auto' ? all[0] : all.find((b) => b.id === id);
    return {
      id,
      name: known?.name ?? browserLabel(id),
      kind: known?.kind ?? (id === 'safari' || id === 'firefox' ? id : 'chromium'),
    };
  };

  const save = (key, value, opts) => ctx.kv.write(key, value, { ...opts, message: (err) => t('displays.saveFailed', { err: err.message }) });
  /** Show a local change at once; the watch confirms it (or puts back what another station wrote). */
  const showRecords = () => {
    plan = planOf();
    planJson = JSON.stringify(plan);
    render();
  };

  /** One window's change: merged into the newest record of that window only. */
  const updateItem = (id, patch) => {
    const key = WINDOW_PREFIX + id;
    const current = ctx.kv.get(key) ?? windowRecords.get(id);
    if (!current) return;
    const next = { ...current, ...patch };
    windowRecords.set(id, next);
    showRecords();
    pendingSave = save(key, next);
  };

  /** The plan with the effective (repaired) screen of each item, for the next default. */
  const placedItems = () => plan.items.map((item) => ({ ...item, screen: itemScreens.get(item.id) ?? item.screen }));

  const addItem = () => {
    const defs = extensionOutputs();
    // The show output is almost always the first OGraf renderer; kiosk is the expected mode.
    const first = defs.find((o) => o.extension === 'ograf') ?? defs[0];
    const screen = defaultScreen(screens, placedItems());
    const name = `${t('displays.title')} ${plan.items.length + 1}`;
    const id = nextId(name, plan.items);
    const order = Math.max(-1, ...[...windowRecords.values()].map((r) => Number(r.order) || 0)) + 1;
    const rec = windowRecord({ id, name, url: first?.url ?? '', screen: screen ? { ...screen } : null, mode: 'kiosk', browser: 'auto', auto: true }, order);
    windowRecords.set(id, rec);
    showRecords();
    pendingSave = save(WINDOW_PREFIX + id, rec, { expect: 0 });
  };

  const removeItem = (id) => {
    windowRecords.delete(id);
    showRecords();
    pendingSave = save(WINDOW_PREFIX + id, undefined);
  };

  const run = (id, arg) => {
    if (!ctx.commands.run(id, arg)) ctx.toast?.(t('displays.commandUnavailable'), 'warn');
  };

  // ── screen detection ───────────────────────────────────

  const applyScreens = () => {
    const next = remoteScreens.length ? remoteScreens : localScreens;
    const json = JSON.stringify(next);
    if (json === screensJson) return false;
    screens = next;
    screensJson = json;
    return true;
  };

  const setRemoteScreens = (list) => {
    const next = normalizeScreens(list);
    if (next.length) screenError = '';
    if (JSON.stringify(next) === JSON.stringify(remoteScreens)) return false;
    remoteScreens = next;
    return applyScreens();
  };

  const setLocalScreens = (list) => {
    const next = normalizeScreens(list);
    if (JSON.stringify(next) === JSON.stringify(localScreens)) return false;
    localScreens = next;
    return applyScreens();
  };

  const onScreensChange = () => {
    if (!alive || !screenDetails) return;
    if (setLocalScreens([...screenDetails.screens])) render();
  };

  /** The panel-only fallback when the backend is not available. */
  const detectLocal = async () => {
    if (!isLocalHost()) {
      screenError = t('displays.hostMismatch');
      return;
    }
    if (!supportsScreens()) {
      screenError = t('displays.unsupported');
      return;
    }
    try {
      const { details, screens: found } = await requestScreens();
      if (!alive) return;
      screenDetails?.removeEventListener?.('screenschange', onScreensChange);
      screenDetails = details;
      screenDetails.addEventListener?.('screenschange', onScreensChange);
      setLocalScreens(found);
      screenError = '';
    } catch (err) {
      const denied = err?.name === 'NotAllowedError' || /denied|permission/i.test(err?.message ?? '');
      screenError = denied ? t('displays.permissionDenied') : t('displays.unsupported');
    }
  };

  const detect = async () => {
    if (detecting) return;
    detecting = true;
    try {
      if (backendUp() && ctx.commands.run('displays.detect')) return;
      await detectLocal();
    } finally {
      detecting = false;
      lastDetect = Date.now();
      if (alive) render();
    }
  };

  /** Called on start and when the panel becomes visible; no button, no user gesture needed. */
  const autoDetect = () => {
    if (!alive || detecting) return;
    if (backendUp()) {
      lastDetect = Date.now();
      if (ctx.commands.run('displays.detect')) return;
    }
    const state = backendExt?.status;
    if (backendExt && backendExt.enabled !== false && (state === 'starting' || state == null)) return;
    detectIfGranted();
  };

  const detectIfGranted = async () => {
    if (!isLocalHost() || !supportsScreens()) return;
    try {
      const perm = await navigator.permissions?.query?.({ name: 'window-management' });
      if (alive && perm?.state === 'granted') await detect();
    } catch {
      /* permission query is optional */
    }
  };

  // ── rendering ──────────────────────────────────────────

  /** Resolve each item's saved display the way the backend does; heal invalid placeholder records. */
  const mapItemScreens = () => {
    const reserved = plan.items
      .filter((item) => item.screen && usableScreen(item.screen))
      .map((item) => ({ screen: exactScreen(item.screen, screens) ?? item.screen }));
    const chosen = [];
    const next = new Map();
    for (const item of plan.items) {
      let screen = item.screen ? exactScreen(item.screen, screens) : null;
      if (!screen && item.screen && !usableScreen(item.screen) && screens.length) {
        screen = defaultScreen(screens, [...reserved, ...chosen]);
      }
      next.set(item.id, screen);
      chosen.push({ ...item, screen });
    }
    itemScreens = next;
  };

  function render() {
    mapItemScreens();
    renderNotice();
    renderHeader();
    renderList();
  }

  function renderNotice() {
    const messages = [];
    const say = (level, ...children) => messages.push(Banner({ level, icon: level === 'info' ? 'info' : 'warning' }, ...children));
    if (backendExt?.enabled === false) {
      say('info', t('displays.backendDisabled'));
    } else if (!backendUp()) {
      say(
        'warn',
        t('common.backendDown'),
        ' ',
        button({ class: 'sc-btn sc-btn-xs', type: 'button', onclick: () => ctx.shell?.openExtensionManager?.() }, t('displays.openExtensions')),
      );
    }
    if (!screens.length && !backendUp()) {
      const canFallback = backendExt?.enabled === false;
      if (canFallback) {
        if (!isLocalHost()) say('warn', t('displays.hostMismatch'));
        else if (!supportsScreens()) say('warn', t('displays.unsupported'));
      }
    } else if (backendUp() && !screens.length && status?.screenError && !status?.browserError) {
      say('err', t('displays.detectFailed', { err: status.screenError }));
    }
    if (screenError) say('err', screenError);
    if (backendUp() && status?.browserError) say('err', t('displays.browserMissing'));
    const fallback = plan.items.find((item) => status?.items?.[item.id]?.browser?.fallback);
    if (fallback) say('warn', t('displays.browserFallback', { name: browserInfo(fallback).name }));
    const direct = plan.items.map(browserInfo).find((b) => b.kind !== 'chromium');
    if (direct) say('info', t('displays.directBrowser', { name: direct.name }));
    notice.replaceChildren(...messages);
    notice.hidden = !messages.length;
  }

  function renderHeader() {
    const active = backendUp() ? plan.items.filter((i) => ['running', 'starting'].includes(status?.items?.[i.id]?.state)).length : 0;
    const up = backendUp();
    const noBrowser = up && (!!status?.browserError || !status?.browsers?.length);
    startBtn.setDisabled(!up || noBrowser || !plan.items.length);
    stopBtn.setDisabled(!up || !active);
    reloadBtn.setDisabled(!up);
  }

  function renderList() {
    cards.clear();
    if (!plan.items.length) {
      list.replaceChildren(Empty(t('displays.empty')));
      return;
    }
    list.replaceChildren(...plan.items.map((item) => renderCard(item)));
    updateStatus();
  }

  const screenOptionLabel = (screen) => {
    const n = (screen.index ?? 0) + 1;
    const name = screen.label || t('displays.screenN', { n });
    const kind = screen.isInternal ? t('displays.internal') : t('displays.external');
    return `${name} · ${Math.round(screen.width)}×${Math.round(screen.height)} · ${kind}`;
  };

  function renderCard(item) {
    const found = itemScreens.get(item.id) ?? null;
    const savedKey = item.screen ? screenKey(item.screen) : '';
    const screenOptions = [
      ...screens.map((s) => option({ value: screenKey(s) }, screenOptionLabel(s))),
      ...(item.screen && !found
        ? [
            option(
              { value: '__saved' },
              `${screenLabel(item.screen, t('displays.screenN', { n: (item.screen.index ?? 0) + 1 }))} · ${t('displays.saved')}`,
            ),
          ]
        : []),
    ];
    const screenSel = select(
      { class: 'sc-input disp-screen-select', title: t('displays.screen') },
      option({ value: '' }, screens.length ? t('displays.noScreen') : t('displays.detectFirst')),
      ...screenOptions,
    );
    screenSel.value = item.screen && found ? screenKey(found) : savedKey ? '__saved' : '';
    screenSel.addEventListener('change', () => {
      if (screenSel.value === '__saved') return;
      const picked = screens.find((s) => screenKey(s) === screenSel.value);
      updateItem(item.id, { screen: picked ? { ...picked } : null });
    });

    const defs = extensionOutputs();
    const byExt = new Map();
    for (const o of defs) {
      if (!byExt.has(o.extension)) byExt.set(o.extension, []);
      byExt.get(o.extension).push(o);
    }
    const known = defs.some((o) => o.url === item.url);
    const urlSel = select(
      { class: 'sc-input disp-output-select', title: t('displays.output') },
      option({ value: '' }, t('displays.pickOutput')),
      ...[...byExt].map(([ext, list]) =>
        optgroup({ label: list[0].group }, ...list.map((o) => option({ value: o.url }, o.title))),
      ),
      option({ value: '__custom' }, t('displays.customUrl')),
    );
    urlSel.value = known ? item.url : item.url ? '__custom' : '';
    const custom = input({
      class: 'sc-input mono disp-url',
      value: item.url,
      placeholder: t('displays.urlPlaceholder'),
      title: t('displays.url'),
      spellcheck: false,
      onchange: (e) => updateItem(item.id, { url: e.target.value.trim() }),
    });
    const customField = Field({ class: 'disp-url-field', label: t('displays.url'), control: custom });
    customField.hidden = urlSel.value !== '__custom';
    urlSel.addEventListener('change', () => {
      const v = urlSel.value;
      customField.hidden = v !== '__custom';
      if (v === '__custom') {
        custom.focus();
        return;
      }
      updateItem(item.id, { url: v });
    });

    const modeSel = select(
      { class: 'sc-input disp-mode-select', title: t('displays.mode') },
      ...MODES.map((m) => option({ value: m }, t(`displays.mode.${m}`))),
    );
    modeSel.value = item.mode;
    modeSel.addEventListener('change', () => updateItem(item.id, { mode: modeSel.value }));

    const browserSel = select(
      { class: 'sc-input disp-browser-select', title: t('displays.browserTitle') },
      ...BROWSERS.map((b) => option({ value: b }, browserLabel(b, status?.browsers?.find((x) => x.id === b)?.name))),
    );
    browserSel.value = item.browser || 'auto';
    browserSel.addEventListener('change', () => updateItem(item.id, { browser: browserSel.value }));

    const autoBox = label(
      { class: 'disp-check', title: t('displays.autoTitle') },
      input({ type: 'checkbox', checked: item.auto, onchange: (e) => updateItem(item.id, { auto: e.target.checked }) }),
      t('displays.auto'),
    );

    const name = input({
      class: 'sc-input disp-name',
      value: item.name,
      maxlength: 60,
      title: t('displays.name'),
      onchange: (e) => updateItem(item.id, { name: e.target.value.trim() || item.name }),
    });

    const led = scLed();
    const state = span({ class: 'disp-state' }, t('displays.status.idle'));
    const openWindow = async () => {
      await pendingSave;
      run('displays.open', item.id);
    };
    const open = IconBtn({ class: 'disp-act', icon: 'play', title: t('displays.openTitle'), onClick: openWindow });
    const close = IconBtn({ class: 'disp-act', icon: 'stop', title: t('displays.closeTitle'), onClick: () => run('displays.close', item.id) });
    const remove = IconBtn({ class: 'disp-act del', icon: 'trash', title: t('displays.removeTitle'), hold: true, onClick: () => removeItem(item.id) });

    const head = div({ class: 'disp-card-h' }, led, name, span({ class: 'sc-grow' }), open, close, remove);
    // The header's context menu (right-click, a long press, the menu key); the name field keeps the browser's.
    contextMenu(head, (e) =>
      e.target.closest?.('input')
        ? []
        : [
            { icon: 'play', label: t('displays.open'), onClick: openWindow },
            { icon: 'stop', label: t('displays.close'), onClick: () => run('displays.close', item.id) },
            { icon: 'edit', label: t('displays.rename'), onClick: () => (name.focus(), name.select()) },
            '-',
            { icon: 'trash', label: t('displays.remove'), hold: true, onClick: () => removeItem(item.id) },
          ],
    );
    const card = div(
      { class: 'disp-card sc-card' },
      head,
      div(
        { class: 'disp-card-b' },
        Field({ label: t('displays.output'), control: urlSel }),
        customField,
        Field({
          label: t('displays.screen'),
          control: div(
            { class: 'disp-inline' },
            screenSel,
            item.screen && !found && screens.length
              ? span({ class: 'disp-warn', title: t('displays.screenMissing') }, iconEl('warning', { size: 12 }))
              : null,
          ),
        }),
        Field({ label: t('displays.mode'), control: modeSel }),
        Field({ label: t('displays.browser'), control: browserSel }),
        div({ class: 'disp-status-line' }, state, span({ class: 'sc-grow' }), autoBox),
      ),
    );
    cards.set(item.id, { card, led, state, open, close, item, itemScreen: found });
    return card;
  }

  function updateStatus() {
    const up = backendUp();
    const noBrowser = up && (!!status?.browserError || !status?.browsers?.length);
    for (const [id, ref] of cards) {
      const st = up ? status?.items?.[id] : null;
      const text = up ? statusText(st?.state, st?.error) : t('common.backendDown');
      const placement = st?.placement === 'manual' ? ` · ${t('displays.manualPlacement')}` : '';
      ref.led.setAttribute('state', up ? healthLevel(st?.state) : '');
      ref.state.textContent = text + placement;
      ref.state.title = st?.error ? errorText(st.error) : text;
      const running = st?.state === 'running' || st?.state === 'starting';
      ref.item = plan.items.find((i) => i.id === id) ?? ref.item;
      ref.card.classList.toggle('is-running', st?.state === 'running');
      ref.card.classList.toggle('is-starting', st?.state === 'starting');
      ref.card.classList.toggle('is-error', st?.state === 'error');
      ref.open.disabled = !up || noBrowser || running || !ref.item.url;
      ref.close.disabled = !up || !running;
    }
  }

  // ── header ─────────────────────────────────────────────

  // Transport (start all, promoted), off-air (stop all, held), then the utilities: add a window, re-read the plan.
  ctx.header.addSpacer();
  const startBtn = ctx.header.addButton({
    icon: 'play',
    variant: 'go',
    label: t('displays.startAll'),
    title: t('displays.startTitle'),
    onClick: async () => {
      await pendingSave;
      run('displays.start');
    },
  });
  const stopBtn = ctx.header.addButton({
    icon: 'stop',
    label: t('displays.stopAll'),
    title: t('displays.stopTitle'),
    hold: true,
    onClick: () => run('displays.stop'),
  });
  ctx.header.addButton({ icon: 'plus', label: t('displays.add'), title: t('displays.addTitle'), onClick: () => addItem() }).el.classList.add('disp-add');
  const reloadBtn = ctx.header.addButton({
    icon: 'refresh',
    title: t('displays.reloadTitle'),
    onClick: () => run('displays.reload'),
  });

  // ── wiring ─────────────────────────────────────────────

  const scheduleAutoDetect = (delay = 150) => {
    clearTimeout(autoTimer);
    autoTimer = setTimeout(() => {
      if (!alive) return;
      autoDetect();
    }, delay);
  };

  const offPlan = ctx.kv.watch(`${WINDOW_PREFIX}*`, (key, value) => {
    const id = key.slice(WINDOW_PREFIX.length);
    if (value === undefined) windowRecords.delete(id);
    else windowRecords.set(id, value);
    const next = planOf();
    const json = JSON.stringify(next);
    if (json === planJson) return;
    plan = next;
    planJson = json;
    render();
  });
  const offStatus = ctx.kv.watch(STATUS_KEY, (_key, value) => {
    status = value ?? null;
    const nextBrowsersJson = JSON.stringify(status?.browsers ?? []);
    const browsersChanged = nextBrowsersJson !== browsersJson;
    browsersJson = nextBrowsersJson;
    if (setRemoteScreens(status?.screens) || browsersChanged) {
      render();
      return;
    }
    updateStatus();
    renderHeader();
    renderNotice();
  });
  const offExt = onExtensionsChange((_id, change) => {
    if (change.manifest || change.state || change.outputs) renderList(); // the output pages may have changed
  });
  const offBackend = ctx.backend.onChange((up, record) => {
    backendExt = record;
    if (!up && setRemoteScreens([])) {
      render();
    } else {
      updateStatus();
      renderHeader();
      renderNotice();
    }
    if (up || backendExt?.enabled === false || ['error', 'stopped'].includes(backendExt?.status)) {
      scheduleAutoDetect(300);
    }
  });
  const onVisible = () => {
    if (document.visibilityState === 'visible' && Date.now() - lastDetect > 5000) scheduleAutoDetect(0);
  };
  const onFocus = () => {
    if (Date.now() - lastDetect > 5000) scheduleAutoDetect(0);
  };
  document.addEventListener('visibilitychange', onVisible);
  window.addEventListener('focus', onFocus);
  ctx.addDisposer?.(() => {
    alive = false;
    clearTimeout(autoTimer);
    document.removeEventListener('visibilitychange', onVisible);
    window.removeEventListener('focus', onFocus);
    offPlan?.();
    offStatus?.();
    offExt?.();
    offBackend?.();
    screenDetails?.removeEventListener?.('screenschange', onScreensChange);
  });

  planJson = JSON.stringify(plan);
  render();
  scheduleAutoDetect();
  // A backend that is still starting changes `ctx.backend`; its onChange retries detection then.
}
