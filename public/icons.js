/**
 * The one monochrome line-icon set shared by the shell, panels and menus.
 *
 * `icon(name)` returns an SVG. `iconEl(value)` also accepts the legacy single-character glyphs
 * used by older manifests/panels, so third-party panels keep rendering while built-ins move to
 * semantic names. This module must stay browser-safe at import time (no document/customElements
 * work at top level): schema-form and Node-side tests import it too.
 */

// ───────────────────────── icons ─────────────────────────
// One monochrome line set for the whole shell and every panel. Names are semantic (`clock`,
// `sources`, `play`), so manifests and panel defs stop carrying one-off glyphs. The old glyphs still
// resolve through GLYPH_ICONS: third-party panels keep working while the built-ins move to names.
const ICONS = {
  panel: '<rect x="3" y="4" width="18" height="16"/><path d="M3 9h18"/>',
  // A drag handle (sortable rows, public/reorder.js): six filled dots.
  grip: '<g fill="currentColor" stroke="none"><circle cx="9" cy="6" r="1.6"/><circle cx="15" cy="6" r="1.6"/><circle cx="9" cy="12" r="1.6"/><circle cx="15" cy="12" r="1.6"/><circle cx="9" cy="18" r="1.6"/><circle cx="15" cy="18" r="1.6"/></g>',
  empty: '<rect x="3" y="3" width="18" height="18" stroke-dasharray="2 3"/><path d="M9 12h6"/>',
  clock: '<circle cx="12" cy="12" r="8.5"/><path d="M12 7v5l3.2 2"/>',
  bus: '<path d="M2.5 12h4l2.2-6 4.6 12 2.4-6h6"/>',
  kv: '<ellipse cx="12" cy="5.5" rx="8" ry="3"/><path d="M4 5.5v13c0 1.7 3.6 3 8 3s8-1.3 8-3v-13"/><path d="M4 12c0 1.7 3.6 3 8 3s8-1.3 8-3"/>',
  health: '<path d="M20.4 5.6a5 5 0 0 0-7.1 0L12 6.9l-1.3-1.3a5 5 0 0 0-7.1 7.1L12 21l8.4-8.3a5 5 0 0 0 0-7.1Z"/>',
  extensions: '<rect x="3" y="3" width="7" height="7"/><rect x="14" y="3" width="7" height="7"/><rect x="3" y="14" width="7" height="7"/><rect x="14" y="14" width="7" height="7"/>',
  displays: '<rect x="2.5" y="4" width="19" height="13"/><path d="M8 21h8M12 17v4"/>',
  web: '<circle cx="12" cy="12" r="9"/><path d="M3 12h18"/><path d="M12 3c2.5 2.6 3.8 5.7 3.8 9S14.5 18.4 12 21c-2.5-2.6-3.8-5.7-3.8-9S9.5 5.6 12 3Z"/>',
  chat: '<path d="M21 12a8 8 0 0 1-8 8H7l-4 3v-5.5A8 8 0 0 1 3 12a8 8 0 0 1 8-8h2a8 8 0 0 1 8 8Z"/><path d="M8 10h8M8 14h5"/>',
  send: '<path d="m3 11 18-8-8 18-2.5-7.5L3 11Z"/><path d="M21 3 10.5 13.5"/>',
  actions: '<path d="M13 2 4 14h7l-1 8 9-12h-7l1-8Z"/>',
  lyrics: '<path d="M9 18V5l11-2v13"/><circle cx="6" cy="18" r="3"/><circle cx="17" cy="16" r="3"/>',
  bible: '<path d="M2.5 4.5H9a3 3 0 0 1 3 3V21a3 3 0 0 0-3-3H2.5Z"/><path d="M21.5 4.5H15a3 3 0 0 0-3 3V21a3 3 0 0 1 3-3h6.5Z"/>',
  library: '<path d="M4 4h4v16H4zM10 4h4v16h-4z"/><path d="m16 4 4 15"/>',
  faders: '<path d="M4 4v16M12 4v16M20 4v16"/><path d="M2 9h4M10 15h4M18 7h4"/>',
  media: '<rect x="3" y="4" width="18" height="16"/><circle cx="8.5" cy="9" r="1.5"/><path d="m21 15-5-5L5 20"/>',
  grid: '<rect x="3" y="3" width="18" height="18"/><path d="M3 9h18M3 15h18M9 3v18M15 3v18"/>',
  sources: '<path d="m12 2 9 5-9 5-9-5 9-5Z"/><path d="m3 12 9 5 9-5"/><path d="m3 17 9 5 9-5"/>',
  sliders: '<path d="M4 6h9M4 12h5M4 18h7"/><circle cx="17" cy="6" r="2"/><circle cx="13" cy="18" r="2"/><path d="M19 8v4M15 16v-4"/>',
  compositor: '<path d="M8 3H3v5M16 3h5v5M8 21H3v-5M16 21h5v-5"/><rect x="8" y="8" width="8" height="8"/>',
  preview: '<rect x="3" y="4" width="18" height="16"/><path d="m10 9 5 3-5 3V9Z"/>',
  // A lamp and its beam: the rig in 3D.
  stage: '<path d="M9 3h6v4H9Z"/><path d="M9.5 7 4 20h16L14.5 7"/>',
  camera: '<rect x="2.5" y="6.5" width="12.5" height="11"/><path d="m15 10.5 6.5-3.5v10L15 13.5"/>',
  haze: '<path d="M4 8c2-1.6 4-1.6 6 0s4 1.6 6 0 3-1.6 4-1M4 13c2-1.6 4-1.6 6 0s4 1.6 6 0 3-1.6 4-1M4 18c2-1.6 4-1.6 6 0s4 1.6 6 0 3-1.6 4-1"/>',
  exposure: '<circle cx="12" cy="12" r="4"/><path d="M12 3v2.5M12 18.5V21M3 12h2.5M18.5 12H21M5.6 5.6l1.8 1.8M16.6 16.6l1.8 1.8M18.4 5.6l-1.8 1.8M7.4 16.6l-1.8 1.8"/>',
  rundown: '<path d="M8 6h13M8 12h13M8 18h13"/><path d="M3.5 6h.01M3.5 12h.01M3.5 18h.01"/>',
  cue: '<path d="M5 15s1.5-1 4-1 4.5 2 7 2 4-1 4-1V4s-1.5 1-4 1-4.5-2-7-2-4 1-4 1v18"/>',
  list: '<path d="M8 6h13M8 12h13M8 18h13"/><path d="M3.5 6h.01M3.5 12h.01M3.5 18h.01"/>',
  playlist: '<path d="M4 6h16M4 12h7M4 18h7"/><path d="M14 11v9l7-4.5-7-4.5Z" fill="currentColor" stroke="none"/>',
  search: '<circle cx="11" cy="11" r="7"/><path d="m20 20-4.2-4.2"/>',
  zoomIn: '<circle cx="11" cy="11" r="7"/><path d="m20 20-4.2-4.2M11 8v6M8 11h6"/>',
  zoomOut: '<circle cx="11" cy="11" r="7"/><path d="m20 20-4.2-4.2M8 11h6"/>',
  settings: '<circle cx="12" cy="12" r="3"/><path d="M19.4 15a1.7 1.7 0 0 0 .3 1.9l.1.1-2.1 2.1-.1-.1a1.7 1.7 0 0 0-1.9-.3 1.7 1.7 0 0 0-1 1.6V21h-3v-.7a1.7 1.7 0 0 0-1-1.6 1.7 1.7 0 0 0-1.9.3l-.1.1-2.1-2.1.1-.1a1.7 1.7 0 0 0 .3-1.9 1.7 1.7 0 0 0-1.6-1H3v-3h.7a1.7 1.7 0 0 0 1.6-1 1.7 1.7 0 0 0-.3-1.9l-.1-.1 2.1-2.1.1.1a1.7 1.7 0 0 0 1.9.3 1.7 1.7 0 0 0 1-1.6V3h3v.7a1.7 1.7 0 0 0 1 1.6 1.7 1.7 0 0 0 1.9-.3l.1-.1 2.1 2.1-.1.1a1.7 1.7 0 0 0-.3 1.9 1.7 1.7 0 0 0 1.6 1h.7v3h-.7a1.7 1.7 0 0 0-1.6 1Z"/>',
  splitH: '<rect x="3" y="4" width="18" height="16"/><path d="M12 4v16"/>',
  splitV: '<rect x="3" y="4" width="18" height="16"/><path d="M3 12h18"/>',
  maximize: '<path d="M8 3H3v5M16 3h5v5M8 21H3v-5M16 21h5v-5"/>',
  restore: '<rect x="3" y="3" width="13" height="13"/><path d="M8 21h13V8"/>',
  close: '<path d="m6 6 12 12M18 6 6 18"/>',
  more: '<circle cx="5" cy="12" r="1.4" fill="currentColor" stroke="none"/><circle cx="12" cy="12" r="1.4" fill="currentColor" stroke="none"/><circle cx="19" cy="12" r="1.4" fill="currentColor" stroke="none"/>',
  plus: '<path d="M12 5v14M5 12h14"/>',
  minus: '<path d="M5 12h14"/>',
  check: '<path d="m4 12 5 5L20 6"/>',
  edit: '<path d="M12 20h9"/><path d="M16.5 3.5a2.1 2.1 0 0 1 3 3L8 18l-4 1 1-4Z"/>',
  chevronDown: '<path d="m6 9 6 6 6-6"/>',
  chevronRight: '<path d="m9 18 6-6-6-6"/>',
  chevronLeft: '<path d="m15 18-6-6 6-6"/>',
  chevronUp: '<path d="m6 15 6-6 6 6"/>',
  arrowUp: '<path d="M12 19V5M5 12l7-7 7 7"/>',
  arrowDown: '<path d="M12 5v14M19 12l-7 7-7-7"/>',
  arrowLeft: '<path d="M19 12H5M12 19l-7-7 7-7"/>',
  arrowRight: '<path d="M5 12h14M12 5l7 7-7 7"/>',
  follow: '<path d="M3 12h11M9 7l5 5-5 5M19 5v14"/>',
  play: '<path d="M8 5v14l11-7L8 5Z" fill="currentColor" stroke="none"/>',
  pause: '<rect x="7" y="5" width="3.5" height="14" fill="currentColor" stroke="none"/><rect x="13.5" y="5" width="3.5" height="14" fill="currentColor" stroke="none"/>',
  stop: '<rect x="6" y="6" width="12" height="12" fill="currentColor" stroke="none"/>',
  record: '<circle cx="12" cy="12" r="6" fill="currentColor" stroke="none"/>',
  refresh: '<path d="M21 4v6h-6"/><path d="M20.5 9A8.5 8.5 0 1 1 18 4.7"/>',
  reset: '<path d="M3.5 12A8.5 8.5 0 1 0 6 6L3 9"/><path d="M3 4v5h5"/>',
  undo: '<path d="M9 14 4 9l5-5"/><path d="M4 9h10a6 6 0 0 1 0 12h-4"/>',
  redo: '<path d="m15 14 5-5-5-5"/><path d="M20 9H10a6 6 0 0 0 0 12h4"/>',
  trash: '<path d="M3 6h18M8 6V4h8v2M19 6l-1 15H6L5 6M10 11v6M14 11v6"/>',
  external: '<path d="M18 13v6a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V8a2 2 0 0 1 2-2h6"/><path d="M15 3h6v6M10 14 21 3"/>',
  star: '<path d="m12 2 3.1 6.3 6.9 1-5 4.9 1.2 6.8-6.2-3.3L5.8 21 7 14.2 2 9.3l6.9-1L12 2Z"/>',
  link: '<path d="M10 13a5 5 0 0 0 7.5.5l3-3a5 5 0 0 0-7-7l-1.7 1.7"/><path d="M14 11a5 5 0 0 0-7.5-.5l-3 3a5 5 0 0 0 7 7l1.7-1.7"/>',
  unlink: '<path d="m3 3 18 18"/><path d="M10 13a5 5 0 0 0 7.5.5l3-3a5 5 0 0 0-7-7l-1.7 1.7"/><path d="M14 11a5 5 0 0 0-7.5-.5l-3 3a5 5 0 0 0 7 7l1.7-1.7"/>',
  upload: '<path d="M21 15v4a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-4"/><path d="m17 8-5-5-5 5M12 3v12"/>',
  download: '<path d="M21 15v4a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-4"/><path d="m7 10 5 5 5-5M12 15V3"/>',
  copy: '<rect x="9" y="9" width="13" height="13"/><path d="M5 15H4a2 2 0 0 1-2-2V4a2 2 0 0 1 2-2h9a2 2 0 0 1 2 2v1"/>',
  expand: '<path d="M15 3h6v6M9 21H3v-6M21 3l-7 7M3 21l7-7"/>',
  collapse: '<path d="M4 14h6v6M20 10h-6V4M14 10l7-7M3 21l7-7"/>',
  fit: '<path d="M8 3H5a2 2 0 0 0-2 2v3M16 3h3a2 2 0 0 1 2 2v3M8 21H5a2 2 0 0 1-2-2v-3M16 21h3a2 2 0 0 0 2-2v-3"/>',
  fullscreen: '<path d="M8 3H3v5M16 3h5v5M8 21H3v-5M16 21h5v-5"/>',
  folder: '<path d="M3 6a2 2 0 0 1 2-2h5l2 3h7a2 2 0 0 1 2 2v9a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2Z"/>',
  crosshair: '<circle cx="12" cy="12" r="7"/><path d="M12 2v4M12 18v4M2 12h4M18 12h4"/>',
  warning: '<path d="M12 3 2.5 20h19L12 3Z"/><path d="M12 9v5M12 17.5v.5"/>',
  help: '<circle cx="12" cy="12" r="9"/><path d="M9.4 9.4a2.7 2.7 0 1 1 4 2.4c-.9.5-1.4 1-1.4 2M12 16.6v.4"/>',
  info: '<circle cx="12" cy="12" r="9"/><path d="M12 11v6M12 7.5v.5"/>',
  dot: '<circle cx="12" cy="12" r="4" fill="currentColor" stroke="none"/>',
  square: '<rect x="5" y="5" width="14" height="14" fill="currentColor" stroke="none"/>',
  tiles: '<rect x="3" y="4" width="18" height="16"/><path d="M12 4v16M12 12h9"/>',
  tabs: '<rect x="3" y="4" width="18" height="16"/><path d="M3 9h18M8 4v5M14 4v5"/>',
  loop: '<path d="m17 2 4 4-4 4"/><path d="M3 11V9a4 4 0 0 1 4-4h14"/><path d="m7 22-4-4 4-4"/><path d="M21 13v2a4 4 0 0 1-4 4H3"/>',
  volume: '<path d="M11 5 6 9H2v6h4l5 4V5Z"/><path d="M15.5 8.5a5 5 0 0 1 0 7"/><path d="M18.5 5.5a9 9 0 0 1 0 13"/>',
  eye: '<path d="M2 12s3.5-7 10-7 10 7 10 7-3.5 7-10 7S2 12 2 12Z"/><circle cx="12" cy="12" r="3"/>',
  eyeOff: '<path d="M10.6 5.1A10 10 0 0 1 12 5c6.5 0 10 7 10 7a17 17 0 0 1-2.2 3.1M6.6 6.6C3.9 8.4 2 12 2 12s3.5 7 10 7a9.7 9.7 0 0 0 5.4-1.6M9.9 9.9a3 3 0 0 0 4.2 4.2M2 2l20 20"/>',
  headphones: '<path d="M3 18v-6a9 9 0 0 1 18 0v6"/><path d="M3 14h4v7H3zM17 14h4v7h-4z"/>',
  volumeOff: '<path d="M11 5 6 9H2v6h4l5 4V5Z"/><path d="m16 9 5 6M21 9l-5 6"/>',
  arrowLeftRight: '<path d="M3 12h18M7 8l-4 4 4 4M17 8l4 4-4 4"/>',
  arrowUpDown: '<path d="M12 3v18M8 7l4-4 4 4M8 17l4 4 4-4"/>',
  crop: '<path d="M6 2v16h16M2 6h16v16"/>',
  frame: '<rect x="3" y="6" width="18" height="12"/>',
  framePortrait: '<rect x="6" y="3" width="12" height="18"/>',
  skipBack: '<path d="M19 20 9 12l10-8v16Z" fill="currentColor" stroke="none"/><path d="M5 19V5"/>',
  labels: '<path d="M4 5h16M4 12h10M4 19h13"/>',
  circle: '<circle cx="12" cy="12" r="8"/>',
  lock: '<rect x="4" y="10.5" width="16" height="10"/><path d="M8 10.5V7a4 4 0 0 1 8 0v3.5"/>',
  unlock: '<rect x="4" y="10.5" width="16" height="10"/><path d="M8 10.5V7a4 4 0 0 1 7.9-1"/>',
};

