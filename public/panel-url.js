/**
 * The address of a panel as a page (panel.html): the panel, its state, and `kiosk`. The page reads it and rewrites it, and
 * whoever hands a panel to another device writes it, so both sides are here.
 *
 *   panelQuery({ panel, state, kiosk }) → 'panel=audio%2Fmix&layer=…&kiosk=true'      readPanelQuery(search) → the same object
 *
 * State values are JSON where a plain string would be read as something else: the id "1234e567" is no number.
 */
const parsed = (text) => {
  try {
    return JSON.parse(text);
  } catch {
    return text;
  }
};
const written = (value) => (typeof value === 'string' && parsed(value) === value ? value : JSON.stringify(value));

export function panelQuery({ panel = null, state = null, kiosk = false }) {
  const q = new URLSearchParams();
  if (panel) q.set('panel', panel);
  for (const [key, value] of Object.entries(state ?? {})) if (value !== undefined) q.set(key, written(value));
  if (kiosk) q.set('kiosk', 'true');
  return q.toString();
}

export function readPanelQuery(search) {
  const q = new URLSearchParams(search);
  const state = {};
  for (const [key, value] of q) if (key !== 'panel' && key !== 'kiosk') state[key] = parsed(value);
  return { panel: q.get('panel') || null, state: Object.keys(state).length ? state : undefined, kiosk: q.get('kiosk') === 'true' };
}
