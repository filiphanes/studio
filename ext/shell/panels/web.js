/** web panel of the shell extension (moved from the shell's built-in panels). */
import van from 'vanjs-core';
import { cx, iconEl } from '@studio/ui-kit';
import { t } from '@studio/i18n';
import { extensionOutputs, onExtensionsChange } from '@studio/extensions';
import { useStyle } from '../common.js';

export const icon = 'web'; // the panel menu reads this literal (core/hub/manifest.go discoverPanels)
export const role = 'monitor';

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
  const frame = iframe({ class: 'web-frame', allow: 'autoplay; fullscreen; clipboard-read; clipboard-write', referrerpolicy: 'no-referrer-when-downgrade' });
  const empty = div({ class: 'web-empty' });
  const stage = div({ class: cx('web-stage', aspect && 'aspect') }, frame, empty);
  van.add(el, div({ class: 'web' }, stage));

  // The channel's name is the output's title; a channel output also says which page it is.
  const outputLabel = (o) => (o.detail ? `${o.title} · ${o.detail}` : o.title);

  const outputItems = () => {
    const groups = new Map();
    for (const o of extensionOutputs()) {
      if (!groups.has(o.group)) groups.set(o.group, []);
      groups.get(o.group).push(o);
    }
    return [...groups].flatMap(([g, os]) => [{ group: g }, ...os.map((o) => ({ icon: 'displays', label: outputLabel(o), title: o.url, active: o.url === url, onClick: () => go(o.url) }))]);
  };

  const renderEmpty = () => {
    empty.hidden = !!url;
    frame.hidden = !url;
    empty.replaceChildren(
      div({ class: 'web-empty-title' }, t('web.emptyTitle')),
      div({ class: 'web-empty-sub' }, t('web.emptySub')),
      div({ class: 'web-empty-list' }, extensionOutputs().map((o) => button({ class: 'chip', title: o.url, onclick: () => go(o.url) }, iconEl('displays', { size: 11 }), outputLabel(o)))),
    );
  };

  const go = (raw) => {
    url = normalizeUrl(raw);
    ctx.state.set({ url });
    address.value = url;
    if (url) frame.src = url;
    else frame.removeAttribute('src');
    const out = extensionOutputs().find((o) => o.url === url);
    ctx.setTitle(out ? out.title : url ? url.replace(/^https?:\/\//, '').split(/[/?#]/)[0] || url : ctx.t('panels.web'));
    renderEmpty();
  };

  ctx.header.addMenu({ icon: 'star', label: t('web.outputs'), title: t('web.outputsTitle'), items: outputItems });
  const address = ctx.header.addInput({ value: url, placeholder: t('web.placeholder'), title: t('web.address'), mono: true, onSubmit: (v) => go(v) });
  // View options before the action buttons: reload and open act on the address.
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
  ctx.header.addButton({ icon: 'refresh', title: t('web.reload'), onClick: () => url && (frame.src = url) });
  ctx.header.addButton({ icon: 'external', title: t('web.open'), onClick: () => url && window.open(new URL(url, location.href).href, '_blank', 'noopener') });

  ctx.addDisposer(onExtensionsChange((_id, change) => (change.manifest || change.state || change.outputs) && !url && renderEmpty()));
  go(url);
}
