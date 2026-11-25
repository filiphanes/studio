/**
 * The one built-in panel: Empty, the placeholder with a panel picker. It must exist before any extension's
 * panels are known (a fresh pane, a layout still loading). Every other panel is an extension's (the shell's own
 * tools are the `shell` extension, ext/shell).
 */
import van from 'vanjs-core';
import { throttle, iconEl } from '@studio/ui-kit';
import { t } from '@studio/i18n';

const { div, span, button } = van.tags;

const empty = {
  mount(el, ctx) {
    const rev = van.state(0);
    ctx.kv.watch('panel.>', throttle(() => rev.val++, 200));
    van.add(
      el,
      div(
        { class: 'bi-empty' },
        div({ class: 'bi-empty-head' }, div({ class: 'bi-empty-title' }, t('empty.title')), div({ class: 'bi-empty-sub' }, t('empty.sub'))),
        () =>
          div(
            { class: 'bi-empty-grid', 'data-rev': rev.val },
            ctx
              .listPanels()
              .filter((d) => d.id !== 'shell/empty')
              .map((d) =>
                button(
                  { class: 'bi-empty-item', title: d.description ?? '', onclick: () => ctx.replaceWith(d.id) },
                  span({ class: 'bi-empty-ico' }, iconEl(d.icon ?? 'panel', { size: 18 })),
                  span({ class: 'bi-empty-name' }, d.title),
                  span({ class: 'bi-empty-group' }, d.group ?? ''),
                ),
              ),
          ),
      ),
    );
  },
};

export const builtinPanels = [{ id: 'shell/empty', titleKey: 'panel.empty', icon: 'empty', module: empty }];
