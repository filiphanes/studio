/**
 * OGraf Inspector panel (./OgrafInspector): the selected source.
 *
 *  - Header: ▶ play, ■ stop, ⏭ next step (multi-step graphics), custom actions from the manifest.
 *  - Data: a form generated from the manifest schema (OGraf GDD types, plus SPX `v_procue` field types and
 *    plain JSON-schema types as fallbacks). Edits are applied live (updateAction).
 *  - Every field has its parameter key (ograf.<renderer>.<source>.data.<field>): anything writing a plain
 *    value there updates the field. "⇠" links a field to a KV key (ograf.<r>.<s>.link.<field> =
 *    "<key>#<path>"): the menu suggests the values read-only records declare (`x-ui.link`) and takes any
 *    other key, and "Show / hide with" plays and stops the source with a value's truthiness
 *    (`x-ui.visibility`, e.g. lyrics.live#visible).
 *  - Transform: position, size, rotation, opacity and crop (the Compositor edits the same values).
 */
export const icon = 'sliders'; // the panel menu reads this literal (core/hub/manifest.go discoverPanels)
import { openMenu } from '@studio/ui-kit';
import { createFilePicker, infoIcon, recordForm, schemaEditor, shortFieldLabel } from '@studio/schema-form';
import { applyAtPath, emptyValue, validate } from '@studio/schema-registry';
import { copy, fieldAddress, ograf, selection, sourcesOf } from '../common.js';

