/**
 * What only the add menus know about the kinds the manifest enumerates: an icon of their own, and the kinds
 * another panel or the Library creates (so Inputs leaves them out). Their order, values and labels come from
 * the manifest's kind enum and the `kind.<value>` catalog entries.
 */
export const INPUT_KIND_UI = Object.freeze({
  skip: Object.freeze(['page', 'media']),
  icons: Object.freeze({ color: 'square', text: 'labels', shader: 'image' }),
});

export const OUTPUT_KIND_UI = Object.freeze({
  skip: Object.freeze([]),
  icons: Object.freeze({}),
});

/** `[{ kind, icon }]` for the kinds a panel adds, in the manifest's order. */
export function addableKinds(kinds, ui) {
  return (Array.isArray(kinds) ? kinds : [])
    .filter((kind) => !ui.skip.includes(kind))
    .map((kind) => ({ kind, icon: ui.icons[kind] ?? 'plus' }));
}
