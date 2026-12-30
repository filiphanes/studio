/**
 * The image fields of the show (`x-ui.widget: "dmxImage"`): what a value shows, and the picker that chooses one. A value
 * is `icon:<name>` or `gobo:<name>` (lib/icons.js), a file uploaded into files/dmx/media/, or a URL.
 * `x-ui.pictures` names the set the picker lists first; a gobo wheel (`gobo`) takes gobos and files only.
 * Every function takes the panel's ctx; nothing here keeps state of its own.
 */
import { icon, markPickerDismissed, pickerDismissed, placePicker } from '@studio/ui-kit';
import { SETS, goboUrl, symbolOf } from './icons.js';

/** The URL of an image: `/files/…` and absolute URLs as they are, the engine's `/media/x` and bare names in files/dmx/. '' for a symbol. */
export function imageUrl(ctx, v) {
  if (typeof v !== 'string' || !v || v.startsWith('icon:')) return '';
  if (v.startsWith('gobo:')) return goboUrl(v) ?? '';
  if (/^(https?:|data:|blob:)/.test(v) || v.startsWith('/files/')) return v;
  if (v.startsWith('/media/')) return ctx.files.url(v.slice(1));
  if (v.startsWith('/')) return v;
  return ctx.files.url(v);
}

/** An image as an element: a symbol in the text color, or an `<img>`; null when there is none. */
export function picture(ctx, v, className = '') {
  const body = symbolOf(v);
  if (body) return icon({ body }, { size: 24, className });
  const src = imageUrl(ctx, v);
  return src ? ctx.ui.h('img', { class: className, src, alt: '', loading: 'lazy' }) : null;
}

/** An image's name: its label in the catalog, else the file's name. */
function pictureName(t, v) {
  if (!v) return t('image.none');
  const text = String(v);
  const [set, name] = text.split(':');
  return set === 'icon' || set === 'gobo' ? t(`${set}s.${name}`) : decodeURIComponent(text.split('/').pop());
}

/** Pick a file with the browser's picker (resolves the File or null). */
export function pickFile(accept) {
  return new Promise((resolve) => {
    const input = Object.assign(document.createElement('input'), { type: 'file', accept });
    input.addEventListener('change', () => resolve(input.files?.[0] ?? null), { once: true });
    input.addEventListener('cancel', () => resolve(null), { once: true });
    input.click();
  });
}

/** Upload an image into files/dmx/media/ and resolve its URL (what an image field holds). */
async function uploadImage(ctx) {
  const file = await pickFile('image/*');
  if (!file) return null;
  await ctx.files.upload(file, 'media');
  return ctx.files.url(`media/${file.name}`);
}

/**
 * The picker under `anchor`: search, upload, no image, then the sets, `set` first. `onPick(value)` runs once ('' for no
 * image). Typing narrows every set by label; Enter takes the first match, the arrow keys walk the pictures.
 */
