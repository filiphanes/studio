/**
 * Multiview layouts and labels. Pure: no bus, no KV, no DOM, no clock.
 *
 *   LAYOUTS['2x2']          the cell rectangles of every layout, normalized to the output frame
 *   layoutCells('1+4')      the same list (a cell is `{ x, y, width, height }` in 0..1)
 *   isLayout('3x3')         whether the name is one of the layouts
 *   layoutNames             the layout names in menu order
 *   resolveLayout('auto', 5) the layout that is drawn: the named one, or for `auto` the equal grid that holds them all
 *   isMultiview(record)     whether a channel record is a multiview (its field `multiview` names a layout)
 *   producerLabel(producer) a cell's label: the input's or routed channel's name, else the producer type
 *
 * A channel whose record says `multiview` is kept by the backend: input n is on layer n, in the operator's order,
 * and an input that is added, removed, renamed or moved changes the picture at once.
 *
 * The `grid` command writes cell n to layer n (`playout/<c>/layer/<n>`) and uses these rectangles for the
 * layer's `transform`; the Multiview panel draws its hit regions from the same list, and overlay.html reads the
 * transforms and labels the command wrote (it never needs the layout itself).
 *
 * Geometry. Cell 1 is the main cell of the composite layouts. The counts are unique per layout (4, 9, 16, 5, 6,
 * 10), so the panel can tell a layout from the number of cell layers:
 *
 *   2x2   four equal quadrants           3x3   nine equal cells             4x4   sixteen equal cells
 *   1+4   a 2/3 × 1 cell, four 1/3 × 1/4 cells in a column at its right
 *   1+5   a 2/3 × 1 cell, five 1/3 × 1/5 cells in a column at its right
 *   2+8   two 2/3 × 1/2 cells stacked at the left, eight 1/6 × 1/4 cells in a 2 × 4 block at the right
 *
 * A layer 17 (`OVERLAY_LAYER`) carries the overlay page above the cells and below the stinger layer 2000, and
 * below the switcher's default key layers (20, 30) and black layer (1000).
 * A monitor (`Browser windows` → the channel's `view` output, i.e. `view.html?channel=<c>`) shows the same channel
 * with the grid and the overlay composited by the engine; the Multiview panel shows that same WHEP picture.
 */

const isObj = (v) => v != null && typeof v === 'object' && !Array.isArray(v);

/** The layer that carries `overlay.html` when a grid is built with `overlay: true` (cells are 1…16, the stinger owns 2000+). */
export const OVERLAY_LAYER = 17;

/** The transform of a full-frame layer (the overlay page, and the default of a layer with no transform). */
export const FULL_FRAME = Object.freeze({ x: 0, y: 0, width: 1, height: 1, opacity: 1 });

const cell = (x, y, width, height) => Object.freeze({ x, y, width, height });

/** An `columns × rows` grid of equal cells, left to right, top to bottom. */
function grid(columns, rows) {
  const cells = [];
  for (let row = 0; row < rows; row += 1) {
    for (let column = 0; column < columns; column += 1) {
      cells.push(cell(column / columns, row / rows, 1 / columns, 1 / rows));
    }
  }
  return Object.freeze(cells);
}

/** A column of `count` equal small cells at the right of a main cell that takes `mainWidth` of the frame. */
function mainAndColumn(mainWidth, count) {
  const cells = [cell(0, 0, mainWidth, 1)];
  for (let i = 0; i < count; i += 1) cells.push(cell(mainWidth, i / count, 1 - mainWidth, 1 / count));
  return Object.freeze(cells);
}

/** Two main cells stacked at the left, and `count` small cells in a 2 × (count / 2) block at the right. */
function twoAndBlock(count) {
  const mainWidth = 2 / 3;
  const cells = [cell(0, 0, mainWidth, 1 / 2), cell(0, 1 / 2, mainWidth, 1 / 2)];
  const rows = count / 2;
  for (let row = 0; row < rows; row += 1) {
    for (let column = 0; column < 2; column += 1) {
      cells.push(cell(mainWidth + column * (1 - mainWidth) / 2, row / rows, (1 - mainWidth) / 2, 1 / rows));
    }
  }
  return Object.freeze(cells);
}