export function mount(el, ctx) {
  const { van, t } = ctx;
  const { div, span, button, input, label, b, details, summary } = van.tags;
  const O = ograf(ctx);
  /** Folder menu: files in the ograf media folder, plus upload. */
  const fileMenu = createFilePicker(ctx.files, { uploadLabel: t('inspector.upload'), groupLabel: t('inspector.media'), onError: O.fail });

  let state = null;
  let layer = null;
  let g = null; // full graphic info of the selected source
  let formKey = '';
  const body = div({ class: 'og-scroll' });
  const editors = new Map(); // field key → { set(value) }
  let timeRow = null;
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
      browseTitle: t('inspector.pickFile'),
      placeholder: '/files/ograf/media/…',
    });

  /**
   * A custom action with a payload schema opens a small native dialog with the shared record form.
   * Actions with no parameters (schema null / no properties) run immediately.
   */
  function openActionDialog(action) {
    const target = layer;
    if (!target) return;
    const schema = action.schema;
    const hasFields = schema && typeof schema === 'object' && Object.keys(schema.properties ?? {}).length > 0;
    if (!hasFields) return O.run('custom', { ...selOf(target), actionId: action.id, payload: {} });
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
    const dlg = document.createElement('dialog');
    dlg.className = 'og-dialog';
    const heading = div({ class: 'og-dialog-head' }, document.createElement('h2'));
    heading.querySelector('h2').textContent = action.name ?? action.id;
    if (action.description) heading.append(span({}, action.description));
    const run = button({ type: 'button', class: 'sc-btn sc-btn-primary', onclick: () => {
        const errors = validate(payload, schema);
        if (errors.length) return form.showErrors(errors);
        O.run('custom', { ...selOf(target), actionId: action.id, payload });
        dlg.close();
      } }, t('inspector.run'));
    dlg.append(
      heading,
      div({ class: 'og-dialog-body' }, form.el),
      div({ class: 'og-dialog-actions' }, button({ type: 'button', class: 'sc-btn', onclick: () => dlg.close() }, t('inspector.cancel')), run),
    );
    dlg.addEventListener('close', () => dlg.remove());
    document.body.append(dlg);
    dlg.showModal();
    run.focus();
  }

  const linkOf = (field) => (state && layer ? O.linkOf(state, layer.key, field) : null);
  const fieldLabel = (presenter, path) => presenter.fields.find((f) => f.path === path)?.label ?? path;
  /** A link in a few words: "Lyrics · Text" for a suggestion, else the link string itself. */
  const linkText = (l, visibility) => (l.presenter ? `${l.presenter.label}${visibility || !l.value ? '' : ` · ${fieldLabel(l.presenter, l.value)}`}` : l.link);
  const setLink = (field, link) => O.link(state.id, layer.key, field, link);

  /** The menu both link buttons share: suggested presenter values, any KV key, unlink. */
  const linkItems = (field, visibility = false) => {
    const current = linkOf(field);
    const items = O.presenters().flatMap((s) => {
      if (visibility) {
        if (!s.visibility) return []; // records without a visibility value (media) follow their own transport
        const link = O.formatLink(s.liveKey, s.visibility);
        return [{ icon: 'dot', label: s.label, active: current?.link === link, onClick: () => setLink(field, link) }];
      }
      return [
        { group: s.label },
        ...s.fields.map((f) => {
          const link = O.formatLink(s.liveKey, f.path);
          return { icon: 'arrowLeft', label: f.label, title: link, active: current?.link === link, onClick: () => setLink(field, link) };
        }),
      ];
    });
    const other = async () => {
      const answer = (
        await ctx.ui.promptDialog({
          title: t('inspector.linkKey'),
          label: t('inspector.linkPrompt'),
          value: current?.link ?? '',
          okLabel: t('common.ok'),
          cancelLabel: t('inspector.cancel'),
        })
      )?.trim();
      if (answer == null) return;
      if (!answer) return setLink(field, null);
      if (!O.parseLink(answer)) return O.fail(new Error(t('inspector.linkInvalid', { link: answer })));
      setLink(field, answer);
    };
    return [
      ...items,
      '-',
      { icon: 'actions', label: t('inspector.linkKey'), title: current && !current.presenter ? current.link : t('inspector.linkKeyTitle'), active: !!current && !current.presenter, onClick: other },
      { icon: 'unlink', label: t('inspector.unlink'), disabled: !current, onClick: () => setLink(field, null) },
    ];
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
          onClick: () => openActionDialog(a),
        }),
      );
    }
  }

  /** "⇠ source" button: link one source field to a presenter value. */
  function LinkButton(field, { visibility = false } = {}) {
    const btn = button({ class: 'og-mini sc-btn sc-btn-xs', title: t('inspector.linkTitle') });
    const sync = () => {
      const l = linkOf(field);
      btn.className = `og-mini sc-btn sc-btn-xs${l ? ' linked' : ''}`;
      btn.textContent = l ? `⇠ ${linkText(l, visibility)}` : visibility ? t('inspector.showWithNone') : '⇠';
      btn.title = l ? l.link : t('inspector.linkTitle');
    };
    btn.onclick = (e) => {
      if (!state || !layer) return;
      openMenu(e.currentTarget, linkItems(field, visibility), { fromKeyboard: e.detail === 0 });
    };
    sync();
    linkSyncs.push(sync);
    return btn;
  }

  /** "⌁" per-field menu: the field's parameter key and the source link, out of the way until needed. */
  function AddrMenu(field) {
    const btn = button({ class: 'og-mini sc-btn sc-btn-xs', title: t('inspector.addrTitle') }, ctx.ui.iconEl('actions', { size: 11 }));
    const sync = () => btn.classList.toggle('linked', !!linkOf(field));
    btn.onclick = (e) => {
      if (!state || !layer) return;
      const address = fieldAddress(state.id, layer.key, field);
      openMenu(e.currentTarget, [{ icon: 'copy', label: t('inspector.copy'), onClick: () => copy(ctx, address) }, '-', ...linkItems(field)], { fromKeyboard: e.detail === 0 });
    };
    sync();
    linkSyncs.push(sync);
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
  const sendTransform = ctx.ui.debounce((patch) => layer && O.setTransform(state.id, layer, patch), 120);
  const TfInput = (key, crop) =>
    input({
      class: 'sc-input',
      type: 'number',
      step: key === 'opacity' ? 0.05 : 1,
      ...(key === 'opacity' ? { min: 0, max: 1 } : {}),
      oninput: (e) => e.target.value !== '' && sendTransform(crop ? { crop: { [key]: Number(e.target.value) } } : { [key]: Number(e.target.value) }),
    });
  // Full frame (the renderer's own size, no rotation/opacity/crop) needs no Transform/Crop section; a source
  // the Compositor moved or cropped opens it by default. Absent values are the renderer defaults.
  const num = (v, fallback) => (v != null && v !== '' && Number.isFinite(Number(v)) ? Number(v) : fallback);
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
    if (!layer || !g) {
      body.replaceChildren(div({ class: 'og-hint' }, sourcesOf(state).length ? t('inspector.pick') : t('inspector.none')));
      return;
    }
    const r = state.id;
    const props = Object.entries(g.manifest?.schema?.properties ?? {});
    const fields = props.map(([key, p]) => {
      const ed = Editor(key, p ?? {}, layer.data?.[key]);
      editors.set(key, ed);
      // A linked field is driven by its KV key: show what drives it and keep the manual control out of the way
      // (standard inputs become read-only, selects/buttons/checkboxes inert). Unlinking restores them.
      const controls = ed.el.matches('input, textarea, select, button') ? [ed.el] : [...ed.el.querySelectorAll('input, textarea, select, button')];
      const base = controls.map((c) => ({ readOnly: c.readOnly, disabled: c.disabled }));
      const badge = button({ class: 'og-link-badge', type: 'button', hidden: true });
      const wrap = div({ class: 'og-field-control sc-field-control' }, ed.el, badge);
      const sync = () => {
        const l = linkOf(key);
        wrap.classList.toggle('linked', !!l);
        badge.hidden = !l;
        badge.textContent = l ? `⇠ ${linkText(l, false)}` : '';
        badge.title = l ? l.link : '';
        controls.forEach((c, i) => {
          const textual = c.localName === 'textarea' || (c.localName === 'input' && !['checkbox', 'radio', 'color', 'file', 'range'].includes(c.type));
          if (textual) c.readOnly = !!l || base[i].readOnly;
          else c.disabled = !!l || base[i].disabled;
        });
      };
      badge.onclick = (e) => {
        if (!state || !layer) return;
        openMenu(badge, linkItems(key), { fromKeyboard: e.detail === 0 });
      };
      sync();
      linkSyncs.push(sync);
      return div(
        { class: 'sc-field' },
        label({ class: 'sc-field-label', for: ed.id }, b(shortFieldLabel(p, key)), infoIcon(p, key)),
        wrap,
        AddrMenu(key),
      );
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
      step: 1,
      value: 0,
      placeholder: 'ms',
      'aria-label': t('inspector.time'),
      title: t('inspector.timeTitle'),
    });
    timeRow = div(
      { class: 'og-addr', style: 'margin-top:6px', hidden: !(g.supportsNonRealTime && state?.renderType === 'non-realtime') },
      span({ class: 'og-label', title: t('inspector.timeTitle') }, t('inspector.time')),
      timeInput,
      button({ class: 'og-mini sc-btn sc-btn-xs', title: t('inspector.goTitle'), onclick: () => act('goToTime', { timestamp: Number(timeInput.value) || 0 }) }, t('inspector.go')),
    );
    TF_FIELDS.forEach(([k]) => (tf[k] = TfInput(k)));
    CROP.forEach(([k]) => (tf[`crop.${k}`] = TfInput(k, true)));
    const transformed = !fullFrame(layer, state);
    const savedOpen = ctx.state.get().transformOpen;
    const open = typeof savedOpen === 'boolean' ? savedOpen : transformed;
    let lastOpen = open;
    tfDot = span({ class: 'og-sec-dot', title: t('inspector.transformActive'), hidden: !transformed });
    tfBox = details(
      {
        class: 'og-sec og-collapsible',
        open,
        ontoggle: (e) => {
          // Only a real open/close is a user preference; the rendered default is not.
          if (e.currentTarget.open === lastOpen) return;
          lastOpen = e.currentTarget.open;
          ctx.state.set({ transformOpen: e.currentTarget.open });
        },
      },
      summary(
        { class: 'og-sec-h' },
        t('inspector.transform'),
        tfDot,
        span({ style: 'flex:1' }),
        button(
          {
            class: 'og-mini sc-btn sc-btn-xs',
            title: t('inspector.fitTitle'),
            onclick: (e) => (e.preventDefault(), e.stopPropagation(), O.setTransform(state.id, layer, null)),
          },
          t('inspector.fit'),
        ),
      ),
      ...TF_FIELDS.map(([k, name]) => div({ class: 'sc-field' }, span({ class: 'sc-field-label' }, name), tf[k])),
      div({ class: 'og-sec-h', style: 'margin:8px 0 4px' }, t('inspector.crop')),
      ...CROP.map(([k, name]) => div({ class: 'sc-field' }, span({ class: 'sc-field-label' }, name), tf[`crop.${k}`])),
    );
    body.replaceChildren(
      div(
        { class: 'og-sec' },
        div({ class: 'og-sec-h' }, t('inspector.graphic')),
        div({ class: 'og-row-t' }, layer.label ?? layer.name),
        // The instance id is internal (a graphic handle, not a setting): tooltip only, never visible text.
        div(
          { class: 'og-row-s', title: t('inspector.instanceId', { id: layer.instanceId }) },
          `${g.id} · ${layer.key} · ${t('layers.layerN', { n: layer.layer })}`,
        ),
        div({ class: 'og-addr', style: 'margin-top:8px' }, span({ class: 'og-label' }, t('inspector.showWith')), LinkButton('$visible', { visibility: true })),
        div({ class: 'og-addr', style: 'margin-top:6px' }, span({ class: 'og-label' }, t('inspector.layer')), layerInput),
        timeRow,
      ),
      div({ class: 'og-sec' }, div({ class: 'og-sec-h' }, t('inspector.data'), span({ style: 'flex:1' }), button({ class: 'og-mini sc-btn sc-btn-xs', title: t('inspector.resetDataTitle'), onclick: resetData }, t('inspector.resetData'))), fields.length ? fields : div({ class: 'og-hint' }, t('inspector.noFields'))),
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
  // Save the selected source's schema-declared, unlinked data. Factory presets from the graphic's
  // manifest and user presets from KV are applied through the backend so linked fields are restored.
  function openPresetDialog() {
    if (!layer || !g) return;
    const target = layer;
    const renderer = state.id;
    let file = null;
    const nameIn = input({ class: 'sc-input', value: target.label ?? target.name, spellcheck: false, autocomplete: 'off' });
    const thumbIn = input({ class: 'sc-input', type: 'file', accept: 'image/*' });
    thumbIn.onchange = () => (file = thumbIn.files?.[0] ?? null);
    const dlg = document.createElement('dialog');
    dlg.className = 'og-dialog';
    const heading = div({ class: 'og-dialog-head' }, document.createElement('h2'), span({}, t('presets.saveHint')));
    heading.querySelector('h2').textContent = t('presets.saveTitle');
    const save = button(
      {
        type: 'button',
        class: 'sc-btn sc-btn-primary',
        onclick: async () => {
          const name = nameIn.value.trim();
          if (!name) return nameIn.focus();
          save.disabled = true;
          try {
            let thumbnail;
            if (file) {
              const safe = file.name.replace(/[^\w.-]+/g, '-').slice(-60) || 'thumbnail';
              const up = await ctx.files.put(`presets/${Date.now().toString(36)}-${safe}`, file);
              thumbnail = up.url;
            }
            await O.api('presetSave', { name, renderer, graphicInstanceId: target.instanceId, ...(thumbnail ? { thumbnail } : {}) });
            dlg.close();
            ctx.toast?.(t('presets.saved', { name }), 'info');
          } catch (err) {
            O.fail(err);
          } finally {
            save.disabled = false;
          }
        },
      },
      t('presets.save'),
    );
    nameIn.addEventListener('keydown', (e) => {
      if (e.key !== 'Enter') return;
      e.preventDefault();
      save.click();
    });
    dlg.append(
      heading,
      div(
        { class: 'og-dialog-body' },
        div({ class: 'sc-field' }, label({ class: 'sc-field-label' }, b(t('presets.name'))), nameIn),
        div({ class: 'sc-field', style: 'margin-top:8px' }, label({ class: 'sc-field-label' }, b(t('presets.thumbnail'))), thumbIn),
        div({ class: 'og-hint' }, t('presets.thumbnailHint')),
      ),
      div({ class: 'og-dialog-actions' }, button({ type: 'button', class: 'sc-btn', onclick: () => dlg.close() }, t('inspector.cancel')), save),
    );
    dlg.addEventListener('close', () => dlg.remove());
    document.body.append(dlg);
    dlg.showModal();
    nameIn.focus();
    nameIn.select();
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
      { icon: 'plus', label: t('presets.save'), disabled: !layer, onClick: () => openPresetDialog() },
    ];
  };

  function syncValues() {
    if (!layer) return;
    for (const [k, ed] of editors) if (!(k in pending)) ed.set(layer.data?.[k]);
    const tr = layer.transform ?? {};
    for (const [k] of TF_FIELDS) if (tf[k] && document.activeElement !== tf[k]) tf[k].value = k === 'opacity' ? (tr[k] ?? 1) : Math.round((tr[k] ?? 0) * 100) / 100;
    for (const [k] of CROP) if (tf[`crop.${k}`] && document.activeElement !== tf[`crop.${k}`]) tf[`crop.${k}`].value = tr.crop?.[k] ?? 0;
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
      ctx.setTitle?.(next ? `${t('inspector.title')} · ${next.label ?? next.name}` : t('inspector.title'));
    } else if (!next) renderForm(); // the hint depends on whether there are layers at all
    else syncValues();
  }

  van.add(el, div({ class: 'og-panel' }, body));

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
    flush.cancel?.();
  };
}
