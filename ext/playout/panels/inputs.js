/**
 * Playout Inputs panel: every shared live source (`playout/input/<i>`).
 *
 * Inputs are global, not per channel: a source is opened once and every layer that names it reads the same
 * graph. The table follows the records and the backend's read-only `status` / `tally` keys; a row is added from
 * the header menu by kind and removed with a press-and-hold. Clicking a row selects the input for the Inspector
 * (../selection.js), which edits its schema form; double-clicking the name or kind cell edits that writable field
 * in place. The red row bar is program tally, the green one preview. The panel keeps no mirror: the table renders
 * what the watch delivers.
 */
export const icon = 'sources'; // the panel menu reads this literal (core/src/manifest.rs discover_panels)
export const role = 'configure';
import { defaultsFor } from '@studio/schema-registry';
import { schemaFor } from '@studio/schemas';
import { extensionOutputs, extensionStatus, onExtensionsChange } from '@studio/extensions';
import { idFrom } from '@studio/keyexpr';
import { createTable } from '@studio/table';
import { playoutSelection } from '../selection.js';
import { fieldEdit } from '../fields.js';
import { missingFactories, PRODUCER_DRAFT, PRODUCER_TEMPLATES } from '../pipelines.js';
import { engineNotice, engineRecord } from '../engine-notice.js';
import { CONFIG_KEY, nodeOf, watchNode } from '../node.js';
import { isObj } from '@studio/util';

const INPUT_KEY = /^playout\/input\/([^\/]+)(?:\/(status|tally))?$/;
const INPUT_KINDS = ['color', 'text', 'srt', 'rtsp', 'uri', 'device', 'ndi', 'whip', 'decklink', 'custom'];

const CSS = `
.pi { position:relative; }
.pi-body { flex:1; min-height:0; display:flex; flex-direction:column; }
.pi.offline .pi-body { opacity:.65; }
.pi-name { min-width:0; overflow:hidden; text-overflow:ellipsis; white-space:nowrap; }
.pi-state { display:flex; flex-direction:column; justify-content:center; gap:1px; min-width:0; }
.pi-state-line { display:flex; align-items:center; gap:5px; min-width:0; }
.pi-state-text { min-width:0; overflow:hidden; text-overflow:ellipsis; white-space:nowrap; color:var(--text-dim); }
.pi-state.error .pi-state-text, .pi-state.lost .pi-state-text { color:var(--err-text); }
.pi-error { min-width:0; overflow:hidden; text-overflow:ellipsis; white-space:nowrap; font:10px/1.15 var(--mono); color:var(--err-text); }
.pi-tally { min-width:0; overflow:hidden; text-overflow:ellipsis; white-space:nowrap; font:600 10.5px/1.2 var(--mono); }
.pi-tally.pgm { color:var(--tally); }
.pi-tally.pvw { color:var(--ok); }
.pi-tally.none { color:var(--text-faint); }
`;

const listOf = (v) => (Array.isArray(v) ? v.filter((x) => typeof x === 'string' && x) : []);

/** An input's state in the panel's language ("Ready", not "Live": on air is the tally's word); an unknown state falls
 *  back to its token, not a locale key. */
function stateLabel(t, state) {
  if (state === 'live') return t('inputs.ready');
  const key = `state.${state}`;
  const text = t(key);
  return text === key ? String(state) : text;
}

