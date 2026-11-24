/**
 * Built-in Displays panel: assign outputs to the hub machine's monitors and manage the windows the
 * `ext/displays` backend launches. The panel is setup/control; the backend is what starts the show
 * with the hub.
 *
 * The layout follows the Rundown Cue inspector: one card per window with labelled fields and the
 * open/close/remove controls in the card header. Browser belongs to the window, since not every
 * window type will be a browser; placement is automatic (an advanced override stays in the schema).
 * A window checked Auto opens when the hub starts. There is no screen map — a select with the
 * detected displays is enough.
 *
 * Displays are detected automatically: the backend reads the hub machine's real displays (CDP
 * `Emulation.getScreenInfos`, or the OS when Safari/Firefox is the output browser) and publishes
 * them in `displays.status.screens`. The panel asks for a fresh read on mount and when it becomes
 * visible again; the Window Management API is only a fallback when the backend is not running.
 *
 * The plan is KV `config.displays.plan`; live state is `displays.status`.
 */
import van from 'vanjs-core';
import { holdable } from '@studio/ui-kit';
import { t, localized } from '@studio/i18n';
import { outputDef } from '@studio/registry';
import { extensionInfo, onExtensionsChange } from './extensions.js';
import {
  BROWSERS,
  MODES,
  defaultScreen,
  exactScreen,
  isLocalHost,
  nextId,
  normalizePlan,
  normalizeScreens,
  screenKey,
  screenLabel,
  supportsScreens,
  requestScreens,
} from './displays.js';

const { div, span, button, input, select, option, optgroup, label } = van.tags;
const { 'sc-led': scLed } = van.tags;

const PLAN_KEY = 'config.displays.plan';
const STATUS_KEY = 'displays.status';

const outputTitle = (o) => {
  const id = String(o.id ?? '').split('/')[1] ?? '';
  const key = `outputs.${o.extension}.${id}`;
  const v = t(key, null, o.extension);
  return v === key ? localized(o, 'title') ?? id : v;
};

const errorText = (code) => {
  if (!code) return '';
  const key = `displays.error.${code}`;
  const v = t(key);
  return v === key ? String(code) : v;
};

const stateInfo = (state, error) => {
  if (state === 'starting') return ['info', t('displays.status.starting')];
  if (state === 'running') return ['ok', t('displays.status.running')];
  if (state === 'error') return ['err', `${t('displays.status.error')}${error ? ` — ${errorText(error)}` : ''}`];
  if (state === 'closed') return ['off', t('displays.status.closed')];
  return ['off', t('displays.status.idle')];
};

const sameScreen = (a, b) => !!a && !!b && screenKey(a) === screenKey(b);
const usableScreen = (screen) => !!screen && Number(screen.width) > 1 && Number(screen.height) > 1;

const browserLabel = (id, name = '') => {
  if (id === 'auto') return t('displays.browser.auto');
  if (id === 'safari' || id === 'firefox') return name || id.charAt(0).toUpperCase() + id.slice(1);
  return name || id.charAt(0).toUpperCase() + id.slice(1);
};

