/**
 * The Inspector's editor of an OGraf source (`"contributes": { "shell.inspector": … }`, kind `ograf.source`): the
 * source selected in Sources or the Compositor of the same layout, mounted by the shell's Inspector.
 *
 *  - Header: play, stop, presets, then one button per custom action from the graphic's manifest.
 *  - Graphic: what the manifest declares for operating a source (@studio/live-controls: shown or hidden, its label, the steps),
 *    and its layer number.
 *  - Data: a form generated from the manifest schema (OGraf GDD types, plus SPX `v_procue` field types and
 *    plain JSON-schema types as fallbacks). Edits are applied live (updateAction). The field rows and the
 *    live-link chrome are the shared inspector kit (public/schema-form.js): the label (whose title carries the
 *    full schema text), the ⇠ badge naming the KV key that feeds a linked field (its manual control locked),
 *    and the ⌁ address menu per field.
 *  - Every field has its parameter key (ograf/<renderer>/<source>/data/<field>): anything writing a plain
 *    value there updates the field. "⇠" links a field to a KV key (ograf/<r>/<s>/link/<field> =
 *    "<key>#<path>"): the menu suggests the values read-only records declare (`x-ui.link`) and takes any
 *    other key. A `$visible` link (written to its KV key; no control here) plays and stops the source with a
 *    value's truthiness (`x-ui.link: "visible"`, e.g. lyrics/live#visible).
 *  - Transform: position, size, rotation, opacity and crop (the Compositor edits the same values).
 */
import { liveControls } from '@studio/live-controls';
import { createParamLinks } from '@studio/param-links';
import { createFilePicker, fieldRow, linkActionButton, pairEditor, paramSlider, recordForm, schemaEditor, suggestFrom } from '@studio/schema-form';
import { applyAtPath, emptyValue, validate } from '@studio/schema-registry';
import { copy, fieldAddress, ograf, sourcesOf } from './common.js';

