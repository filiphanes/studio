/**
 * Browser windows panel: assign outputs to the monitors of the show's machines and manage the windows the
 * `ext/browser-windows` backends launch, one instance per agent. The panel is setup/control; each machine's
 * instance is what starts its windows with its agent.
 *
 * The layout follows the Rundown Cue inspector: one card per window with labelled fields and the
 * open/close/remove controls in the card header. Browser belongs to the window, since not every
 * window type will be a browser; placement is automatic.
 * A window checked Auto opens when its machine's agent starts. There is no screen map — a select with the
 * detected displays of the window's machine is enough.
 *
 * Displays are detected automatically: each machine's instance reads its real displays (CDP
 * `Emulation.getScreenInfos`, or the OS when Safari/Firefox is the output browser) and publishes
 * them in the `screens` field of `browser-windows/<machine>/status`. The panel asks for a fresh read on mount and
 * when it becomes visible again; the Window Management API is only a fallback, for the station's own machine
 * when its instance is not running.
 *
 * Each window is its own document `config/browser-windows/<id>` naming its `machine` (one write per window, so two
 * operators editing different windows never collide). The machines are the agents whose instance runs.
 */
import van from 'vanjs-core';
import { Banner, Empty, Field, IconBtn, Section, contextMenu, healthLevel, iconEl } from '@studio/ui-kit';
import { extensionOutputs, onExtensionsChange, stationAgent } from '@studio/extensions';
import { idFrom } from '@studio/keyexpr';
import {
  BROWSERS,
  MODES,
  defaultScreen,
  exactScreen,
  isLocalHost,
  planFromWindows,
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

const WINDOW_PREFIX = 'config/browser-windows/';
const STATUS_PREFIX = 'browser-windows/';
const STATUS_SUFFIX = '/status';

const sameScreen = (a, b) => !!a && !!b && screenKey(a) === screenKey(b);
const usableScreen = (screen) => !!screen && Number(screen.width) > 1 && Number(screen.height) > 1;

export function mount(el, ctx) {
  ctx.ui.injectCss('browser-windows-panel', CSS);
  // The extension's own catalog (`windows.*`); ctx.t falls back to the shell catalog.
  const t = ctx.t;

  const errorText = (code) => {
    if (!code) return '';
    const key = `windows.error.${code}`;
    const v = t(key);
    return v === key ? String(code) : v;
  };

  /** The status text; the light beside it shows the state's health (`healthLevel`), nothing else. */
  const statusText = (state, error) => {
    if (state === 'starting') return t('windows.status.starting');
    if (state === 'running') return t('windows.status.running');
    if (state === 'error') return `${t('windows.status.error')}${error ? ` — ${errorText(error)}` : ''}`;
    if (state === 'closed') return t('windows.status.closed');
    return t('windows.status.idle');
  };

  const browserLabel = (id, name = '') => {
    if (id === 'auto') return t('windows.browser.auto');
    if (id === 'safari' || id === 'firefox') return name || id.charAt(0).toUpperCase() + id.slice(1);
    return name || id.charAt(0).toUpperCase() + id.slice(1);
  };
  const windowRecords = new Map(); // id → config/browser-windows/<id> document
  const planOf = () => planFromWindows([...windowRecords], 0);
  const nextId = (name, items) => idFrom(name, (items ?? []).map((i) => i.id), { max: 40, fallback: 'window' });
  let plan = planOf();
  let planJson = '';
  const statuses = new Map(); // machine → browser-windows/<machine>/status
  let backendExt = ctx.backend.status;
  let localScreens = [];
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
  van.add(scroll, Section({ title: t('windows.windows') }, list));
  van.add(root, notice, scroll);
  van.add(el, root);

  // ── data ──────────────────────────────────────────────

  /** The machines whose instance runs (their agents' records of this extension), in name order. */
  const machines = () =>
    Object.entries(backendExt?.agents ?? {})
      .filter(([, rec]) => rec?.status === 'running')
      .map(([agent]) => agent)
      .sort();
  const machineUp = (machine) => !!machine && backendExt?.agents?.[machine]?.status === 'running';
  const backendUp = () => machines().length > 0;
  /** A machine's live state, while its instance runs. */
  const statusOf = (machine) => (machineUp(machine) ? (statuses.get(machine) ?? null) : null);
  /** A machine's displays: what its instance reports, else this browser's own for the station's machine. */
  const screensOf = (machine) => {
    const reported = normalizeScreens(statusOf(machine)?.screens);
    return reported.length ? reported : machine && machine === stationAgent() ? localScreens : [];
  };
  /** Where a new window goes: the station's machine when its instance runs, else the first that runs. */
  const defaultMachine = () => (machineUp(stationAgent()) ? stationAgent() : (machines()[0] ?? stationAgent() ?? ''));
  /** The browser a window will use, resolved against the list its machine reports. */
  const browserInfo = (item) => {
    const id = item.browser || 'auto';
    const all = statusOf(item.machine)?.browsers ?? [];
    const known = id === 'auto' ? all[0] : all.find((b) => b.id === id);
    return {
      id,
      name: known?.name ?? browserLabel(id),
      kind: known?.kind ?? (id === 'safari' || id === 'firefox' ? id : 'chromium'),
    };
  };

  const save = (key, value) => ctx.kv.write(key, value, { message: (err) => t('windows.saveFailed', { err: err.message }) });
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

  /** A machine's windows with the effective (repaired) screen of each, for the next default. */
  const placedItems = (machine) =>
    plan.items.filter((item) => item.machine === machine).map((item) => ({ ...item, screen: itemScreens.get(item.id) ?? item.screen }));

  const addItem = () => {
    const defs = extensionOutputs();
    // The show output is almost always the first OGraf renderer; kiosk is the expected mode.
    const first = defs.find((o) => o.extension === 'ograf') ?? defs[0];
    const machine = defaultMachine();
    const screen = defaultScreen(screensOf(machine), placedItems(machine));
    const name = `${t('windows.title')} ${plan.items.length + 1}`;
    const id = nextId(name, plan.items);
    const order = Math.max(-1, ...[...windowRecords.values()].map((r) => Number(r.order) || 0)) + 1;
    const rec = windowRecord({ id, name, machine, url: first?.url ?? '', screen: screen ? { ...screen } : null, mode: 'kiosk', browser: 'auto', auto: true }, order);
    windowRecords.set(id, rec);
    showRecords();
    pendingSave = save(WINDOW_PREFIX + id, rec);
  };

  const removeItem = (id) => {
    windowRecords.delete(id);
    showRecords();
    pendingSave = save(WINDOW_PREFIX + id, undefined);
  };

  const run = (id, arg) => {
    if (!ctx.commands.run(id, arg)) ctx.toast?.(t('windows.commandUnavailable'), 'warn');
  };

  // ── screen detection ───────────────────────────────────

  const setLocalScreens = (list) => {
    const next = normalizeScreens(list);
    if (JSON.stringify(next) === JSON.stringify(localScreens)) return false;
    localScreens = next;
    return true;
  };

  const onScreensChange = () => {
    if (!alive || !screenDetails) return;
    if (setLocalScreens([...screenDetails.screens])) render();
  };

  /** The panel-only fallback for the station's own machine when its instance is not running. */
  const detectLocal = async () => {
    if (!isLocalHost()) {
      screenError = t('windows.hostMismatch');
      return;
    }
    if (!supportsScreens()) {
      screenError = t('windows.unsupported');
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
      screenError = denied ? t('windows.permissionDenied') : t('windows.unsupported');
    }
  };

  const detect = async () => {
    if (detecting) return;
    detecting = true;
    try {
      if (machineUp(stationAgent()) && ctx.commands.run('browser-windows.detect')) return;
      await detectLocal();
    } finally {
      detecting = false;
      lastDetect = Date.now();
      if (alive) render();
    }
  };

  /** Called on start and when the panel becomes visible; no button, no user gesture needed. Every machine's
   *  instance reads its displays again; this browser reads its own only for a station machine without one. */
  const autoDetect = () => {
    if (!alive || detecting) return;
    if (backendUp()) {
      lastDetect = Date.now();
      ctx.commands.run('browser-windows.detect');
    }
    if (machineUp(stationAgent())) return;
    const state = backendExt?.agents?.[stationAgent()]?.status;
    if (backendExt && backendExt.enabled !== false && state === 'starting') return;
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

  /** Resolve each item's saved display on its machine the way the backend does; heal invalid placeholder records. */
  const mapItemScreens = () => {
    const next = new Map();
    for (const machine of new Set(plan.items.map((item) => item.machine))) {
      const screens = screensOf(machine);
      const items = plan.items.filter((item) => item.machine === machine);
      const reserved = items
        .filter((item) => item.screen && usableScreen(item.screen))
        .map((item) => ({ screen: exactScreen(item.screen, screens) ?? item.screen }));
      const chosen = [];
      for (const item of items) {
        let screen = item.screen ? exactScreen(item.screen, screens) : null;
        if (!screen && item.screen && !usableScreen(item.screen) && screens.length) {
          screen = defaultScreen(screens, [...reserved, ...chosen]);
        }
        next.set(item.id, screen);
        chosen.push({ ...item, screen });
      }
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
      say('info', t('windows.backendDisabled'));
    } else if (!backendUp()) {
      say(
        'warn',
        t('windows.noMachine'),
        ' ',
        button({ class: 'sc-btn sc-btn-xs', type: 'button', onclick: () => ctx.shell?.openExtensionManager?.() }, t('windows.openExtensions')),
      );
    }
    const station = stationAgent();
    if (!machineUp(station) && !localScreens.length && backendExt?.enabled === false) {
      if (!isLocalHost()) say('warn', t('windows.hostMismatch'));
      else if (!supportsScreens()) say('warn', t('windows.unsupported'));
    }
    for (const machine of machines()) {
      const st = statusOf(machine);
      if (st?.browserError) say('err', t('windows.browserMissing', { machine }));
      else if (!normalizeScreens(st?.screens).length && st?.screenError) say('err', t('windows.detectFailed', { machine, err: st.screenError }));
    }
    if (screenError) say('err', screenError);
    const fallback = plan.items.find((item) => statusOf(item.machine)?.items?.[item.id]?.browser?.fallback);
    if (fallback) say('warn', t('windows.browserFallback', { name: browserInfo(fallback).name, machine: fallback.machine }));
    const direct = plan.items.map(browserInfo).find((b) => b.kind !== 'chromium');
    if (direct) say('info', t('windows.directBrowser', { name: direct.name }));
    notice.replaceChildren(...messages);
    notice.hidden = !messages.length;
  }

  function renderHeader() {
    const active = plan.items.filter((i) => ['running', 'starting'].includes(statusOf(i.machine)?.items?.[i.id]?.state)).length;
    const startable = plan.items.some((i) => machineUp(i.machine) && statusOf(i.machine)?.browsers?.length);
    startBtn.setDisabled(!startable);
    stopBtn.setDisabled(!active);
    reloadBtn.setDisabled(!backendUp());
  }

  function renderList() {
    cards.clear();
    if (!plan.items.length) {
      list.replaceChildren(Empty(t('windows.empty')));
      return;
    }
    list.replaceChildren(...plan.items.map((item) => renderCard(item)));
    updateStatus();
  }

  const screenOptionLabel = (screen) => {
    const n = (screen.index ?? 0) + 1;
    const name = screen.label || t('windows.screenN', { n });
    const kind = screen.isInternal ? t('windows.internal') : t('windows.external');
    return `${name} · ${Math.round(screen.width)}×${Math.round(screen.height)} · ${kind}`;
  };

  function renderCard(item) {
    const screens = screensOf(item.machine);
    const found = itemScreens.get(item.id) ?? null;
    const status = statusOf(item.machine);

    // The machines whose instance runs, and the window's own when it does not (marked offline).
    const machineNames = [...new Set([...machines(), ...(item.machine ? [item.machine] : [])])];
    const machineSel = select(
      { class: 'sc-input disp-machine-select', title: t('windows.machine') },
      ...(item.machine ? [] : [option({ value: '' }, t('windows.pickMachine'))]),
      ...machineNames.map((m) => option({ value: m }, machineUp(m) ? m : `${m} · ${t('windows.offline')}`)),
    );
    machineSel.value = item.machine || '';
    // Another machine has other displays: the window takes that machine's default one.
    machineSel.addEventListener('change', () => {
      const machine = machineSel.value;
      const screen = defaultScreen(screensOf(machine), placedItems(machine));
      updateItem(item.id, { machine, screen: screen ? { ...screen } : null });
    });
    const savedKey = item.screen ? screenKey(item.screen) : '';
    const screenOptions = [
      ...screens.map((s) => option({ value: screenKey(s) }, screenOptionLabel(s))),
      ...(item.screen && !found
        ? [
            option(
              { value: '__saved' },
              `${screenLabel(item.screen, t('windows.screenN', { n: (item.screen.index ?? 0) + 1 }))} · ${t('windows.saved')}`,
            ),
          ]
        : []),
    ];
    const screenSel = select(
      { class: 'sc-input disp-screen-select', title: t('windows.screen') },
      option({ value: '' }, screens.length ? t('windows.noScreen') : t('windows.detectFirst')),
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
      { class: 'sc-input disp-output-select', title: t('windows.output') },
      option({ value: '' }, t('windows.pickOutput')),
      ...[...byExt].map(([ext, list]) =>
        optgroup({ label: list[0].group }, ...list.map((o) => option({ value: o.url }, o.title))),
      ),
      option({ value: '__custom' }, t('windows.customUrl')),
    );
    urlSel.value = known ? item.url : item.url ? '__custom' : '';
    const custom = input({
      class: 'sc-input mono disp-url',
      value: item.url,
      placeholder: t('windows.urlPlaceholder'),
      title: t('windows.url'),
      spellcheck: false,
      onchange: (e) => updateItem(item.id, { url: e.target.value.trim() }),
    });
    const customField = Field({ class: 'disp-url-field', label: t('windows.url'), control: custom });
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
      { class: 'sc-input disp-mode-select', title: t('windows.mode') },
      ...MODES.map((m) => option({ value: m }, t(`windows.mode.${m}`))),
    );
    modeSel.value = item.mode;
    modeSel.addEventListener('change', () => updateItem(item.id, { mode: modeSel.value }));

    const browserSel = select(
      { class: 'sc-input disp-browser-select', title: t('windows.browserTitle') },
      ...BROWSERS.map((b) => option({ value: b }, browserLabel(b, status?.browsers?.find((x) => x.id === b)?.name))),
    );
    browserSel.value = item.browser || 'auto';
    browserSel.addEventListener('change', () => updateItem(item.id, { browser: browserSel.value }));

    const autoBox = label(
      { class: 'disp-check', title: t('windows.autoTitle') },
      input({ type: 'checkbox', checked: item.auto, onchange: (e) => updateItem(item.id, { auto: e.target.checked }) }),
      t('windows.auto'),
    );

    const name = input({
      class: 'sc-input disp-name',
      value: item.name,
      maxlength: 60,
      title: t('windows.name'),
      onchange: (e) => updateItem(item.id, { name: e.target.value.trim() || item.name }),
    });

    const led = scLed();
    const state = span({ class: 'disp-state' }, t('windows.status.idle'));
    const openWindow = async () => {
      await pendingSave;
      run('browser-windows.open', item.id);
    };
    const open = IconBtn({ class: 'disp-act', icon: 'play', title: t('windows.openTitle'), onClick: openWindow });
    const close = IconBtn({ class: 'disp-act', icon: 'stop', title: t('windows.closeTitle'), onClick: () => run('browser-windows.close', item.id) });
    const remove = IconBtn({ class: 'disp-act del', icon: 'trash', title: t('windows.removeTitle'), confirm: true, onClick: () => removeItem(item.id) });

    const head = div({ class: 'disp-card-h' }, led, name, span({ class: 'sc-grow' }), open, close, remove);
    // The header's context menu (right-click, a long press, the menu key); the name field keeps the browser's.
    contextMenu(head, (e) =>
      e.target.closest?.('input')
        ? []
        : [
            { icon: 'play', label: t('windows.open'), onClick: openWindow },
            { icon: 'stop', label: t('windows.close'), onClick: () => run('browser-windows.close', item.id) },
            { icon: 'edit', label: t('windows.rename'), onClick: () => (name.focus(), name.select()) },
            '-',
            { icon: 'trash', label: t('windows.remove'), confirm: true, onClick: () => removeItem(item.id) },
          ],
    );
    const card = div(
      { class: 'disp-card sc-card' },
      head,
      div(
        { class: 'disp-card-b' },
        Field({ label: t('windows.machine'), control: machineSel }),
        Field({ label: t('windows.output'), control: urlSel }),
        customField,
        Field({
          label: t('windows.screen'),
          control: div(
            { class: 'disp-inline' },
            screenSel,
            item.screen && !found && screens.length
              ? span({ class: 'disp-warn', title: t('windows.screenMissing') }, iconEl('warning', { size: 12 }))
              : null,
          ),
        }),
        Field({ label: t('windows.mode'), control: modeSel }),
        Field({ label: t('windows.browser'), control: browserSel }),
        div({ class: 'disp-status-line' }, state, span({ class: 'sc-grow' }), autoBox),
      ),
    );
    cards.set(item.id, { card, led, state, open, close, item, itemScreen: found });
    return card;
  }

  function updateStatus() {
    for (const [id, ref] of cards) {
      ref.item = plan.items.find((i) => i.id === id) ?? ref.item;
      const machine = ref.item.machine;
      const up = machineUp(machine);
      const status = statusOf(machine);
      const noBrowser = up && (!!status?.browserError || !status?.browsers?.length);
      const st = up ? status?.items?.[id] : null;
      const text = up ? statusText(st?.state, st?.error) : machine ? t('windows.machineOffline', { machine }) : t('windows.pickMachine');
      const placement = st?.placement === 'manual' ? ` · ${t('windows.manualPlacement')}` : '';
      ref.led.setAttribute('state', up ? healthLevel(st?.state) : '');
      ref.state.textContent = text + placement;
      ref.state.title = st?.error ? errorText(st.error) : text;
      const running = st?.state === 'running' || st?.state === 'starting';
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
    label: t('windows.startAll'),
    title: t('windows.startTitle'),
    onClick: async () => {
      await pendingSave;
      run('browser-windows.start');
    },
  });
  const stopBtn = ctx.header.addButton({
    icon: 'stop',
    label: t('windows.stopAll'),
    title: t('windows.stopTitle'),
    confirm: true,
    onClick: () => run('browser-windows.stop'),
  });
  ctx.header.addButton({ icon: 'plus', label: t('windows.add'), title: t('windows.addTitle'), onClick: () => addItem() }).el.classList.add('disp-add');
  const reloadBtn = ctx.header.addButton({
    icon: 'refresh',
    title: t('windows.reloadTitle'),
    onClick: () => run('browser-windows.reload'),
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
  // Each machine's status: its displays and browsers change the cards' choices (a full render); a window's state
  // only its card.
  let shapeJson = '';
  const shape = () => JSON.stringify(machines().map((m) => [m, statusOf(m)?.screens ?? [], statusOf(m)?.browsers ?? []]));
  const refresh = () => {
    const next = shape();
    if (next !== shapeJson) {
      shapeJson = next;
      render();
      return;
    }
    updateStatus();
    renderHeader();
    renderNotice();
  };
  const offStatus = ctx.kv.watch(`${STATUS_PREFIX}*${STATUS_SUFFIX}`, (key, value) => {
    const machine = key.slice(STATUS_PREFIX.length, -STATUS_SUFFIX.length);
    if (value === undefined) statuses.delete(machine);
    else statuses.set(machine, value);
    if (normalizeScreens(value?.screens).length) screenError = '';
    refresh();
  });
  const offExt = onExtensionsChange((_id, change) => {
    if (change.manifest || change.state || change.outputs) renderList(); // the output pages may have changed
  });
  // An instance that starts or stops on a machine adds or removes that machine's choices.
  const offBackend = ctx.backend.onChange((_up, record) => {
    backendExt = record;
    refresh();
    if (backendUp() || backendExt?.enabled === false || !machineUp(stationAgent())) scheduleAutoDetect(300);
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
  shapeJson = shape();
  render();
  scheduleAutoDetect();
  // An instance that is still starting changes `ctx.backend`; its onChange retries detection then.
}