/** The layouts `2x2`, `3x3`, `4x4`, `1+4`, `1+5`, `2+8`, as frozen arrays of frozen normalized rects. */
export const LAYOUTS = Object.freeze({
  '2x2': grid(2, 2),
  '3x3': grid(3, 3),
  '4x4': grid(4, 4),
  '1+4': mainAndColumn(2 / 3, 4),
  '1+5': mainAndColumn(2 / 3, 5),
  '2+8': twoAndBlock(8),
});

/** The layout names in menu order (the same order as the layouts: grids, then one main cell, then two). */
export const layoutNames = Object.freeze(Object.keys(LAYOUTS));

/** Whether `name` is one of the layouts (an own key, so `constructor` is not one). */
export const isLayout = (name) => typeof name === 'string' && Object.prototype.hasOwnProperty.call(LAYOUTS, name);

/**
 * The normalized cells of a layout, or null for an unknown name. The rectangles are the module's frozen ones:
 * treat them as read-only (`grid` and the panel only read them).
 */
export function layoutCells(name) {
  return isLayout(name) ? LAYOUTS[name] : null;
}

/** How many cells a layout has, or 0 for an unknown name. */
export const cellCount = (name) => (isLayout(name) ? LAYOUTS[name].length : 0);


/** The layout of a multiview that follows the number of its inputs. */
export const AUTO_LAYOUT = 'auto';

/** The equal grids `auto` picks from, smallest first: adding an input never makes another one the big one. */
const AUTO_LAYOUTS = ['2x2', '3x3', '4x4'];

/** The layout that is drawn for `count` inputs: a named one as it is, anything else the smallest equal grid that fits. */
export const resolveLayout = (name, count) =>
  isLayout(name) ? name : (AUTO_LAYOUTS.find((layout) => cellCount(layout) >= count) ?? AUTO_LAYOUTS.at(-1));

/** Whether a channel record is a multiview: the backend owns its layers 1…17. */
export const isMultiview = (record) => isObj(record) && (record.multiview === AUTO_LAYOUT || isLayout(record.multiview));

/** Whether a producer is the multiview overlay page (`overlay.html`, with any query): it must not label itself. */
export const isOverlayPage = (producer) =>
  isObj(producer) && producer.type === 'page' && typeof producer.url === 'string' && /(^|\/)overlay\.html(?:[?#]|$)/.test(producer.url);

/**
 * The label of a producer's cell: the input's `name` (`playout/input/<i>`), the routed channel's `name`
 * (`channel/playout/<c>`), or the producer type when the record has no name. Never a raw id while a name
 * exists. `lookups` are the owners' records: `inputName(id)` and `channelName(id)` return a record's name or
 * null (the backend reads its snapshot, the panel its watches).
 */
export function producerLabel(producer, { inputName = null, channelName = null } = {}) {
  if (!isObj(producer)) return '';
  const name = (record) => (typeof record === 'string' && record ? record : null);
  if (producer.type === 'input') {
    const label = name(inputName?.(producer.input));
    return label ?? (typeof producer.input === 'string' && producer.input ? producer.input : 'input');
  }
  if (producer.type === 'route') {
    const label = name(channelName?.(producer.channel));
    return label ?? (typeof producer.channel === 'string' && producer.channel ? producer.channel : 'route');
  }
  return typeof producer.type === 'string' && producer.type ? producer.type : '';
}

/** Alias: a cell's label from its producer. */
/** The layout's cell index (0-based) at a normalized point, or -1 (for tests and hit-testing helpers). */
export function cellAt(name, x, y) {
  const cells = layoutCells(name);
  if (!cells || !(x >= 0 && x <= 1 && y >= 0 && y <= 1)) return -1;
  return cells.findIndex((r) => x >= r.x && x <= r.x + r.width && y >= r.y && y <= r.y + r.height);
}
