/**
 * OSC panel: which port each machine listens on, the devices messages are sent to (one document `config/osc/<id>`
 * each), and what is received (public/received.js).
 */
import van from 'vanjs-core';
import { Banner, Empty, Field, IconBtn, Section, contextMenu } from '@studio/ui-kit';
import { stationAgent } from '@studio/extensions';
import { idFrom } from '@studio/keyexpr';
import { receivedList } from '@studio/received';
import { CSS } from '../style.js';

export const icon = 'arrowLeftRight'; // the panel menu reads this literal (core/src/manifest.rs discover_panels)
export const role = 'configure';

const { div, button, input, select, option } = van.tags;

const DEVICES = 'config/osc/';

export function mount(el, ctx) {
  ctx.ui.injectCss('osc-panel', CSS);
  const t = ctx.t;
  const devices = new Map(); // id → record
  const statuses = new Map(); // machine → osc/<machine>/status
  let backend = ctx.backend.status;

  const notice = div();
  const list = div({ class: 'sc-list' });
  const received = receivedList(ctx, { prefix: 'osc/@in/', lead: '/', hint: t('osc.incomingHint') });
  van.add(el, div({ class: 'sc-view' }, notice, div({ class: 'sc-scroll' }, Section({ title: t('osc.devices') }, list), Section({ title: t('osc.incoming') }, received))));

  // ── the machines ──
  const machines = () =>
    Object.entries(backend?.agents ?? {})
      .filter(([, rec]) => rec?.status === 'running')
      .map(([agent]) => agent)
      .sort();

  function renderNotice() {
    const lines = machines().flatMap((machine) => {
      const s = statuses.get(machine);
      if (!s) return [];
      if (s.state === 'listening') return [Banner({ level: 'info', icon: 'info' }, t('osc.listening', { machine, port: s.port }))];
      const known = `osc.error.${s.error}`;
      const error = t(known);
      return [Banner({}, t('osc.notListening', { machine, port: s.port, error: error === known ? s.error : error }))];
    });
    if (!machines().length)
      lines.push(Banner({}, t('osc.noMachine'), ' ', button({ class: 'sc-btn sc-btn-xs', type: 'button', onclick: () => ctx.shell?.openExtensionManager?.() }, t('osc.openExtensions'))));
    notice.replaceChildren(...lines);
  }

  // ── the devices ──
  const write = (id, record) => {
    if (record) devices.set(id, record);
    else devices.delete(id);
    renderDevices();
    ctx.kv.write(DEVICES + id, record, { message: (err) => t('osc.saveFailed', { err: err.message }) });
  };
  /** One field's change, on the newest record. */
  const patch = (id, fields) => {
    const record = devices.get(id);
    if (record) write(id, { ...record, ...fields });
  };
  const add = () => {
    const taken = [...devices.keys()];
    const name = `${t('osc.newDevice')} ${taken.length + 1}`;
    const here = stationAgent();
    const up = machines();
    const id = idFrom(name, taken, { max: 40, fallback: 'device' });
    write(id, { name, machine: up.includes(here) ? here : (up[0] ?? here ?? ''), host: '', port: 9000, numbers: 'auto' });
    const field = list.querySelector(`[data-id="${id}"] .osc-name`);
    field?.focus();
    field?.select();
  };

  function renderCard(id, record) {
    const name = input({
      class: 'sc-input osc-name',
      value: record.name ?? id,
      maxlength: 60,
      title: t('schemas.device.name'),
      onchange: (e) => patch(id, { name: e.target.value.trim() || id }),
    });
    const up = machines();
    const machine = select(
      { class: 'sc-input', title: t('schemas.device.machine.description'), onchange: (e) => patch(id, { machine: e.target.value }) },
      ...[...new Set([...up, record.machine ?? ''])].map((m) => option({ value: m, selected: m === (record.machine ?? '') }, up.includes(m) || !m ? m : `${m} · ${t('osc.offline')}`)),
    );
    const host = input({
      class: 'sc-input mono osc-hostname',
      value: record.host ?? '',
      placeholder: t('osc.hostPlaceholder'),
      title: t('schemas.device.host'),
      spellcheck: false,
      onchange: (e) => patch(id, { host: e.target.value.trim() }),
    });
    const port = input({
      class: 'sc-input mono osc-port',
      type: 'number',
      min: 1,
      max: 65535,
      value: record.port ?? '',
      title: t('schemas.device.port'),
      onchange: (e) => {
        if (e.target.checkValidity() && e.target.value) patch(id, { port: Math.round(Number(e.target.value)) });
        else e.target.value = devices.get(id)?.port ?? '';
      },
    });
    const numbers = select(
      { class: 'sc-input', title: t('schemas.device.numbers.description'), onchange: (e) => patch(id, { numbers: e.target.value }) },
      ...['auto', 'float'].map((v) => option({ value: v, selected: v === (record.numbers ?? 'auto') }, t(`schemas.device.numbers.${v}`))),
    );
    const remove = () => write(id, undefined);
    const head = div({ class: 'osc-dev-h' }, name, IconBtn({ class: 'osc-remove', icon: 'trash', title: t('osc.remove'), confirm: true, onClick: remove }));
    contextMenu(head, (e) => (e.target.closest?.('input') ? [] : [{ icon: 'trash', label: t('osc.remove'), confirm: true, onClick: remove }]));
    return div(
      { class: 'sc-card osc-dev', 'data-id': id },
      head,
      div(
        { class: 'osc-dev-b' },
        Field({ label: t('schemas.device.host'), control: div({ class: 'osc-host' }, host, port) }),
        Field({ label: t('schemas.device.machine'), control: machine }),
        Field({ label: t('schemas.device.numbers'), control: numbers }),
      ),
    );
  }

  let shown = '';
  function renderDevices() {
    const sorted = [...devices].sort(([a, x], [b, y]) => String(x.name ?? a).localeCompare(String(y.name ?? b)));
    const next = JSON.stringify([sorted, machines()]);
    // Not for our own write coming back, nor while somebody types in a field (then on leaving it).
    if (next === shown || list.contains(document.activeElement?.closest('input'))) return;
    shown = next;
    list.replaceChildren(...(sorted.length ? sorted.map(([id, record]) => renderCard(id, record)) : [Empty(t('osc.empty'), t('osc.emptyHint'))]));
  }

  list.addEventListener('focusout', () => queueMicrotask(renderDevices));

  ctx.header.addSpacer();
  ctx.header.addButton({ icon: 'plus', label: t('osc.add'), title: t('osc.addTitle'), onClick: add });

  // ── wiring ──
  const offDevices = ctx.kv.watch(`${DEVICES}*`, (key, value) => {
    const id = key.slice(DEVICES.length);
    if (value === undefined) devices.delete(id);
    else devices.set(id, value);
    renderDevices();
  });
  const offStatus = ctx.kv.watch('osc/*/status', (key, value) => {
    const machine = key.split('/')[1];
    if (value === undefined) statuses.delete(machine);
    else statuses.set(machine, value);
    renderNotice();
  });
  const offBackend = ctx.backend.onChange((_up, record) => {
    backend = record;
    renderNotice();
    renderDevices();
  });
  ctx.addDisposer(() => {
    offDevices();
    offStatus();
    offBackend?.();
  });
  renderNotice();
  renderDevices();
}