export function mount(container, ctx) {
  const { clearSelection, isSelected, selectInput, selection } = playoutSelection(ctx); // the layout's selection
  const { h } = ctx.ui;
  const { t } = ctx;
  const records = new Map(); // input id → { value } (the record; status and tally are separate maps)
  const statuses = new Map(); // input id → `playout/input/<i>/status`
  const tallies = new Map(); // input id → `playout/input/<i>/tally`
  const devices = []; // `playout/@schema` catalog: the default capture device of a new device input
  const mediaChannels = new Map(); // media channel id → `channel/media/<id>` (the media input's link)
  let backendOnline = ctx.backend.online;

  const write = (key, value) => ctx.kv.write(key, value, { message: t('inputs.writeError') });
  const editField = (r, prop) => fieldEdit(ctx, { key: `playout/input/${r.id}`, record: r.record, prop, message: t('inputs.writeError') });

  // ── engine banner: the backend, then the engine's own records (the live agents' `ext/gst/<agent>`, `gst/<node>/status`) ──
  let engineStatus;
  /**
   * A kind whose optional runtime the node lacks (its `gst/<node>/status` field `elements`) says so in the add menu.
   * It can still be added: the record waits as `unavailable` until the plugin is installed or the node changes.
   */
  const runtimeMark = (side, kind) => {
    const missing = missingFactories(engineStatus, side, kind);
    if (!missing.length) return {};
    const node = nodeOf(ctx.kv.get(CONFIG_KEY));
    return { hint: t('runtime.missing', { node }), title: t('runtime.missingTitle', { node, factories: missing.join(', ') }) };
  };
  const bannerText = h('span', {});
  const banner = ctx.ui.Banner({ class: 'pi-banner', level: 'warn', hidden: true }, bannerText);
  function updateBanner() {
    const text = engineNotice(t, { online: backendOnline, ext: engineRecord(Object.values(extensionStatus('gst')?.agents ?? {})), status: engineStatus });
    bannerText.textContent = text;
    banner.hidden = !text;
  }

  // ── table ──
  const table = createTable({
    className: 'pi-tbl',
    label: t('panels.inputs'),
    empty: t('inputs.empty'),
    rowKey: (r) => r.id,
    rowVersion: (r) => r.id,
    rowSelected: (r) => isSelected(selection.get(), 'input', null, r.id),
    onRowClick: (r) => {
      if (!isSelected(selection.get(), 'input', null, r.id)) selectInput(r.id);
    },
    rowClass: (r) => {
      if (listOf(r.tally?.program).length) return 'is-live';
      return listOf(r.tally?.preview).length ? 'is-next' : '';
    },
    state: ctx.state,
    store: 'inputCols',
    columns: [
      {
        id: 'name',
        title: t('schemas.name'),
        width: 'minmax(120px, 1.2fr)',
        sortable: true,
        value: (r) => r.record?.name ?? r.id,
        cell: (r) =>
          h(
            'span',
            { class: 'pi-name', 'data-input-name': r.id, title: `${r.record?.name ?? r.id} · ${r.id}` },
            String(r.record?.name ?? r.id),
          ),
        version: (r) => r.record?.name ?? '',
        edit: (r) => editField(r, 'name'),
      },
      {
        id: 'kind',
        title: t('schemas.kind'),
        width: '92px',
        sortable: true,
        value: (r) => t(`kind.${r.record?.kind}`),
        cell: (r) => t(`kind.${r.record?.kind}`),
        version: (r) => r.record?.kind ?? '',
        edit: (r) => editField(r, 'kind'),
      },
      {
        id: 'status',
        title: t('schemas.state'),
        width: 'minmax(108px, .9fr)',
        sortable: true,
        value: (r) => r.status?.state ?? 'idle',
        cell: (r) => statusCell(r.status),
        version: (r) => JSON.stringify(r.status ?? null),
      },
      {
        id: 'tally',
        title: t('schemas.input.tally'),
        width: 'minmax(92px, .8fr)',
        sortable: false,
        value: (r) => [...listOf(r.tally?.program), ...listOf(r.tally?.preview)].join(' '),
        cell: (r) => tallyCell(r.tally),
        version: (r) => JSON.stringify(r.tally ?? null),
      },
    ],
    actions: {
      width: '32px',
      title: '',
      version: (r) => r.id,
      cell: (r) => [
        {
          icon: 'trash',
          title: t('inputs.remove'),
          danger: true,
          hold: true,
          onClick: () => removeInput(r.id),
        },
      ],
    },
  });

  const root = h('div', { class: 'pi sc-view' }, h('style', {}, CSS), banner, h('div', { class: 'pi-body' }, table.el));
  container.append(root);

  function statusCell(status) {
    const state = isObj(status) && typeof status.state === 'string' ? status.state : 'idle';
    const level = ctx.ui.healthLevel(state);
    const led = h('sc-led', { ...(level ? { state: level } : {}), ...(state === 'connecting' ? { pulse: '' } : {}) });
    const line = h('div', { class: 'pi-state-line' }, led, h('span', { class: 'pi-state-text' }, stateLabel(t, state)));
    const cell = h('div', { class: `pi-state ${state}`, title: isObj(status) && status.error ? String(status.error) : stateLabel(t, state) }, line);
    if (isObj(status) && status.error) cell.append(h('div', { class: 'pi-error', title: String(status.error) }, String(status.error)));
    return cell;
  }

  function tallyCell(tally) {
    const program = listOf(tally?.program);
    const preview = listOf(tally?.preview);
    if (program.length) return h('span', { class: 'pi-tally pgm', title: `${t('switcher.program')}: ${program.join(', ')}` }, `${t('switcher.pgm')} ${program.join(', ')}`);
    if (preview.length) return h('span', { class: 'pi-tally pvw', title: `${t('switcher.preview')}: ${preview.join(', ')}` }, `${t('switcher.pvw')} ${preview.join(', ')}`);
    return h('span', { class: 'pi-tally none', title: t('schemas.input.tally.description') }, '—');
  }

  /** The rows the table renders: records sorted by `order`, then name. Status and tally may lag a record. */
  function rows() {
    return [...records.entries()]
      .filter(([, entry]) => isObj(entry.value))
      .sort(([a, ra], [b, rb]) => {
        const order = (Number(ra.value.order) || 0) - (Number(rb.value.order) || 0);
        return order || String(ra.value.name ?? a).localeCompare(String(rb.value.name ?? b)) || a.localeCompare(b);
      })
      .map(([id, entry]) => ({ id, record: entry.value, status: statuses.get(id), tally: tallies.get(id) }));
  }
  let scheduled = false;
  function render() {
    scheduled = false;
    table.setRows(rows());
  }
  const schedule = () => {
    if (scheduled) return;
    scheduled = true;
    requestAnimationFrame(render);
  };

  function onKey(key, value) {
    const m = INPUT_KEY.exec(key);
    if (!m) return;
    const id = m[1];
    const prop = m[2] ?? null;
    if (!prop) {
      if (value === undefined) {
        records.delete(id);
        statuses.delete(id);
        tallies.delete(id);
        if (isSelected(selection.get(), 'input', null, id)) clearSelection();
      } else records.set(id, { value });
    } else if (prop === 'status') {
      if (value === undefined) statuses.delete(id);
      else statuses.set(id, value);
    } else if (prop === 'tally') {
      if (value === undefined) tallies.delete(id);
      else tallies.set(id, value);
    }
    schedule();
  }

  /** A fresh id from the name; the backend checks it again, but a duplicate never reaches it. */
  function nextId(name) {
    const taken = new Set(records.keys());
    const id = idFrom(name, taken, { max: 40, fallback: 'input' });
    return taken.has(id) ? null : id;
  }

  function defaultName(kind) {
    const label = t(`kind.${kind}`);
    const names = new Set([...records.values()].map((entry) => entry.value?.name).filter(Boolean));
    const nameOf = (n) => t('inputs.defaultName', { kind: label, n });
    let n = 1;
    while (names.has(nameOf(n))) n++;
    return nameOf(n);
  }

  const nextOrder = () => [...records.values()].reduce((max, entry) => Math.max(max, Number(entry.value?.order) + 1 || 0), 0);

  /** A name no input uses yet (the media channel's name, numbered when taken). */
  function uniqueName(base) {
    const names = new Set([...records.values()].map((entry) => entry.value?.name).filter(Boolean));
    let name = String(base || '').trim().slice(0, 80) || t('kind.media');
    for (let n = 2; names.has(name); n++) name = `${String(base || t('kind.media')).slice(0, 76)} ${n}`;
    return name;
  }

  /** The next free SRT port, so two listener defaults do not fight over the same socket. */
  function nextSrtPort() {
    const used = new Set();
    for (const { value } of records.values()) {
      const m = /^srt:\/\/[^/?#]*:(\d+)/i.exec(String(value?.uri ?? ''));
      if (m) used.add(Number(m[1]));
    }
    let port = 9000;
    while (used.has(port)) port++;
    return port;
  }

  /** Sensible, schema-valid defaults per kind. A listener is always on in the backend, so `always` stays out. */
  function kindDefaults(kind, name = '') {
    if (kind === 'color') return { color: '#ff0000' };
    if (kind === 'text') return { text: name, font: 'Sans Bold 72', align: 'center', color: '#ffffff' };
    if (kind === 'srt') return { uri: `srt://0.0.0.0:${nextSrtPort()}`, mode: 'listener' };
    if (kind === 'rtsp') return { uri: 'rtsp://127.0.0.1:8554/live' };
    if (kind === 'uri') return { uri: 'udp://0.0.0.0:5000' };
    // An NDI record needs a name or an address; the generated name is a starting point the operator edits.
    if (kind === 'ndi') return { ndiName: name };
    // A custom input is a gst-launch bin description the operator edits; start from the draft the pipeline
    // templates define (../pipelines.js), so the panel and the server builders share one value.
    if (kind === 'custom') {
      const { pipeline, has_video: hasVideo, has_audio: hasAudio } = PRODUCER_TEMPLATES.custom(PRODUCER_DRAFT);
      return { pipeline, hasVideo, hasAudio };
    }
    return {};
  }

  function addInput(kind) {
    const name = defaultName(kind);
    const id = nextId(name);
    if (!id) return void ctx.toast(t('inputs.duplicate'), 'warn');
    const key = `playout/input/${id}`;
    const hit = schemaFor(key);
    const base = hit ? (defaultsFor(hit.schema, hit.root) ?? {}) : { audio: { gain: 0, delay: 0 } };
    const record = { ...base, name, order: nextOrder(), kind, ...kindDefaults(kind, name) };
    if (kind === 'device' && devices.length) {
      record.device = devices[0].id;
      const modes = Array.isArray(devices[0].modes) ? devices[0].modes : [];
      const wide = modes.find((m) => {
        const p = /^(\d+)x(\d+)/.exec(m);
        return p && Math.abs(Number(p[1]) / Number(p[2]) - 16 / 9) < 0.02;
      });
      if (wide) record.deviceMode = wide;
    }
    write(key, record).then((ok) => ok && selectInput(id));
  }

  const outputLabel = (o) => (o.detail ? `${o.title} · ${o.detail}` : o.title);

  /** An input that follows a media channel: the channel's file, playhead, pause and loop (a still holds at EOS). */
  function addMediaInput(channel) {
    const label = String(mediaChannels.get(channel)?.name || channel);
    const name = uniqueName(label);
    const id = nextId(name);
    if (!id) return void ctx.toast(t('inputs.duplicate'), 'warn');
    const key = `playout/input/${id}`;
    const hit = schemaFor(key);
    const base = hit ? (defaultsFor(hit.schema, hit.root) ?? {}) : { audio: { gain: 0, delay: 0 } };
    const record = { ...base, name, order: nextOrder(), kind: 'media', channel };
    write(key, record).then((ok) => ok && selectInput(id));
  }

  /** The media channels the Add menu offers: the input follows the selected channel's live record. */
  function mediaItems() {
    const list = [...mediaChannels.entries()].sort(
      ([a, ra], [b, rb]) => (Number(ra?.order) || 0) - (Number(rb?.order) || 0) || String(ra?.name || a).localeCompare(String(rb?.name || b)) || a.localeCompare(b),
    );
    return [
      { group: t('inputs.fromMedia') },
      ...(list.length
        ? list.map(([id, rec]) => ({ icon: 'media', label: String(rec?.name || id), title: `media/${id}/live`, onClick: () => addMediaInput(id) }))
        : [{ label: t('inputs.noMediaChannels'), disabled: true }]),
    ];
  }

  /** An input that opens an extension's output page (an OGraf renderer, a multiview page, …) in the engine browser. */
  function addPageInput(output) {
    const name = outputLabel(output).slice(0, 80);
    const id = nextId(name);
    if (!id) return void ctx.toast(t('inputs.duplicate'), 'warn');
    const key = `playout/input/${id}`;
    const hit = schemaFor(key);
    const base = hit ? (defaultsFor(hit.schema, hit.root) ?? {}) : { audio: { gain: 0, delay: 0 } };
    const record = { ...base, name, order: nextOrder(), kind: 'page', pageUrl: output.url };
    // A channel output names the size its page is laid out for; open the browser at that viewport.
    const channel = output.channel ? ctx.kv.get(`channel/${output.extension}/${output.channel}`) : null;
    if (isObj(channel)) {
      if (Number.isInteger(channel.width)) record.width = channel.width;
      if (Number.isInteger(channel.height)) record.height = channel.height;
      if (Number.isFinite(channel.frameRate)) record.frameRate = channel.frameRate;
    }
    write(key, record).then((ok) => ok && selectInput(id));
  }

  /** The output pages of the other enabled extensions, grouped by extension (playout's own view pages would loop). */
  function outputItems() {
    const groups = new Map();
    for (const o of extensionOutputs()) {
      if (o.extension === 'playout') continue;
      if (!groups.has(o.group)) groups.set(o.group, []);
      groups.get(o.group).push(o);
    }
    if (!groups.size) return [];
    return [
      { group: t('inputs.fromOutput') },
      ...[...groups].flatMap(([group, list]) => [
        { group },
        ...list.map((o) => ({ icon: 'web', label: outputLabel(o), title: o.url, onClick: () => addPageInput(o) })),
      ]),
    ];
  }

  function removeInput(id) {
    ctx.kv.write(`playout/input/${id}`, undefined, { message: t('inputs.deleteError') });
  }

  // ── header: utilities last (an input is global, so there is no channel picker) ──
  ctx.header.addSpacer();
  ctx.header.addMenu({
    icon: 'plus',
    title: t('inputs.add'),
    items: () => [
      { group: t('inputs.add') },
      ...INPUT_KINDS.map((kind) => ({ icon: kind === 'color' ? 'square' : kind === 'text' ? 'labels' : 'plus', label: t(`kind.${kind}`), ...runtimeMark('input', kind), onClick: () => addInput(kind) })),
      ...mediaItems(),
      ...outputItems(),
    ],
  });

  // Watches: every input record and its read-only records; `ext/gst/<agent>` and the node's status are the notice above the table.
  ctx.kv.watch('playout/input/**', onKey);
  ctx.addDisposer(onExtensionsChange((id, change) => id === 'gst' && change.status && updateBanner()));
  watchNode(ctx.kv, 'status', (value) => {
    engineStatus = value;
    updateBanner();
  });
  // The media channels the Add menu can link an input to (the Media extension's `channel/media/<id>` records).
  ctx.kv.watch('channel/media/*', (key, value) => {
    const m = /^channel\/media\/([^\/]+)$/.exec(key);
    if (!m) return;
    if (value === undefined) mediaChannels.delete(m[1]);
    else mediaChannels.set(m[1], value);
  });
  const offSelection = selection.on(schedule);
  ctx.backend.onChange((up) => {
    backendOnline = up;
    root.classList.toggle('offline', !up);
    updateBanner();
  });
  // The capture device picker is the backend's catalog, not a list hard-coded here.
  ctx.bus
    .request('playout/@schema', {}, { timeout: 2000 })
    .then((reply) => {
      if (!Array.isArray(reply?.devices)) return;
      devices.splice(0, devices.length, ...reply.devices.filter((d) => isObj(d) && typeof d.id === 'string' && d.id));
    })
    .catch(() => {});

  render();
  // The ctx releases the watches; selection belongs to the Inspector, writable table cells edit in place.
  return () => offSelection();
}
