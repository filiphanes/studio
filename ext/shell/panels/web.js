/** web panel of the shell extension (moved from the shell's built-in panels). */
import van from 'vanjs-core';
import { cx } from '@studio/ui-kit';
import { t, localized } from '@studio/i18n';
import { outputDef } from '@studio/registry';
import { extensionInfo } from '@studio/extensions';
import { outputTitle, useStyle } from '../common.js';

export const icon = 'web'; // the panel menu reads this literal (core/hub/manifest.go discoverPanels)

const { div, button, iframe, label } = van.tags;

/** "studio.local:8080/x" → "http://studio.local:8080/x"; "/ext/…" stays same-origin. */
export function normalizeUrl(raw) {
  const v = String(raw ?? '').trim();
  if (!v) return '';
  // "host:port/…" is not a scheme: only scheme://… and a few schemes without slashes count.
  if (v.startsWith('/') || /^[a-z][a-z0-9+.-]*:\/\//i.test(v) || /^(about|data|blob|mailto):/i.test(v)) return v;
  return `http://${v}`;
}

export function mount(el, ctx) {
  useStyle(ctx);
  const st = ctx.state.get();
  let url = st.url ?? '';
  let aspect = st.aspect ?? false;
  const outputRecords = new Map();
  const outputDefs = () => [...outputRecords].map(([id, r]) => outputDef(r, id, extensionInfo(id.split('/')[0])));
  const frame = iframe({ class: 'web-frame', allow: 'autoplay; fullscreen; clipboard-read; clipboard-write', referrerpolicy: 'no-referrer-when-downgrade' });
  const empty = div({ class: 'web-empty' });
  const stage = div({ class: cx('web-stage', aspect && 'aspect') }, frame, empty);
  van.add(el, div({ class: 'web' }, stage));

  const outputItems = () => {
    const groups = new Map();
    for (const o of outputDefs()) {
      const g = localized(o, 'extensionName') ?? o.extension;
      if (!groups.has(g)) groups.set(g, []);
      groups.get(g).push(o);
    }
    return [...groups].flatMap(([g, os]) => [{ group: g }, ...os.map((o) => ({ icon: 'displays', label: outputTitle(o), title: o.url, active: o.url === url, onClick: () => go(o.url) }))]);
  };

  const renderEmpty = () => {
    empty.hidden = !!url;
    frame.hidden = !url;
    empty.replaceChildren(
      div({ class: 'web-empty-title' }, t('web.emptyTitle')),
      div({ class: 'web-empty-sub' }, t('web.emptySub')),
      div({ class: 'web-empty-list' }, [...outputDefs()].map((o) => button({ class: 'chip', title: o.url, onclick: () => go(o.url) }, `▣ ${outputTitle(o)}`))),
    );
  };

  const go = (raw) => {
    url = normalizeUrl(raw);
    ctx.state.set({ url });
    address.value = url;
    if (url) frame.src = url;
    else frame.removeAttribute('src');
    const out = outputDefs().find((o) => o.url === url);
    ctx.setTitle(out ? outputTitle(out) : url ? url.replace(/^https?:\/\//, '').split(/[/?#]/)[0] || url : ctx.t('panel.shell.web'));
    renderEmpty();
  };

  ctx.header.addMenu({ icon: 'star', label: t('web.outputs'), title: t('web.outputsTitle'), items: outputItems });
  const address = ctx.header.addInput({ value: url, placeholder: t('web.placeholder'), title: t('web.address'), mono: true, onSubmit: (v) => go(v) });
  ctx.header.addButton({ icon: 'refresh', title: t('web.reload'), onClick: () => url && (frame.src = url) });
  ctx.header.addToggle({
    icon: '16:9',
    title: t('web.aspect'),
    value: aspect,
    onChange: (v) => {
      aspect = v;
      ctx.state.set({ aspect });
      stage.classList.toggle('aspect', v);
    },
  });
  ctx.header.addButton({ icon: 'external', title: t('web.open'), onClick: () => url && window.open(new URL(url, location.href).href, '_blank', 'noopener') });

  ctx.kv.watch('output.>', (key, value) => {
    const [extId, outputId] = key.slice('output.'.length).split('.');
    const id = `${extId}/${outputId}`;
    value === undefined ? outputRecords.delete(id) : outputRecords.set(id, value);
    if (!url) renderEmpty();
  });
  go(url);
}
