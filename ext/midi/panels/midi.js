/**
 * MIDI panel: the devices the studio uses (one document `config/midi/<id>` each) with how they are, the ports of the
 * show's machines that no device has yet, and what is received (public/received.js).
 */
import van from 'vanjs-core';
import { Banner, Empty, Field, IconBtn, Section, contextMenu, healthLevel } from '@studio/ui-kit';
import { idFrom } from '@studio/keyexpr';
import { receivedList } from '@studio/received';
import { CSS } from '../style.js';

export const icon = 'music'; // the panel menu reads this literal (core/src/manifest.rs discover_panels)
export const role = 'configure';

const { div, span, button, input, label, select, option } = van.tags;

const DEVICES = 'config/midi/';
/** A device's state as one of the kit's (ui-kit.js healthLevel). */
const HEALTH = { open: 'ok', missing: 'lost', offline: 'lost', busy: 'error', incomplete: '' };
/** A port's name as a device's: systems add "MIDI 1" or "MIDI Port" to what the maker calls it. */
const nameOf = (port) => port.replace(/\s+MIDI(\s+(Port|In|\d+))*$/i, '') || port;

export function mount(el, ctx) {
  ctx.ui.injectCss('midi-panel', CSS);
  const t = ctx.t;
  const devices = new Map(); // id → record
  const statuses = new Map(); // machine → midi/<machine>/status
  let backend = ctx.backend.status;

  const notice = div();
  const list = div({ class: 'sc-list' });
  const available = div({ class: 'sc-list' });
  const received = receivedList(ctx, { prefix: 'midi/@in/', hint: t('midi.incomingHint') });
  van.add(
    el,
    div(
      { class: 'sc-view' },
      notice,
      div({ class: 'sc-scroll' }, Section({ title: t('midi.devices') }, list), Section({ title: t('midi.available') }, available), Section({ title: t('midi.incoming') }, received)),
    ),
  );

  // ── the machines ──
  const machines = () =>
    Object.entries(backend?.agents ?? {})
      .filter(([, rec]) => rec?.status === 'running')
      .map(([agent]) => agent)
      .sort();
  /** A machine's live state, while its instance runs. */
  const statusOf = (machine) => (machines().includes(machine) ? statuses.get(machine) : undefined);
  const stateOf = (id, record) => {
    const status = statusOf(record.machine);
    if (!status) return 'offline';
    if (!record.input && !record.output) return 'incomplete';
    const states = Object.values(status.devices?.[id] ?? { input: 'missing' });
    return ['busy', 'missing'].find((s) => states.includes(s)) ?? 'open';
  };

  function renderNotice() {
    const up = machines();
    const broken = up.filter((machine) => statuses.get(machine)?.state === 'error');
    const lines = broken.map((machine) => Banner({ level: 'warn' }, t('midi.noMidi', { machine, error: statuses.get(machine).error })));
    if (!up.length)
      lines.push(Banner({}, t('midi.noMachine'), ' ', button({ class: 'sc-btn sc-btn-xs', type: 'button', onclick: () => ctx.shell?.openExtensionManager?.() }, t('midi.openExtensions'))));
    notice.replaceChildren(...lines);
  }

  // ── the devices ──
  const write = (id, record) => {
    if (record) devices.set(id, record);
    else devices.delete(id);
    render();
    ctx.kv.write(DEVICES + id, record, { message: (err) => t('midi.saveFailed', { err: err.message }) });
  };
  /** One field's change, on the newest record. */
  const patch = (id, fields) => {
    const record = devices.get(id);
    if (record) write(id, { ...record, ...fields });
  };
  /** Most devices call their input and their output the same. */
  const add = (machine, port) => {
    const name = nameOf(port);
    const has = (side) => (statusOf(machine)?.[side].includes(port) ? port : '');
    write(idFrom(name, [...devices.keys()], { max: 40, fallback: 'device' }), { name, machine, input: has('inputs'), output: has('outputs'), timecode: false });
  };
  /** The lighting has one clock: the device that runs it takes it from the one that did. */
  const setTimecode = (id, on) => {
    if (on) for (const [other, record] of devices) if (other !== id && record.timecode) patch(other, { timecode: false });
    patch(id, { timecode: on });
  };

  const leds = new Map(); // id → { led, state }
  function renderCard(id, record) {
    const up = machines();
    const status = statusOf(record.machine);
    const choose = (field, values, off) =>
      select(
        { class: `sc-input midi-${field}`, title: t(`schemas.device.${field}.description`), onchange: (e) => patch(id, { [field]: e.target.value }) },
        ...[...new Set([...values, record[field] ?? ''])].map((v) => option({ value: v, selected: v === (record[field] ?? '') }, v === '' ? t('midi.none') : values.includes(v) ? v : `${v} · ${off}`)),
      );
    const name = input({ class: 'sc-input midi-name', value: record.name ?? id, maxlength: 60, title: t('schemas.device.name'), onchange: (e) => patch(id, { name: e.target.value.trim() || id }) });
    const led = document.createElement('sc-led');
    const state = span({ class: 'midi-state' });
    leds.set(id, { led, state });
    const remove = () => write(id, undefined);
    const head = div({ class: 'midi-dev-h' }, led, name, state, IconBtn({ class: 'midi-remove', icon: 'trash', title: t('midi.remove'), confirm: true, onClick: remove }));
    contextMenu(head, (e) => (e.target.closest?.('input') ? [] : [{ icon: 'trash', label: t('midi.remove'), confirm: true, onClick: remove }]));
    return div(
      { class: 'sc-card midi-dev', 'data-id': id },
      head,
      div(
        { class: 'midi-dev-b' },
        Field({ label: t('schemas.device.input'), control: choose('input', ['', ...(status?.inputs ?? [])], t('midi.notConnected')) }),
        Field({ label: t('schemas.device.output'), control: choose('output', ['', ...(status?.outputs ?? [])], t('midi.notConnected')) }),
        Field({ label: t('schemas.device.machine'), control: choose('machine', up, t('midi.offline')) }),
        Field({
          label: t('schemas.device.timecode'),
          control: label({ class: 'midi-tc', title: t('schemas.device.timecode.description') }, input({ type: 'checkbox', checked: record.timecode === true, onchange: (e) => setTimecode(id, e.target.checked) }), t('midi.timecode')),
        }),
      ),
    );
  }

  let shown = '';
  function render() {
    const sorted = [...devices].sort(([a, x], [b, y]) => String(x.name ?? a).localeCompare(String(y.name ?? b)));
    const ports = machines().map((machine) => [machine, statusOf(machine)?.inputs ?? [], statusOf(machine)?.outputs ?? []]);
    const next = JSON.stringify([sorted, ports]);
    // Not for our own write coming back, nor for a device's state, nor while somebody types a name (then on leaving it).
    if (next !== shown && !list.contains(document.activeElement?.closest('input'))) {
      shown = next;
      leds.clear();
      list.replaceChildren(...(sorted.length ? sorted.map(([id, record]) => renderCard(id, record)) : [Empty(t('midi.empty'), t('midi.emptyHint'))]));
      const free = ports.flatMap(([machine, inputs, outputs]) =>
        [...new Set([...inputs, ...outputs])].filter((name) => !sorted.some(([, r]) => r.machine === machine && (r.input === name || r.output === name))).map((name) => [machine, name]),
      );
      available.replaceChildren(
        ...free.map(([machine, name]) =>
          div(
            { class: 'sc-row midi-port' },
            div({ class: 'sc-row-main' }, div({ class: 'sc-row-t' }, name), div({ class: 'sc-row-s' }, machine)),
            div({ class: 'sc-row-acts' }, button({ class: 'sc-btn', type: 'button', title: t('midi.useTitle', { input: name }), onclick: () => add(machine, name) }, t('midi.use'))),
          ),
        ),
        ...(free.length || sorted.length ? [] : [Empty(t('midi.noInputs'), t('midi.availableHint'))]),
      );
      available.parentElement.hidden = !free.length && sorted.length > 0; // everything plugged in is used
    }
    for (const [id, { led, state }] of leds) {
      const s = stateOf(id, devices.get(id) ?? {});
      led.setAttribute('state', healthLevel(HEALTH[s]));
      state.textContent = t(`midi.state.${s}`);
    }
  }

  list.addEventListener('focusout', () => queueMicrotask(render));

  // ── wiring ──
  const offDevices = ctx.kv.watch(`${DEVICES}*`, (key, value) => {
    const id = key.slice(DEVICES.length);
    if (value === undefined) devices.delete(id);
    else devices.set(id, value);
    render();
  });
  const offStatus = ctx.kv.watch('midi/*/status', (key, value) => {
    const machine = key.split('/')[1];
    if (value === undefined) statuses.delete(machine);
    else statuses.set(machine, value);
    renderNotice();
    render();
  });
  const offBackend = ctx.backend.onChange((_up, record) => {
    backend = record;
    renderNotice();
    render();
  });
  ctx.addDisposer(() => {
    offDevices();
    offStatus();
    offBackend?.();
  });
  renderNotice();
  render();
}
