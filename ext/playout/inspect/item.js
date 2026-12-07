/**
 * The Inspector's playout editor (`"contributes": { "shell.inspector": … }`): the item selected in Inputs,
 * Channels, Outputs, Layers or Audio of the same layout, mounted by the shell's Inspector.
 *
 * Selection is shared by the playout panels (../selection.js): an input, a channel's record, one output of a
 * channel, a layer or a channel's master. A layer picked in Layers or Audio is the same item, so its picture and
 * sound are edited in one place. Every editor is the manifest's record schema (public/schema-form.js), merged
 * into the record now in KV at write time and debounced per key, so an operator edits the selected item in one
 * place and a station that connects later converges on the same KV state. The panel owns no state beyond its
 * pending edits: it watches the selected keys, and a selection change replaces the editors at once.
 */
import { applyAtPath, deref, emptyValue, pathKey } from '@studio/schema-registry';
import { createParamLinks } from '@studio/param-links';
import { fieldRow, recordForm, schemaEditor } from '@studio/schema-form';
import { schemaFor } from '@studio/schemas';
import { parseMeterFrame } from '../audio.js';
import { playoutSelection } from '../selection.js';

/** The layer records the Inspector edits, picture first and sound second (the selecting panel flips the order). */
const LAYER_RECORDS = ['transform', 'transition', 'gate', 'comp', 'eq'];
const AUDIO_RECORDS = ['gate', 'comp', 'eq'];

const CSS = `
.px { --field-label: clamp(64px, 34%, 138px); }
.px-head { flex:none; display:flex; align-items:center; gap:6px; padding:4px 6px; min-height:28px;
  border-bottom:1px solid var(--border); min-width:0; }
.px-head[hidden] { display:none; }
.px-kind { flex:none; padding:3px 5px; background:var(--bg-deep); color:var(--text-faint);
  font:700 9px/1 var(--sans); letter-spacing:.08em; text-transform:uppercase; white-space:nowrap; }
.px-name { min-width:0; font:700 12px/1.2 var(--sans); overflow:hidden; text-overflow:ellipsis; white-space:nowrap; }
.px-sub { flex:none; margin-left:auto; max-width:55%; overflow:hidden; text-overflow:ellipsis; white-space:nowrap;
  font:10.5px/1.2 var(--mono); color:var(--text-faint); }
.px-sub.live { color:var(--tally); font-weight:700; }
.px-sub.preview { color:var(--ok); font-weight:700; }
.px-sub.error { color:var(--err-text); }
`;

const isObj = (v) => v != null && typeof v === 'object' && !Array.isArray(v);

/** A status state in the panel's language; an unknown state falls back to its token, not a locale key. */
function stateLabel(t, state) {
  const key = `state.${state}`;
  const text = t(key);
  return text === key ? String(state) : text;
}