export function mount(el, ctx) {
  const { van, t } = ctx;
  const { div, span, button, input, details, summary } = van.tags;
  const O = ograf(ctx);
  const selection = O.selection; // the layout's selection (kind ograf.source)
  /** Folder menu: files in the ograf media folder, plus upload. */
  const fileMenu = createFilePicker(ctx.files, { uploadLabel: t('inspector.upload'), groupLabel: t('inspector.media'), onError: O.fail });
  // A field that names its owner's search (`x-ui.suggest`) autocompletes from it.
  const suggest = suggestFrom((key, data) => ctx.bus.request(key, data), { kv: ctx.kv, labels: { none: t('common.noMatches'), down: t('common.backendDown') } });

  let state = null;
  let layer = null;
  let g = null; // full graphic info of the selected source
  let formKey = '';
  const body = div({ class: 'sc-scroll' });
  const editors = new Map(); // field key → { set(value) }
  let timeRow = null;
  let live = null; // the source's live controls: what the manifest declares for it
  const pending = {};
  const flush = ctx.ui.debounce(() => {
    if (!layer) return;
    const data = { ...pending };
    for (const k of Object.keys(pending)) delete pending[k];
    O.setData(state.id, layer.key, data); // one parameter key per field
  }, 180);
  const setField = (key, value) => {
    pending[key] = value;
    flush();
  };
  /** Selector for the backend: source key first, layer number and instance for the standard API. */
  const selOf = (l) => ({ graphicInstanceId: l.instanceId, key: l.key, layer: l.layer });

  // ── field editors: the shared schema form (public/schema-form.js) ──
  const Editor = (key, p, value) =>
    schemaEditor(key, p ?? {}, value, {
      onChange: setField,
      idPrefix: `og-${ctx.instanceId}`,
      filePicker: fileMenu,
      suggest,
      browseTitle: t('inspector.pickFile'),
      placeholder: '/files/ograf/media/…',
      t,
    });

  /**
   * A custom action with a payload schema opens an inline form in the panel body (no dialog): the record
   * starts from the schema defaults, is edited there, and Run sends it. Actions without parameters run at once.
   */
  let actionForm = null;
  function openActionForm(action) {
    const target = layer;
    if (!target) return;
    const schema = action.schema;
    const hasFields = schema && typeof schema === 'object' && Object.keys(schema.properties ?? {}).length > 0;
    if (!hasFields) return O.run('custom', { ...selOf(target), actionId: action.id, payload: {} });
    actionForm?.remove();
    let payload = emptyValue(schema);
    const form = recordForm(schema, payload, {
      t,
      idPrefix: `og-act-${ctx.instanceId}-${action.id}`,
      filePicker: fileMenu,
      browseTitle: t('inspector.pickFile'),
      placeholder: '/files/ograf/media/…',
      onChange: (path, value) => {
        payload = applyAtPath(payload, path, value);
      },
    });
    const run = button(
      {
        type: 'button',
        class: 'sc-btn sc-btn-primary sc-btn-xs',
        onclick: () => {
          const errors = validate(payload, schema);
          if (errors.length) return form.showErrors(errors);
          O.run('custom', { ...selOf(target), actionId: action.id, payload });
          close();
        },
      },
      t('inspector.run'),
    );
    const close = () => {
      actionForm?.remove();
      actionForm = null;
    };
    actionForm = ctx.ui.Section(
      { title: action.name ?? action.id, actions: div({ class: 'og-form-acts' }, button({ type: 'button', class: 'sc-btn sc-btn-xs', onclick: close }, t('inspector.cancel')), run) },
      action.description ? div({ class: 'sc-hint' }, action.description) : null,
      form.el,
    );
    body.prepend(actionForm);
    actionForm.scrollIntoView?.({ block: 'nearest' });
    run.focus();
  }

  /** The field's link string ("<key>#<path>"), or null. */
  const linkOf = (field) => (state && layer ? O.linkOf(state, layer.key, field) : null);
  const setLink = (field, link) => O.link(state.id, layer.key, field, link);
  // Logic functions that write a field's parameter key (public/param-links.js), shown beside the source link.
  const fns = createParamLinks(ctx, { targets: () => O.presenters(), t, onError: O.fail });
  /**
   * The live-link bag the field rows and the link buttons share (public/schema-form.js linkMenuItems): the
   * source link is OGraf's own (the backend applies it); functions come from Logic over the parameter key.
   */
  const linkFor = (field) => {
    const fn = state && layer ? fns.bag(fieldAddress(state.id, layer.key, field)) : null;
    return {
      get: () => linkOf(field),
      set: (l) => setLink(field, l),
      targets: () => O.presenters(),
      t,
      validate: (s) => !!O.parseLink(s),
      onError: O.fail,
      ...(fn ? { drivers: fn.drivers, createFunction: fn.createFunction, openFunction: fn.openFunction, subscribe: fn.subscribe } : {}),
    };
  };

  let actionButtons = [];
  /** One header button per custom action, so frequent actions are never buried in a menu. */
  function renderActionButtons() {
    for (const h of actionButtons) h.remove();
    actionButtons = [];
    for (const a of g?.customActions ?? []) {
      const icon = a.v_icon ?? a.icon; // vendor-prefixed in the manifest; a plain `icon` is accepted too
      actionButtons.push(
        ctx.header.addButton({
          ...(icon ? { icon } : {}),
          label: a.name ?? a.id,
          title: a.description ?? a.name ?? a.id,
          onClick: () => openActionForm(a),
        }),
      );
    }
  }

  /**
   * "⌁" per-field menu (the shared kit's): the field's parameter key, the source link and Logic functions. It is
   * also the field's only link marker — ⇠ while a source link feeds it, ƒ while a function does.
   */
  function AddrMenu(field) {
    const btn = linkActionButton(linkFor(field), { address: fieldAddress(state.id, layer.key, field), copy: (a) => copy(ctx, a), t });
    linkSyncs.push(btn.sync);
    return btn;
  }
  let linkSyncs = [];
  const offLinks = O.onLinks(() => linkSyncs.forEach((f) => f()));

  // ── transform ──
  const tf = {};
  const TF_FIELDS = [
    ['x', 'X'],
    ['y', 'Y'],
    ['w', t('inspector.width')],
    ['h', t('inspector.height')],
    ['rotation', t('inspector.rotation')],
    ['opacity', t('inspector.opacity')],
  ];
  const CROP = [
    ['l', t('inspector.cropL')],
    ['t', t('inspector.cropT')],
    ['r', t('inspector.cropR')],
    ['b', t('inspector.cropB')],
  ];
  // Edits within one debounce merge (an XY drag moves x and y together; two quick edits must not drop one).
  let tfPatch = null;
  const flushTransform = ctx.ui.debounce(() => {
    const patch = tfPatch;
    tfPatch = null;
    if (patch && layer) O.setTransform(state.id, layer, patch);
  }, 120);
  const sendTransform = (patch) => {
    const crop = patch.crop || tfPatch?.crop ? { crop: { ...tfPatch?.crop, ...patch.crop } } : {};
    tfPatch = { ...tfPatch, ...patch, ...crop };
    flushTransform();
  };
  /** The renderer default of one transform value (absent values mean these), for display and double-click reset. */
  const tfDefault = (key) => (key === 'w' ? num(state?.width, 1920) : key === 'h' ? num(state?.height, 1080) : key === 'opacity' ? 1 : 0);
  // Parameter bars (public/schema-form.js paramSlider): opacity spans 0..1 shown as %; positions, sizes, rotation
  // and crop scrub a pixel (degree) per pixel dragged, sizes and crop never below 0.
  const TfInput = (key, crop) =>
    paramSlider({
      value: crop ? 0 : tfDefault(key),
      ...(key === 'opacity' ? { min: 0, max: 1, step: 0.01, unit: '%', factor: 100 } : { step: 1, unit: key === 'rotation' ? '°' : 'px' }),
      ...(crop || key === 'w' || key === 'h' ? { min: 0 } : {}),
      defaultValue: crop ? 0 : tfDefault(key),
      onChange: (n) => sendTransform(crop ? { crop: { [key]: n } } : { [key]: n }),
    });
  // Full frame (the renderer's own size, no rotation/opacity/crop) needs no Transform/Crop section; a source
  // the Compositor moved or cropped opens it by default. Absent values are the renderer defaults.
  const num = (v, fallback) => {
    if (v == null || v === '') return fallback;
    const n = Number(v);
    return Number.isFinite(n) ? n : fallback;
  };
  const eq = (a, b) => Math.abs(a - b) < 1e-6;
  const fullFrame = (l, st) => {
    const tr = l?.transform;
    if (!tr || typeof tr !== 'object') return true;
    const w = num(st?.width, 1920);
    const h = num(st?.height, 1080);
    return (
      eq(num(tr.x, 0), 0) &&
      eq(num(tr.y, 0), 0) &&
      eq(num(tr.w, w), w) &&
      eq(num(tr.h, h), h) &&
      eq(num(tr.rotation, 0), 0) &&
      eq(num(tr.opacity, 1), 1) &&
      ['l', 't', 'r', 'b'].every((k) => eq(num(tr.crop?.[k], 0), 0))
    );
  };
  let tfBox = null;
  let tfDot = null;

  function renderForm() {
    editors.clear();
    linkSyncs = [];
    live?.dispose();
    live = null;
    if (!layer || !g) {
      body.replaceChildren();
      return;
    }
    const r = state.id;
    // Play and stop are in the header, the layer number is taken as a whole below, and only a graphic with steps has a next one.
    const own = ['graphic', 'playing', 'layer', ...(g.stepCount > 1 || g.stepCount === -1 ? [] : ['ograf.prevStep', 'ograf.nextStep'])];
    live = liveControls(ctx, `ograf/${r}/${layer.key}`, { shows: (name) => !own.includes(name) });
    const props = Object.entries(g.manifest?.schema?.properties ?? {});
    const fields = props.map(([key, p]) => {
      const ed = Editor(key, p ?? {}, layer.data?.[key]);
      editors.set(key, ed);
      // The shared row chrome (public/schema-form.js): the ⇠ badge names the KV key feeding a linked field and
      // locks its manual control; "⌁" carries the field's parameter key and the link menu.
      const row = fieldRow(key, p ?? {}, ed, { t, link: linkFor(key), actions: AddrMenu(key) });
      linkSyncs.push(row.sync);
      return row.el;
    });
    const layerInput = input({
      class: 'sc-input',
      type: 'number',
      min: 0,
      max: 999,
      step: 1,
      value: layer.layer,
      title: t('inspector.layerTitle'),
      'aria-label': t('inspector.layer'),
      onchange: (e) => {
        const to = Number(e.target.value);
        if (!Number.isInteger(to) || to < 0 || to > 999) return (e.target.value = layer.layer);
        if (to !== layer.layer) O.set(state.id, layer.key, 'layer', to);
      },
    });
    const timeInput = input({
      class: 'sc-input',
      type: 'number',
      min: 0,
      step: 0.1,
      value: 0,
      placeholder: 's',
      'aria-label': t('inspector.time'),
      title: t('inspector.timeTitle'),
    });
    timeRow = div(
      { class: 'sc-field', hidden: !(g.supportsNonRealTime && state?.renderType === 'non-realtime') },
      span({ class: 'sc-field-label', title: t('inspector.timeTitle') }, t('inspector.time')),
      div(
        { class: 'sc-field-control sf-inline' },
        timeInput,
        button({ class: 'og-mini sc-btn sc-btn-xs', title: t('inspector.goTitle'), onclick: () => act('goToTime', { timestamp: Math.round(Number(timeInput.value) * 1000) || 0 }) }, t('inspector.go')),
      ),
    );
    // X and Y share one row: an XY pad (relative drag, a pixel per pixel) beside their two bars.
    const xy = pairEditor({
      kind: 'xy',
      t,
      aspect: num(state?.width, 1920) / num(state?.height, 1080),
      a: { schema: { type: 'number', default: 0 }, value: num(layer.transform?.x, 0) },
      b: { schema: { type: 'number', default: 0 }, value: num(layer.transform?.y, 0) },
      editor: (which, _s, v, _id, onValue) => paramSlider({ value: v, step: 1, unit: 'px', defaultValue: 0, label: which === 'a' ? 'X' : 'Y', onChange: onValue }),
      onChange: (which, v) => sendTransform({ [which === 'a' ? 'x' : 'y']: v }),
    });
    tf.x = { set: xy.setA };
    tf.y = { set: xy.setB };
    TF_FIELDS.forEach(([k]) => k !== 'x' && k !== 'y' && (tf[k] = TfInput(k)));
    CROP.forEach(([k]) => (tf[`crop.${k}`] = TfInput(k, true)));
    const transformed = !fullFrame(layer, state);
    const savedOpen = ctx.state.get().transformOpen;
    const open = typeof savedOpen === 'boolean' ? savedOpen : transformed;
    let lastOpen = open;
    tfDot = span({ class: 'og-sec-dot', title: t('inspector.transformActive'), hidden: !transformed });
    tfBox = details(
      {
        class: 'sc-sec og-collapsible',
        open,
        ontoggle: (e) => {
          // Only a real open/close is a user preference; the rendered default is not.
          if (e.currentTarget.open === lastOpen) return;
          lastOpen = e.currentTarget.open;
          ctx.state.set({ transformOpen: e.currentTarget.open });
        },
      },
      summary(
        { class: 'sc-sec-h' },
        span({ class: 'og-chev' }, ctx.ui.iconEl('chevronRight', { size: 10 })),
        t('inspector.transform'),
        tfDot,
        span({ class: 'sc-grow' }),
        button(
          {
            class: 'og-mini sc-btn sc-btn-xs',
            title: t('inspector.fitTitle'),
            onclick: (e) => (e.preventDefault(), e.stopPropagation(), O.setTransform(state.id, layer, null)),
          },
          t('inspector.fit'),
        ),
      ),
      ctx.ui.Field({ label: t('inspector.position'), control: xy.el }),
      ...TF_FIELDS.filter(([k]) => k !== 'x' && k !== 'y').map(([k, name]) => ctx.ui.Field({ label: name, control: tf[k].el })),
      div({ class: 'sc-sec-h og-sub' }, t('inspector.crop')),
      ...CROP.map(([k, name]) => ctx.ui.Field({ label: name, control: tf[`crop.${k}`].el })),
    );
    body.replaceChildren(
      ctx.ui.Section(
        { title: t('inspector.graphic') },
        div({ class: 'sc-row-t' }, layer.label ?? layer.name),
        live?.el ?? null,
        ctx.ui.Field({ label: t('inspector.layer'), control: layerInput }),
        timeRow,
      ),
      ctx.ui.Section(
        { title: t('inspector.data'), actions: ctx.ui.Btn({ size: 'xs', label: t('inspector.resetData'), title: t('inspector.resetDataTitle'), confirm: true, onClick: resetData }) },
        ...(fields.length ? fields : [ctx.ui.Empty(t('inspector.noFields'))]),
      ),
      tfBox,
    );
    syncValues();
    renderActionButtons();
  }

  function resetData() {
    if (!layer || !g) return;
    const data = {};
    for (const [k, p] of Object.entries(g.manifest?.schema?.properties ?? {})) if (p && 'default' in p) data[k] = p.default;
    O.setData(state.id, layer.key, data);
  }

  // ── presets ──
  // Save the selected source's schema-declared, unlinked data under a default name (the source's label):
  // the record is created at once, so no form stands between the operator and the show; it is renamed or
  // given a thumbnail from its menu in the Library. Factory presets from the graphic's manifest and user
  // presets from KV are applied through the backend so linked fields are restored.
  async function createPreset() {
    if (!layer || !g) return;
    const target = layer;
    const name = String(target.label ?? target.name ?? g.id).trim().slice(0, 80);
    try {
      await O.api('presetSave', { name, renderer: state.id, graphicInstanceId: target.instanceId });
      ctx.toast?.(t('presets.saved', { name }), 'info');
    } catch (err) {
      O.fail(err);
    }
  }

  const applyPresetItem = (p) => {
    if (!layer) return;
    O.run('presetApply', { ...selOf(layer), ...(p.factory ? { graphic: p.graphic, factoryId: p.factoryId } : { presetKey: p.key }) });
  };

  const presetMenuItems = () => {
    const presets = (O.presets() ?? []).filter((p) => p.graphic === layer?.graphicId);
    return [
      ...(presets.length
        ? presets.map((p) => ({
            icon: p.factory ? 'dot' : 'star',
            label: p.name,
            title: p.factory ? t('presets.factory') : t('presets.user'),
            onClick: () => applyPresetItem(p),
          }))
        : [{ label: t('presets.none'), disabled: true }]),
      '-',
      { icon: 'plus', label: t('presets.save'), disabled: !layer, onClick: () => createPreset() },
    ];
  };

  function syncValues() {
    if (!layer) return;
    for (const [k, ed] of editors) if (!(k in pending)) ed.set(layer.data?.[k]);
    const tr = layer.transform ?? {};
    // A bar ignores outside values while it is dragged or typed into.
    for (const [k] of TF_FIELDS) tf[k]?.set(Math.round(num(tr[k], tfDefault(k)) * 100) / 100);
    for (const [k] of CROP) tf[`crop.${k}`]?.set(num(tr.crop?.[k], 0));
    if (tfDot) tfDot.hidden = fullFrame(layer, state);
    playBtn.setActive(!!layer.playing);
    if (timeRow) timeRow.hidden = !(g?.supportsNonRealTime && state?.renderType === 'non-realtime');
    linkSyncs.forEach((f) => f());
  }

  async function onState() {
    const id = selection.get().instanceId;
    const next = sourcesOf(state).find((l) => l.instanceId === id) ?? null;
    layer = next;
    const key = next ? `${next.instanceId}:${next.key}:${next.layer}` : '';
    if (key !== formKey) {
      formKey = key;
      g = null;
      if (next) {
        try {
          g = await O.graphic(next.graphicId);
        } catch (err) {
          O.fail(err);
        }
        if (formKey !== key) return;
      }
      renderForm();
    } else if (!next) renderForm(); // the hint depends on whether there are layers at all
    else syncValues();
  }

  van.add(el, div({ class: 'sc-view og-panel' }, body));

  // ── header ──
  const act = (op, extra) => layer && O.run(op, { ...selOf(layer), ...extra });
  const playBtn = ctx.header.addButton({ icon: 'play', title: t('inspector.playTitle'), onClick: () => act('play') });
  ctx.header.addButton({ icon: 'stop', title: t('inspector.stopTitle'), onClick: () => layer && O.set(state.id, layer.key, 'playing', false) });
  ctx.header.addMenu({ icon: 'star', title: t('presets.title'), items: presetMenuItems });
  const offPresets = O.onPresets(() => {});

  let offState = null;
  const watch = (rid) => {
    offState?.();
    offState = O.watchRenderer(rid, (s) => {
      state = s;
      onState();
    });
  };
  watch(selection.get().renderer);
  const offSel = selection.on((s) => (s.renderer !== state?.id ? watch(s.renderer) : onState()));
  renderForm();
  return () => {
    offSel();
    offState?.();
    offPresets();
    offLinks();
    live?.dispose();
    fns.dispose();
    flush.cancel?.();
  };
}