export function openPictures(ctx, anchor, { value = '', set = 'fixture', onPick }) {
  const { h, IconBtn } = ctx.ui;
  const t = ctx.t;
  const pick = (v) => {
    pop.hidePopover();
    if (v !== value) onPick(v);
  };
  const upload = async () => {
    try {
      const url = await uploadImage(ctx);
      if (url) pick(url);
    } catch (err) {
      ctx.toast(t('image.failed', { error: err.message }), 'error');
    }
  };
  const search = h('input', { class: 'picker-search', type: 'search', placeholder: t('image.search'), 'aria-label': t('image.search'), autocomplete: 'off', spellcheck: 'false' });
  const seen = new Set(); // a symbol of several sets is listed once
  const sections = (set === 'gobo' ? ['gobo'] : [set, ...Object.keys(SETS).filter((s) => s !== set)]).map((name) => {
    const items = SETS[name].map((id) => `${name === 'gobo' ? 'gobo' : 'icon'}:${id}`).filter((v) => !seen.has(v) && seen.add(v));
    const buttons = items.map((v) => {
      const title = pictureName(t, v);
      return h('button', { type: 'button', class: v === value ? 'dmx-pic active' : 'dmx-pic', title, 'aria-label': title, 'aria-pressed': String(v === value), 'data-value': v, onclick: () => pick(v) }, picture(ctx, v));
    });
    return { title: h('div', { class: 'picker-group' }, t(`image.set.${name}`)), grid: h('div', { class: 'dmx-pics-grid', role: 'group', 'aria-label': t(`image.set.${name}`) }, buttons), buttons };
  });
  const none = h('div', { class: 'picker-empty', hidden: true }, t('image.noMatch'));
  const body = h('div', { class: 'dmx-pics-body' }, sections.flatMap((s) => [s.title, s.grid]), none);
  const pop = h(
    'div',
    { class: 'picker dmx-pics', popover: 'auto', role: 'dialog', 'aria-label': t('image.pick') },
    h('div', { class: 'dmx-pics-bar' }, search, IconBtn({ icon: 'upload', title: t('image.upload'), onClick: upload }), IconBtn({ icon: 'trash', title: t('image.clear'), disabled: !value, onClick: () => pick('') })),
    body,
  );

  const shown = () => sections.flatMap((s) => s.buttons).filter((b) => !b.hidden);
  search.addEventListener('input', () => {
    const q = search.value.trim().toLowerCase();
    for (const s of sections) {
      for (const b of s.buttons) b.hidden = !!q && !b.title.toLowerCase().includes(q);
      s.title.hidden = s.grid.hidden = s.buttons.every((b) => b.hidden);
    }
    none.hidden = shown().length > 0;
  });
  // The keys the picker takes stay in it (they would move a table's or the desk's selection).
  pop.addEventListener('keydown', (e) => {
    e.stopPropagation();
    const all = shown();
    const i = all.indexOf(document.activeElement);
    let next = null;
    if (e.key === 'Escape') pop.hidePopover();
    else if (e.target === search && e.key === 'Enter') all[0]?.click();
    else if (e.target === search && e.key === 'ArrowDown') next = all[0];
    else if (i >= 0 && e.key === 'ArrowRight') next = all[i + 1];
    else if (i >= 0 && e.key === 'ArrowLeft') next = all[i - 1];
    else if (i >= 0 && (e.key === 'ArrowDown' || e.key === 'ArrowUp')) {
      // The picture under or over this one, in the next row there is (a set may end with a short row).
      const at = all[i].getBoundingClientRect();
      const down = e.key === 'ArrowDown';
      const rows = (down ? all.slice(i + 1) : all.slice(0, i).reverse()).map((b) => ({ b, r: b.getBoundingClientRect() })).filter(({ r }) => (down ? r.top > at.top + 1 : r.top < at.top - 1));
      next = rows.filter(({ r }) => r.top === rows[0].r.top).sort((a, b) => Math.abs(a.r.left - at.left) - Math.abs(b.r.left - at.left))[0]?.b ?? (down ? null : search);
    } else return;
    e.preventDefault();
    next?.focus();
  });
  pop.addEventListener('toggle', (e) => {
    if (e.newState !== 'closed') return;
    markPickerDismissed(anchor);
    setTimeout(() => pop.remove(), 200); // after the close transition
  });
  document.body.append(pop);
  pop.showPopover({ source: anchor });
  placePicker(anchor, pop);
  search.focus();
  body.querySelector('.dmx-pic.active')?.scrollIntoView({ block: 'nearest' });
}

/** The `dmxImage` form widget: one button with the picture and its name; it opens the picker. */
export function imageWidget(ctx) {
  const { h } = ctx.ui;
  const widget = ({ schema, value, id, emit, readOnly }) => {
    let current = value;
    const el = h('button', {
      type: 'button',
      id,
      class: 'sc-btn dmx-img',
      disabled: readOnly,
      onclick: () =>
        pickerDismissed(el) || // a click on the button of the open picker closes it
        openPictures(ctx, el, {
          value: current ?? '',
          set: schema?.['x-ui']?.pictures,
          onPick: (v) => {
            set(v);
            emit(v);
          },
        }),
    });
    const set = (v) => {
      current = v;
      const name = pictureName(ctx.t, v);
      el.title = name;
      el.replaceChildren(...[picture(ctx, v), h('span', { class: 'dmx-img-name' }, name)].filter(Boolean));
    };
    set(value);
    return { el, set };
  };
  return Object.assign(widget, { column: 'minmax(70px, 1fr)' }); // beside the name in a list (a gobo wheel)
}