export function mount(container, ctx) {
  const { clearSelection, selection } = playoutSelection(ctx); // the layout's selection
  const { h } = ctx.ui;
  const { t } = ctx;
  let sel = selection.get();
  let devices = [];
  const mediaChannels = new Map(); // media channel id → record (the media input's `channel` picker)
  const records = new Map(); // key → value (the selected item's records and its channel)
  const editors = new Map(); // key → { set(value) } (one schema form or the label field)
  const pending = new Map(); // key → { value, edits } (a debounced form write)
  let offs = [];
  let disposed = false;
  // Links and Logic functions of the fields (one watch of the functions, made on first use).
  let links = null;
  const paramLinks = () => (links ??= createParamLinks(ctx, { t, onError: (err) => ctx.toast?.(err.message, 'err') }));
  const copyText = async (text) => {
    try {
      await navigator.clipboard.writeText(text);
      ctx.toast?.(t('link.copied', { text }), 'info');
    } catch {
      ctx.toast?.(text, 'info'); // no clipboard (insecure context): at least show it
    }
  };

  const headKind = h('span', { class: 'px-kind' });
  const headName = h('span', { class: 'px-name' });
  const headSub = h('span', { class: 'px-sub' });
  const head = h('div', { class: 'px-head' }, headKind, headName, headSub);
  const body = h('div', { class: 'sc-scroll px-scroll' });
  const root = h('div', { class: 'px sc-view' }, h('style', {}, CSS), head, body);
  container.append(root);

  // The media channels a media input can follow; a change rebuilds an open input form unless the operator is typing.
  const offMedia = ctx.kv.watch('channel/media/*', (key, value) => {
    const m = /^channel\/media\/([^\/]+)$/.exec(key);
    if (!m) return;
    if (value === undefined) mediaChannels.delete(m[1]);
    else mediaChannels.set(m[1], value);
    if (!disposed && selection.get().kind === 'input' && !body.contains(document.activeElement)) renderSelection();
  });

  // The hub machine's monitors as the engine counts them (`gst/status` field `display.screens`, left to right): a screen
  // output's display picker. A changed list rebuilds an open screen output form unless the operator is typing.
  let screens = [];
  let screensSig = '[]';
  const offDisplays = ctx.kv.watch('gst/status', (_key, value) => {
    const list = isObj(value?.display) && Array.isArray(value.display.screens) ? value.display.screens.filter(isObj) : [];
    const sig = JSON.stringify(list.map((s) => [s.name, s.x, s.y, s.width, s.height, s.primary]));
    if (sig === screensSig) return;
    screens = list;
    screensSig = sig;
    const cur = selection.get();
    const record = cur.kind === 'output' ? ctx.kv.get(`playout/${cur.channel}/output/${cur.id}`) : null;
    if (!disposed && isObj(record) && record.kind === 'screen' && !body.contains(document.activeElement)) renderSelection();
  });

  const write = (key, value, opts = {}) => ctx.kv.write(key, value, { message: t('inspector.writeError'), ...opts });

  /** A form's pending value as a write: its edited fields merged into the record now in KV, if any. */
  const mergedValue = (key, entry) => {
    const latest = ctx.kv.get(key);
    let out = isObj(latest) ? structuredClone(latest) : structuredClone(entry.value);
    for (const edit of entry.edits.values()) out = applyAtPath(out, edit.segments, edit.next);
    return out;
  };
  const flushPending = () => {
    for (const [key, entry] of pending) {
      if (entry.value === undefined) continue;
      if (entry.scalar) write(key, entry.value, { latest: true });
      else write(key, mergedValue(key, entry));
    }
    pending.clear();
  };
  const sanitize = (s) => String(s).replace(/[^a-z0-9_-]+/gi, '-');

  const channelName = () => {
    const rec = records.get(`channel/playout/${sel.channel}`);
    return isObj(rec) && rec.name ? String(rec.name) : sel.channel ?? '';
  };

  function updateHead() {
    head.hidden = !sel.kind;
    headSub.className = 'px-sub';
    headSub.replaceChildren();
    if (!sel.kind) return;
    let kind = '';
    let name = '';
    let sub = '';
    if (sel.kind === 'channel') {
      const rec = records.get(`channel/playout/${sel.channel}`);
      kind = t('schemas.channel');
      name = String(rec?.name ?? sel.channel ?? '');
      const format = [];
      if (Number.isInteger(rec?.width) && Number.isInteger(rec?.height)) format.push(`${rec.width}×${rec.height}`);
      if (Number.isFinite(rec?.frameRate)) format.push(`${rec.frameRate} fps`);
      if (Number.isFinite(rec?.sampleRate)) format.push(`${rec.sampleRate / 1000} kHz`);
      if (Number.isInteger(rec?.audioChannels)) format.push(`${rec.audioChannels} ch`);
      sub = format.join(' · ');
    } else if (sel.kind === 'input') {
      const key = `playout/input/${sel.id}`;
      const rec = records.get(key);
      const status = records.get(`${key}/status`);
      const tally = records.get(`${key}/tally`);
      kind = t('schemas.input');
      name = String(rec?.name ?? sel.id ?? '');
      const state = isObj(status) && typeof status.state === 'string' ? status.state : null;
      const tallyNow = tallyOf(tally);
      sub = [isObj(rec) && rec.kind ? t(`kind.${rec.kind}`) : null, state ? stateLabel(t, state) : null, tallyNow.text].filter(Boolean).join(' · ');
      if (state === 'error' || state === 'lost') headSub.classList.add('error');
      else if (tallyNow.level) headSub.classList.add(tallyNow.level);
    } else if (sel.kind === 'output') {
      const key = `playout/${sel.channel}/output/${sel.id}`;
      const rec = records.get(key);
      const status = records.get(`${key}/status`);
      const on = records.get(`${key}/on`) === true;
      kind = t('schemas.output');
      name = String(rec?.name ?? sel.id ?? '');
      const state = isObj(status) && typeof status.state === 'string' ? status.state : on ? 'starting' : 'idle';
      const kbps = Number(status?.kbps);
      sub = [channelName(), isObj(rec) && rec.kind ? t(`kind.${rec.kind}`) : null, stateLabel(t, state), on ? t('outputs.on') : null].filter(Boolean).join(' · ');
      if (Number.isFinite(kbps)) sub += ` · ${t('outputs.kbps', { kbps: Math.round(kbps) })}`;
      if (state === 'error' || state === 'unavailable') headSub.classList.add('error');
      else if (state === 'live') headSub.classList.add('live');
    } else if (sel.kind === 'layer') {
      kind = `${t('inspector.layer')} ${sel.id}`;
      const label = records.get(`playout/${sel.channel}/layer/${sel.id}/label`);
      name = typeof label === 'string' ? label.trim() : '';
      sub = channelName();
    } else if (sel.kind === 'master') {
      kind = t('audio.master');
      name = channelName();
      const db = records.get(`playout/${sel.channel}/master`);
      sub = Number.isFinite(Number(db)) ? `${Number(db) > 0 ? '+' : ''}${Number(db).toFixed(1)} dB` : '';
    }
    headKind.textContent = kind;
    headName.textContent = name;
    if (sub) headSub.textContent = sub;
  }

  /** The PGM/PVW halves of `playout/input/<i>/tally` in the panel's short labels, with the live colour. */
  function tallyOf(tally) {
    if (!isObj(tally)) return { text: '', level: null };
    const program = Array.isArray(tally.program) ? tally.program.filter(Boolean) : [];
    const preview = Array.isArray(tally.preview) ? tally.preview.filter(Boolean) : [];
    if (program.length) return { text: `${t('switcher.pgm')} ${program.join(', ')}`, level: 'live' };
    if (preview.length) return { text: `${t('switcher.pvw')} ${preview.join(', ')}`, level: 'preview' };
    return { text: '', level: null };
  }

  /** Follow one KV key: its value feeds the matching editor and the head's readout. */
  function watch(key, { set = true, clear = false } = {}) {
    offs.push(
      ctx.kv.watch(key, (_key, value) => {
        if (clear && value === undefined) {
          pending.clear(); // the item is gone: never recreate it from a debounced edit
          return clearSelection();
        }
        records.set(key, value);
        if (set && value !== undefined && !pending.has(key)) editors.get(key)?.set(value);
        updateHead();
      }),
    );
  }

  /** Follow every key of one record prefix (a layer's parameters, its live record included). */
  function watchPrefix(prefix) {
    offs.push(
      ctx.kv.watch(`${prefix}/**`, (key, value) => {
        records.set(key, value);
        if (value !== undefined && !pending.has(key)) editors.get(key)?.set(value);
        updateHead();
      }),
    );
  }

  /**
   * The live level of one layer of a channel (or 'master'), as recordForm's `level`: a subscribe function fed the
   * louder of the two peaks in dBFS from `playout/<c>/meter` (25 Hz). The frame holds the layers of
   * `playout/<c>/live/layers` in ascending order, then the master; a frame whose size does not fit that list is
   * skipped. The level is taken after the layer's processing and fader: the engine has no pre-processing meter.
   * Released with the selection.
   */
  function levelSource(channel, which) {
    const listeners = new Set();
    let layers = [];
    const offLive = ctx.kv.watch(`playout/${channel}/live`, (_key, v) => {
      layers = Array.isArray(v?.layers) ? v.layers.filter(Number.isInteger).sort((x, y) => x - y) : [];
    });
    const offMeter = ctx.bus.subscribe(`playout/${channel}/meter`, (frame) => {
      if (!listeners.size) return;
      const m = parseMeterFrame(frame);
      if (!m) return;
      let at = null;
      if (which === 'master') at = m[m.length - 1];
      else if (m.length - 1 === layers.length) at = m[layers.indexOf(which)] ?? null;
      else return;
      const db = at ? Math.max(at.peakL, at.peakR) : -Infinity;
      for (const cb of listeners) cb(db);
    });
    offs.push(() => {
      offLive?.();
      offMeter?.();
      listeners.clear();
    });
    return (cb) => {
      listeners.add(cb);
      return () => listeners.delete(cb);
    };
  }

  /** One section with a schema form over one record key; edits merge into the latest record. */
  function recordSection(key, title, { transform = null, level = null } = {}) {
    const sec = ctx.ui.Section({ title: title || undefined, 'data-inspector-record': key, ...(title ? { 'aria-label': title } : {}) });
    const hit = schemaFor(key);
    if (!hit) {
      sec.append(ctx.ui.Empty(t('inspector.noSchema')));
      body.append(sec);
      return;
    }
    const resolved = deref(hit.schema, hit.root);
    let formSchema = { ...resolved, $defs: hit.root.$defs };
    if (transform) formSchema = transform(formSchema) ?? formSchema;
    // The section heading names the record; drop the schema's own root title so the form does not render a
    // second label around every field.
    delete formSchema.titleKey;
    delete formSchema.title;
    delete formSchema.descriptionKey;
    delete formSchema.description;
    let value = ctx.kv.get(key);
    value = isObj(value) ? structuredClone(value) : emptyValue(formSchema, formSchema);
    const commit = ctx.ui.debounce(() => {
      const entry = pending.get(key);
      if (!entry) return;
      pending.delete(key);
      write(key, mergedValue(key, entry));
    }, 180);
    const form = recordForm(formSchema, value, {
      root: formSchema,
      t,
      idPrefix: `px-${sanitize(ctx.instanceId)}-${sanitize(key)}`,
      level, // thresholds marked x-ui.meter show the layer's live level
      // Every field can follow another value or be driven by a Logic function (public/param-links.js).
      // A record nobody has written yet is written as shown (its defaults) before a link writes into it.
      link: (segments) => paramLinks().bag(`${key}#${segments.join('.')}`, { ensure: () => (ctx.kv.get(key) === undefined ? write(key, value) : null) }),
      copy: (text) => copyText(text),
      onChange: (segments, next) => {
        value = applyAtPath(value, segments, next);
        const entry = pending.get(key) ?? { value, edits: new Map() };
        entry.value = value;
        entry.edits.set(pathKey(segments), { segments, next });
        pending.set(key, entry);
        commit();
      },
    });
    sec.append(form.el);
    body.append(sec);
    editors.set(key, {
      set(next) {
        value = next;
        form.set(next);
      },
    });
  }

  /** The layer's label: a plain string field, written latest-wins while typing. */
  function labelSection(key) {
    const hit = schemaFor(key);
    const sec = ctx.ui.Section({ 'data-inspector-record': key });
    if (!hit) {
      sec.append(ctx.ui.Empty(t('inspector.noSchema')));
      body.append(sec);
      return;
    }
    let value = ctx.kv.get(key);
    value = typeof value === 'string' ? value : '';
    const commit = ctx.ui.debounce(() => {
      const entry = pending.get(key);
      if (!entry?.scalar) return;
      pending.delete(key);
      write(key, entry.value, { latest: true });
    }, 180);
    const p = deref(hit.schema, hit.root);
    const ed = schemaEditor('label', p, value, {
      idPrefix: `px-${sanitize(ctx.instanceId)}-${sanitize(key)}`,
      t,
      onChange: (_k, next) => {
        value = next;
        pending.set(key, { value, scalar: true });
        commit();
      },
    });
    sec.append(fieldRow('label', p, ed, { t }).el);
    body.append(sec);
    editors.set(key, {
      set(next) {
        value = typeof next === 'string' ? next : '';
        ed.set(value);
      },
    });
  }

  /** The input's record form: the backend's capture-device catalog becomes the device field's enum when known. */
  function inputSection(key) {
    recordSection(key, t('inputs.details'), {
      transform(formSchema) {
        const record = ctx.kv.get(key);
        const properties = { ...formSchema.properties };
        let changed = false;
        if (devices.length && isObj(properties.device)) {
          const device = devices.find((d) => d.id === record?.device);
          // The selected device's modes first; the rest stay available when the device field changes.
          const modes = [...new Set([...(device?.modes ?? []), ...devices.flatMap((d) => d.modes ?? [])])];
          if (record?.deviceMode && !modes.includes(record.deviceMode)) modes.unshift(record.deviceMode);
          properties.device = {
            ...properties.device,
            enum: devices.map((d) => d.id),
            gddOptions: { labels: Object.fromEntries(devices.map((d) => [d.id, String(d.name || d.id)])) },
          };
          if (modes.length) properties.deviceMode = { ...properties.deviceMode, enum: modes };
          changed = true;
        }
        // The media channels a media input can follow; the picker lists the channel records the Media extension
        // owns. It is built from the catalog and the `channel/media/*` watch, not from the record, so it exists
        // before the record's first watch delivery.
        if (isObj(properties.channel)) {
          const list = [...mediaChannels.entries()].sort(
            ([a, ra], [b, rb]) => (Number(ra?.order) || 0) - (Number(rb?.order) || 0) || String(ra?.name || a).localeCompare(String(rb?.name || b)) || a.localeCompare(b),
          );
          const ids = list.map(([id]) => id);
          if (typeof record?.channel === 'string' && record.channel && !ids.includes(record.channel)) ids.unshift(record.channel);
          const labels = Object.fromEntries(list.map(([id, rec]) => [id, String(rec?.name || id)]));
          if (typeof record?.channel === 'string' && record.channel && !labels[record.channel]) labels[record.channel] = `${record.channel} (${t('inputs.missingChannel')})`;
          if (ids.length) {
            properties.channel = { ...properties.channel, enum: ids, gddOptions: { labels } };
            changed = true;
          }
        }
        return changed ? { ...formSchema, properties } : formSchema;
      },
    });
  }

  /**
   * The output's record form. A screen output shows only its own fields (name, kind, display, window mode and
   * size, sound), with the display as a picker over the engine's monitors; every other kind hides them.
   * Switching the kind to or from `screen` rebuilds the form.
   */
  const SCREEN_FIELDS = ['name', 'kind', 'display', 'screenMode', 'width', 'height', 'sound'];
  const isScreenKind = (record) => isObj(record) && record.kind === 'screen';
  function outputSection(key) {
    const screen = isScreenKind(ctx.kv.get(key));
    offs.push(
      ctx.kv.watch(key, (_key, value) => {
        if (value === undefined || isScreenKind(value) === screen) return;
        setTimeout(() => {
          if (!disposed && selection.get().kind === 'output' && isScreenKind(ctx.kv.get(key)) !== screen) renderSelection();
        }, 0);
      }),
    );
    recordSection(key, t('outputs.details'), {
      transform(formSchema) {
        const properties = {};
        for (const [name, p] of Object.entries(formSchema.properties ?? {})) {
          if (screen ? SCREEN_FIELDS.includes(name) : !SCREEN_FIELDS.slice(2).includes(name)) properties[name] = p;
        }
        if (screen && isObj(properties.display)) {
          const current = ctx.kv.get(key)?.display;
          const values = screens.map((_s, i) => i);
          const labels = Object.fromEntries(
            screens.map((s, i) => [i, `${i + 1}: ${s.name || t('schemas.output.display')} · ${s.width}×${s.height}${s.primary ? ` (${t('outputs.screen.primary')})` : ''}`]),
          );
          if (Number.isInteger(current) && !values.includes(current)) {
            values.push(current);
            labels[current] = String(current + 1);
          }
          if (values.length) properties.display = { ...properties.display, enum: values, gddOptions: { labels } };
        }
        const required = screen ? ['name', 'kind'] : formSchema.required;
        return { ...formSchema, properties, ...(required ? { required } : {}) };
      },
    });
  }

  function renderSelection() {
    flushPending();
    for (const off of offs.splice(0)) off();
    records.clear();
    editors.clear();
    pending.clear();
    sel = selection.get();
    body.replaceChildren();
    updateHead();
    if (!sel.kind) {
      body.append(ctx.ui.Empty(t('inspector.none'), t('inspector.noneHint')));
      return;
    }
    if (sel.kind === 'channel') {
      const key = `channel/playout/${sel.channel}`;
      if (!sel.channel) return;
      watch(key, { clear: true });
      recordSection(key, t('schemas.channel'));
      return;
    }
    if (sel.kind === 'input') {
      const key = `playout/input/${sel.id}`;
      watch(key, { clear: true });
      watch(`${key}/status`, { set: false });
      watch(`${key}/tally`, { set: false });
      inputSection(key);
      return;
    }
    // Outputs, layers and the master belong to a channel: its name is part of the head's readout. A removed
    // channel takes its selection with it (there is nothing left to edit).
    watch(`channel/playout/${sel.channel}`, { set: false, clear: true });
    if (sel.kind === 'output') {
      const key = `playout/${sel.channel}/output/${sel.id}`;
      watch(key, { clear: true });
      watch(`${key}/on`, { set: false });
      watch(`${key}/status`, { set: false });
      outputSection(key);
    } else if (sel.kind === 'layer') {
      if (!Number.isInteger(sel.id) || sel.id < 1) return;
      const prefix = `playout/${sel.channel}/layer/${sel.id}`;
      watchPrefix(prefix);
      labelSection(`${prefix}/label`);
      // A layer picked in Audio opens on its sound first; the same layer picked in Layers opens on its picture.
      const order = sel.focus === 'audio' ? [...AUDIO_RECORDS, ...LAYER_RECORDS.filter((p) => !AUDIO_RECORDS.includes(p))] : LAYER_RECORDS;
      const level = levelSource(sel.channel, sel.id);
      for (const prop of order) recordSection(`${prefix}/${prop}`, t(`schemas.layer.${prop}`), { level });
    } else if (sel.kind === 'master') {
      watch(`playout/${sel.channel}/master`, { set: false });
      watch(`playout/${sel.channel}/masterProcessor`);
      recordSection(`playout/${sel.channel}/masterProcessor`, t('schemas.masterProcessor'));
    }
    updateHead();
  }

  // The capture devices are the backend's catalog; a form already open when they arrive is rebuilt only if the
  // operator is not typing in it (a rebuild would drop focus).
  ctx.bus
    .request('playout/schema', {}, { timeout: 2000 })
    .then((reply) => {
      if (disposed) return;
      if (Array.isArray(reply?.devices)) devices = reply.devices.filter((d) => isObj(d) && typeof d.id === 'string' && d.id);
      if (Array.isArray(reply?.media)) {
        for (const m of reply.media) if (isObj(m) && typeof m.id === 'string' && m.id && !mediaChannels.has(m.id)) mediaChannels.set(m.id, { name: m.name });
      }
      if (selection.get().kind === 'input' && !body.contains(document.activeElement)) renderSelection();
    })
    .catch(() => {});

  const offSelection = selection.on(() => renderSelection());
  renderSelection();
  // The returned cleanup runs before the ctx disposes the scoped bus: release the selection and watches, and
  // write the last debounced edit while the scope is still alive.
  return () => {
    disposed = true;
    offSelection();
    offMedia();
    offDisplays();
    for (const off of offs.splice(0)) off();
    links?.dispose();
    flushPending();
  };
}