// Friendly aliases for names third-party panels tend to guess.
Object.assign(ICONS, {
  music: ICONS.lyrics,
  image: ICONS.media,
  database: ICONS.kv,
  monitor: ICONS.displays,
  screen: ICONS.displays,
  pulse: ICONS.bus,
  book: ICONS.bible,
  heart: ICONS.health,
  bolt: ICONS.actions,
  gear: ICONS.settings,
  layout: ICONS.compositor,
});

const GLYPH_ICONS = {
  '⌫': 'trash', '↺': 'reset', '⟲': 'reset', '↻': 'refresh', '⟳': 'refresh', '▶': 'play', '▷': 'play', '❚❚': 'pause', '●': 'record',
  '■': 'stop', '★': 'star', '☆': 'star', '↗': 'external', '⊞': 'expand', '⊟': 'collapse', '×': 'close', '✕': 'close',
  '＋': 'plus', '+': 'plus', '−': 'minus', '▲': 'arrowUp', '▼': 'arrowDown', '◀': 'chevronLeft',
  '◫': 'splitH', '⛶': 'maximize', '⧉': 'copy', '⌖': 'crosshair', '⇪': 'upload', '◉': 'dot',
  '▪': 'dot', '▣': 'displays', '☰': 'list', '⌕': 'search', '⚙': 'settings', '♪': 'lyrics',
  '♫': 'lyrics', '✝': 'bible', '◐': 'faders', '▦': 'grid', '▤': 'media', '≋': 'bus', '⌸': 'kv',
  '♥': 'health', '◌': 'empty', '◷': 'clock', '⌂': 'web', '⌘': 'actions', '⚠': 'warning', 'ⓘ': 'info',
  'i': 'info', '▸': 'chevronRight', '✎': 'edit', '✛': 'crosshair', '↔': 'arrowLeftRight', '↕': 'arrowUpDown',
  '✂': 'crop', '⏱': 'clock', '⋯': 'more', '⇠': 'arrowLeft', '▧': 'grid', '▭': 'frame', '▯': 'framePortrait',
  '○': 'circle', '‹': 'chevronLeft', '¶': 'labels', '⏮': 'skipBack', '✚': 'plus', '⌁': 'actions',
};

