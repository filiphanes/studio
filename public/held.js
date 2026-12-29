/**
 * What holds a value now, for the controls that show one (docs/MESH.md "Held values"): `held/<key>` says which playbacks do,
 * and here are their names and the ways to end it. One per panel, whoever asks first.
 *
 *   const held = followHeld(ctx);
 *   held.by(key)        [{ id, name }], what covers the others first; empty when nothing holds the key
 *   held.title(key)     "Held by Duck": a tooltip, '' when nothing does
 *   held.menu(key)      items for a menu (ui-kit's openMenu, contextMenu): give the key back, keep its value, end a playback
 *   held.on(fn, el)     fn() after any change; ends once `el` has left the page
 *   held.badge(keys)    a small button for the corner of a control (its parent is `position: relative`): there while one of `keys()` is
 *                       held, with the menu
 *   held.mark(el, key)  for a button that has no such corner (a header's): lit while `key()` is held, with the menu as its context menu
 */
import { HELD_PREFIX, heldKey, PLAYBACK_PREFIX } from './playback.js';

const made = new WeakMap(); // a panel's ctx → its own

export function followHeld(ctx) {
  if (made.has(ctx)) return made.get(ctx);
  const { kv, t } = ctx;
  const listeners = new Set(); // { fn, el, seen }
  let queued = false;
  const notify = () => {
    if (queued) return;
    queued = true;
    queueMicrotask(() => {
      queued = false;
      for (const l of [...listeners]) {
        if (l.el?.isConnected) l.seen = true;
        else if (l.seen) {
          listeners.delete(l);
          continue;
        }
        l.fn();
      }
    });
  };
  const records = kv.map(`${HELD_PREFIX}**`, notify);
  const playbacks = kv.map(`${PLAYBACK_PREFIX}*/*`, notify);
  const attempt = (work) => void work().catch((err) => ctx.toast?.(err.message, 'error'));

  const by = (key) => (records.get(key)?.by ?? []).map((id) => ({ id, name: playbacks.get(id)?.name || id })).reverse();
  const on = (fn, el = null) => {
    const l = { fn, el, seen: false };
    listeners.add(l);
    return () => listeners.delete(l);
  };
  const held = {
    by,
    on,
    title: (key) => (by(key).length ? t('held.by', { names: by(key).map((x) => x.name).join(', ') }) : ''),
    menu(key) {
      const holders = by(key);
      if (!holders.length) return [];
      return [
        { icon: 'undo', label: t('held.back'), title: held.title(key), onClick: () => attempt(() => kv.delete(heldKey(key))) },
        {
          icon: 'check',
          label: t('held.keep'),
          onClick: () =>
            attempt(async () => {
              await kv.put(heldKey(key), { under: await kv.fetch(key) }, { merge: true });
              await kv.delete(heldKey(key));
            }),
        },
        ...holders.map(({ id, name }) => ({ icon: 'stop', label: t('held.end', { name }), onClick: () => attempt(() => kv.put(`${PLAYBACK_PREFIX}${id}`, { releasedAt: Math.round(ctx.bus.now()) }, { merge: true })) })),
      ];
    },
    badge(keys) {
      const { h, iconEl, openMenu } = ctx.ui;
      const which = () => keys().find((key) => by(key).length);
      const el = h('button', { type: 'button', class: 'sc-held', hidden: true }, iconEl('undo', { size: 11 }));
      const update = () => {
        const key = which();
        el.hidden = !key;
        if (!key) return;
        el.title = held.title(key);
        el.setAttribute('aria-label', el.title);
      };
      el.addEventListener('click', (e) => {
        e.stopPropagation();
        openMenu(el, held.menu(which()), { fromKeyboard: e.detail === 0 });
      });
      on(update, el);
      update();
      return { el, update };
    },
    mark(el, key) {
      const own = el.title;
      let shown = '';
      const update = () => {
        const title = held.title(key());
        if (title === shown) return;
        el.classList.toggle('is-held', !!title);
        el.title = title ? `${own}\n${title}` : own;
        shown = title;
      };
      ctx.ui.contextMenu(el, () => held.menu(key()));
      on(update, el);
      update();
      return { update };
    },
  };
  made.set(ctx, held);
  return held;
}
