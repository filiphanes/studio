/**
 * Channels: every channel in the studio, whatever extension owns it (`channel.<ext>.<id>` records: playout
 * programs, media players, graphics renderers, DMX universes, displays), grouped by owner.
 *
 * Clicking a channel selects it in the layout (`<ext>.channel`, with its record's address), so the Inspector
 * edits it: with the owner's contributed editor when it has one (playout), else as the record's declared schema.
 * A channel's output pages (`outputs` with `"channel": true`) open in the Web panel picker's way: a new tab.
 * Creating and removing channels stays with the owner's own panel, which knows what a channel needs.
 */
export const icon = 'tiles'; // the panel menu reads this literal (core/hub/manifest.go discoverPanels)
export const role = 'configure';
import { extensionOutputs, extensionTitle, onExtensionsChange } from '@studio/extensions';

export function mount(el, ctx) {
  const { h, Empty, Section, cx, iconEl } = ctx.ui;
  const t = ctx.t;
  const records = new Map(); // "<ext>.<id>" → record
  const body = h('div', { class: 'sc-scroll' });
  el.append(h('div', { class: 'sc-view' }, body));

  let filter = ctx.state.get().filter ?? '';
  ctx.header.addInput({
    placeholder: t('channels.filter'),
    title: t('channels.filter'),
    value: filter,
    grow: false,
    onInput: (v) => {
      filter = v;
      ctx.state.set({ filter: v });
      render();
    },
  });

  const nameOf = (id, rec) => (typeof rec?.name === 'string' && rec.name) || id;
  const orderOf = (rec) => (Number.isFinite(rec?.order) ? rec.order : 1e9);
  const select = (ext, id) => ctx.selection.set({ kind: `${ext}.channel`, channel: id, id: null, address: `channel.${ext}.${id}` });

  function render() {
    const sel = ctx.selection.get();
    const q = filter.trim().toLowerCase();
    const outputs = extensionOutputs().filter((o) => o.channel);
    const groups = new Map(); // ext → [{ id, rec }]
    for (const [key, rec] of records) {
      const dot = key.indexOf('.');
      const ext = key.slice(0, dot);
      const id = key.slice(dot + 1);
      if (q && !`${nameOf(id, rec)} ${id} ${extensionTitle(ext)}`.toLowerCase().includes(q)) continue;
      if (!groups.has(ext)) groups.set(ext, []);
      groups.get(ext).push({ id, rec });
    }
    body.replaceChildren();
    if (!groups.size) return body.append(Empty(t(records.size ? 'channels.noMatch' : 'channels.none'), records.size ? null : t('channels.noneHint')));
    for (const ext of [...groups.keys()].sort((a, b) => extensionTitle(a).localeCompare(extensionTitle(b)))) {
      const rows = groups
        .get(ext)
        .sort((a, b) => orderOf(a.rec) - orderOf(b.rec) || nameOf(a.id, a.rec).localeCompare(nameOf(b.id, b.rec)))
        .map(({ id, rec }) => {
          const outs = outputs.filter((o) => o.extension === ext && o.channel === id);
          return h(
            'div',
            {
              class: cx('sc-row', sel.kind === `${ext}.channel` && sel.channel === id && 'is-sel'),
              tabindex: '0',
              role: 'option',
              title: `channel.${ext}.${id}`,
              onclick: () => select(ext, id),
              onkeydown: (e) => e.key === 'Enter' && select(ext, id),
            },
            h('div', { class: 'sc-row-main' }, h('div', { class: 'sc-row-t' }, nameOf(id, rec)), h('div', { class: 'sc-row-s mono' }, id)),
            outs.length
              ? h(
                  'div',
                  { class: 'sc-row-acts' },
                  outs.map((o) =>
                    h(
                      'button',
                      {
                        type: 'button',
                        class: 'sc-btn',
                        title: t('channels.openOutput', { page: o.detail ?? o.title }),
                        'aria-label': t('channels.openOutput', { page: o.detail ?? o.title }),
                        onclick: (e) => {
                          e.stopPropagation();
                          ctx.shell?.openUrl(o.url);
                        },
                      },
                      iconEl('external', { size: 12 }),
                    ),
                  ),
                )
              : null,
          );
        });
      body.append(Section({ title: extensionTitle(ext) }, h('div', { class: 'sc-list', role: 'listbox', 'aria-label': extensionTitle(ext) }, rows)));
    }
  }

  const redraw = ctx.ui.debounce(render, 50);
  ctx.kv.watch('channel.>', (key, value) => {
    const k = key.slice('channel.'.length);
    if (value === undefined) records.delete(k);
    else records.set(k, value);
    redraw();
  });
  ctx.selection.on(() => redraw());
  ctx.addDisposer(onExtensionsChange(() => redraw()));
  render();
  return () => redraw.cancel();
}