/** A monochrome SVG icon by semantic name (or a legacy glyph), or of an extension's own line drawing (`{ body }`). */
export function icon(name, { size = 14, className = '' } = {}) {
  const body = name?.body ?? ICONS[GLYPH_ICONS[name] ?? name] ?? ICONS.panel;
  const el = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
  const sizeText = String(size);
  el.setAttribute('viewBox', '0 0 24 24');
  el.setAttribute('width', sizeText);
  el.setAttribute('height', sizeText);
  el.setAttribute('fill', 'none');
  el.setAttribute('stroke', 'currentColor');
  el.setAttribute('stroke-width', '1.7');
  el.setAttribute('stroke-linecap', 'round');
  el.setAttribute('stroke-linejoin', 'round');
  el.setAttribute('class', `sc-ico${className ? ` ${className}` : ''}`);
  el.setAttribute('aria-hidden', 'true');
  el.setAttribute('focusable', 'false');
  el.innerHTML = body;
  return el;
}

/** Icon for a def/button value: an icon name, an old glyph, a Node, or a literal text label. */
export function iconEl(value, opts) {
  if (value instanceof Node) return value;
  if (value == null || value === '') return document.createElement('span');
  const name = GLYPH_ICONS[value] ?? value;
  if (ICONS[name]) return icon(name, opts);
  const el = document.createElement('span');
  el.className = 'sc-glyph';
  el.textContent = String(value);
  el.setAttribute('aria-hidden', 'true');
  return el;
}