export const displaysPanel = {
  mount(el, ctx) {
    let plan = normalizePlan(extensionInfo('displays')?.config ?? null);
    let planJson = '';
    let status = null;
    let backendExt = extensionInfo('displays');
    let screens = [];
    let localScreens = [];
    let remoteScreens = [];
    let screensJson = '';
    let browsersJson = '';
    let screenDetails = null;
    let screenError = '';
    let detecting = false;
    let lastDetect = 0;
    const outputs = new Map();
    const cards = new Map(); // id → { card, led, state, open, close, item, itemScreen }
    let itemScreens = new Map(); // id → the display the backend will actually use
    let alive = true;
    let pendingSave = Promise.resolve();
    let autoTimer = null;

    const root = div({ class: 'bi-disp' });
    const notice = div({ class: 'disp-notice', hidden: true });
    const scroll = div({ class: 'disp-scroll' });
    const windows = div({ class: 'disp-sec' });
    const list = div({ class: 'disp-list' });
    const addBtn = button(
      { class: 'btn xs', type: 'button', title: t('displays.addTitle'), onclick: () => addItem() },
      `＋ ${t('displays.add')}`,
    );
    const windowsHead = div(
      { class: 'disp-sec-h' },
      span(t('displays.windows')),
      span({ class: 'disp-grow' }),
      addBtn,
    );
    van.add(windows, windowsHead, list);
    van.add(scroll, windows);
    van.add(root, notice, scroll);
    van.add(el, root);

    // ── data ──────────────────────────────────────────────

    const backendUp = () => !!backendExt && backendExt.enabled !== false && backendExt.status === 'running';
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
    const outputDefs = () => [...outputs].map(([id, r]) => outputDef(r, id, extensionInfo(id.split('/')[0]))).filter(Boolean);

    const savePlan = (raw) => {
      const next = normalizePlan(raw);
      const json = JSON.stringify(next);
      plan = next;
      planJson = json;
      render();
      pendingSave = ctx.kv.put(PLAN_KEY, next).catch((err) => ctx.toast?.(t('displays.saveFailed', { err: err.message }), 'error'));
      return pendingSave;
    };

    const updateItem = (id, patch) => {
      savePlan({ ...plan, items: plan.items.map((i) => (i.id === id ? { ...i, ...patch } : i)) });
    };

    /** The plan with the effective (repaired) screen of each item, for the next default. */
    const placedItems = () => plan.items.map((item) => ({ ...item, screen: itemScreens.get(item.id) ?? item.screen }));

    const addItem = () => {
      const defs = outputDefs();
      // The show output is almost always the first OGraf renderer; kiosk is the expected mode.
      const first = defs.find((o) => o.extension === 'ograf') ?? defs[0];
      const screen = defaultScreen(screens, placedItems());
      const name = `${t('displays.title')} ${plan.items.length + 1}`;
      savePlan({
        ...plan,
        items: [
          ...plan.items,
          {
            id: nextId(name, plan.items),
            name,
            url: first?.url ?? '',
            screen: screen ? { ...screen } : null,
            mode: 'kiosk',
            browser: 'auto',
            runner: 'auto',
            auto: true,
          },
        ],
      });
    };

    const removeItem = (id) => {
      savePlan({ ...plan, items: plan.items.filter((i) => i.id !== id) });
    };

    const run = (id, arg) => {
      if (!ctx.actions.run(id, arg)) ctx.toast?.(t('displays.actionUnavailable'), 'warn');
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
        if (backendUp() && ctx.actions.run('displays.detect')) return;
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
        if (ctx.actions.run('displays.detect')) return;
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
      if (!backendExt) {
        messages.push(div({}, t('displays.backendMissing')));
      } else if (backendExt.enabled === false) {
        messages.push(div({}, t('displays.backendDisabled')));
      } else if (!backendUp()) {
        messages.push(
          div(
            {},
            t('displays.backendDown'),
            ' ',
            button({ class: 'btn xs', type: 'button', onclick: () => ctx.shell?.openExtensionManager?.() }, t('displays.openExtensions')),
          ),
        );
      }
      if (!screens.length && !backendUp()) {
        const canFallback = !backendExt || backendExt.enabled === false;
        if (canFallback) {
          if (!isLocalHost()) messages.push(div({}, t('displays.hostMismatch')));
          else if (!supportsScreens()) messages.push(div({}, t('displays.unsupported')));
        }
      } else if (backendUp() && !screens.length && status?.screenError && !status?.browserError) {
        messages.push(div({ class: 'is-error' }, t('displays.detectFailed', { err: status.screenError })));
      }
      if (screenError) messages.push(div({ class: 'is-error' }, screenError));
      if (backendUp() && status?.browserError) messages.push(div({ class: 'is-error' }, t('displays.browserMissing')));
      const fallback = plan.items.find((item) => status?.items?.[item.id]?.browser?.fallback);
      if (fallback) {
        messages.push(div({ class: 'is-warn' }, t('displays.browserFallback', { name: browserInfo(fallback).name })));
      }
      const direct = plan.items.map(browserInfo).find((b) => b.kind !== 'chromium');
      if (direct) messages.push(div({ class: 'is-info' }, t('displays.directBrowser', { name: direct.name })));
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
        list.replaceChildren(div({ class: 'disp-empty' }, t('displays.empty')));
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
        { class: 'inp disp-screen-select', title: t('displays.screen') },
        option({ value: '' }, screens.length ? t('displays.noScreen') : t('displays.detectFirst')),
        ...screenOptions,
      );
      screenSel.value = item.screen && found ? screenKey(found) : savedKey ? '__saved' : '';
      screenSel.addEventListener('change', () => {
        if (screenSel.value === '__saved') return;
        const picked = screens.find((s) => screenKey(s) === screenSel.value);
        updateItem(item.id, { screen: picked ? { ...picked } : null });
      });

      const defs = outputDefs();
      const byExt = new Map();
      for (const o of defs) {
        if (!byExt.has(o.extension)) byExt.set(o.extension, []);
        byExt.get(o.extension).push(o);
      }
      const known = defs.some((o) => o.url === item.url);
      const urlSel = select(
        { class: 'inp disp-output-select', title: t('displays.output') },
        option({ value: '' }, t('displays.pickOutput')),
        ...[...byExt].map(([ext, list]) =>
          optgroup({ label: extensionInfo(ext)?.name ?? ext }, ...list.map((o) => option({ value: o.url }, outputTitle(o)))),
        ),
        option({ value: '__custom' }, t('displays.customUrl')),
      );
      urlSel.value = known ? item.url : item.url ? '__custom' : '';
      const custom = input({
        class: 'inp mono disp-url',
        value: item.url,
        placeholder: 'https://… or /ext/…',
        title: t('displays.url'),
        spellcheck: false,
        onchange: (e) => updateItem(item.id, { url: e.target.value.trim() }),
      });
      const customField = div(
        { class: 'disp-field', hidden: urlSel.value !== '__custom' },
        label({ class: 'disp-label' }, t('displays.url')),
        custom,
      );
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
        { class: 'inp disp-mode-select', title: t('displays.mode') },
        ...MODES.map((m) => option({ value: m }, t(`displays.mode.${m}`))),
      );
      modeSel.value = item.mode;
      modeSel.addEventListener('change', () => updateItem(item.id, { mode: modeSel.value }));

      const browserSel = select(
        { class: 'inp disp-browser-select', title: t('displays.browserTitle') },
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
        class: 'inp disp-name',
        value: item.name,
        maxlength: 60,
        title: t('displays.name'),
        onchange: (e) => updateItem(item.id, { name: e.target.value.trim() || item.name }),
      });

      const led = scLed({ state: 'off' });
      const state = span({ class: 'disp-state' }, t('displays.status.idle'));
      const open = button(
        {
          class: 'disp-act',
          type: 'button',
          title: t('displays.openTitle'),
          'aria-label': t('displays.openTitle'),
          onclick: async () => {
            await pendingSave;
            run('displays.open', item.id);
          },
        },
        '▶',
      );
      const close = button(
        {
          class: 'disp-act',
          type: 'button',
          title: t('displays.closeTitle'),
          'aria-label': t('displays.closeTitle'),
          onclick: () => run('displays.close', item.id),
        },
        '■',
      );
      const remove = button(
        { class: 'disp-act del', type: 'button', title: t('displays.removeTitle'), 'aria-label': t('displays.removeTitle') },
        '✕',
      );
      holdable(remove, { onConfirm: () => removeItem(item.id) });

      const card = div(
        { class: 'disp-card' },
        div(
          { class: 'disp-card-h' },
          led,
          name,
          span({ class: 'disp-grow' }),
          open,
          close,
          remove,
        ),
        div(
          { class: 'disp-card-b' },
          div({ class: 'disp-field' }, label({ class: 'disp-label' }, t('displays.output')), urlSel),
          customField,
          div(
            { class: 'disp-field' },
            label({ class: 'disp-label' }, t('displays.screen')),
            div(
              { class: 'disp-inline' },
              screenSel,
              item.screen && !found && screens.length
                ? span({ class: 'disp-warn', title: t('displays.screenMissing') }, '⚠')
                : null,
            ),
          ),
          div({ class: 'disp-field' }, label({ class: 'disp-label' }, t('displays.mode')), modeSel),
          div({ class: 'disp-field' }, label({ class: 'disp-label' }, t('displays.browser')), browserSel),
          div({ class: 'disp-status-line' }, state, span({ class: 'disp-grow' }), autoBox),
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
        const [led, text] = up ? stateInfo(st?.state, st?.error) : ['off', t('displays.status.backendDown')];
        const placement = st?.placement === 'manual' ? ` · ${t('displays.manualPlacement')}` : '';
        ref.led.setAttribute('state', led);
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

    ctx.header.addSpacer();
    const startBtn = ctx.header.addButton({
      icon: '▶',
      label: t('displays.startAll'),
      title: t('displays.startTitle'),
      onClick: async () => {
        await pendingSave;
        run('displays.start');
      },
    });
    const stopBtn = ctx.header.addButton({
      icon: '■',
      label: t('displays.stopAll'),
      title: t('displays.stopTitle'),
      hold: true,
      onClick: () => run('displays.stop'),
    });
    const reloadBtn = ctx.header.addButton({
      icon: '↻',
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

    const offPlan = ctx.kv.watch(PLAN_KEY, (_key, value) => {
      const next = normalizePlan(value ?? extensionInfo('displays')?.config ?? null);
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
    const offOutputs = ctx.kv.watch('outputs.>', (key, value) => {
      const [extId, outputId] = key.slice('outputs.'.length).split('.');
      const id = `${extId}/${outputId}`;
      if (value === undefined) outputs.delete(id);
      else outputs.set(id, value);
      renderList();
    });
    const offExt = onExtensionsChange(() => {
      const next = extensionInfo('displays');
      const changed = next?.status !== backendExt?.status || next?.enabled !== backendExt?.enabled;
      backendExt = next;
      if (!changed) return;
      if (!backendUp() && setRemoteScreens([])) {
        render();
      } else {
        updateStatus();
        renderHeader();
        renderNotice();
      }
      if (backendUp() || backendExt?.enabled === false || ['error', 'stopped'].includes(backendExt?.status)) {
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
      offOutputs?.();
      offExt?.();
      screenDetails?.removeEventListener?.('screenschange', onScreensChange);
    });

    planJson = JSON.stringify(plan);
    render();
    scheduleAutoDetect();
    // A backend that is still starting changes `backendExt`; onExtensionsChange retries then.
  },
};
