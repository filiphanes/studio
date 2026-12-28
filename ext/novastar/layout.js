/**
 * The cabinets of an LED screen: where each one hangs in the picture and which port and place in the cable it is. Pure, and the
 * same for the backend and the panel.
 *
 *   layout   { cabinets: [{ x, y, width, height, port?, card? }], screen?: { width, height } }   pixels; `screen` is the picture the
 *            cabinets hang in; `port` and `card` count from 1, as printed on the
 *            processor and as NovaLCT shows them. `card` is the place in the port's chain. Without both, the cabinet is not
 *            wired. `sender` (from 1, left out when it is 1) is for processors chained to one another.
 */

/** What a gigabit port carries at 60 Hz and 8 bits per color. */
export const PORT_PIXELS = 650_000;
/** Receiving cards that one port can address. */
export const PORT_CARDS = 1024;
/** The registers hold 16 bits. */
export const MAX_PIXELS = 65_535;

export const senderOf = (c) => c.sender ?? 1;
export const isWired = (c) => c.port > 0 && c.card > 0;
export const pixelsOf = (cabinets) => cabinets.reduce((sum, c) => sum + c.width * c.height, 0);
/** `1/3`: the port of a cabinet as a key, null for one that is not wired. */
export const portKey = (c) => (isWired(c) ? `${senderOf(c)}/${c.port}` : null);
/** What an operator calls a cabinet: `3·12` is card 12 of port 3; the processor is named when it is not the first. */
export const cabinetLabel = (c) => (isWired(c) ? `${senderOf(c) > 1 ? `${senderOf(c)}·` : ''}${c.port}·${c.card}` : '');

const range = (values) => [Math.min(...values), Math.max(...values)];

/** `{ x, y, width, height }` around cabinets, zeros around none. */
export function bounds(cabinets) {
  if (!cabinets.length) return { x: 0, y: 0, width: 0, height: 0 };
  const [x] = range(cabinets.map((c) => c.x));
  const [y] = range(cabinets.map((c) => c.y));
  const [, right] = range(cabinets.map((c) => c.x + c.width));
  const [, bottom] = range(cabinets.map((c) => c.y + c.height));
  return { x, y, width: right - x, height: bottom - y };
}

/** The wired cabinets of every port, in cable order: Map `1/3` → [cabinet]. */
export function chains(cabinets) {
  const out = new Map();
  for (const c of cabinets) if (isWired(c)) out.set(portKey(c), [...(out.get(portKey(c)) ?? []), c]);
  for (const chain of out.values()) chain.sort((a, b) => a.card - b.card);
  return new Map([...out].sort(([a], [b]) => a.localeCompare(b, 'en', { numeric: true })));
}

/** Only the fields a layout has, in one order, so that equal layouts are equal text. */
const plain = (c) => ({ x: c.x, y: c.y, width: c.width, height: c.height, ...(isWired(c) && { ...(senderOf(c) > 1 && { sender: c.sender }), port: c.port, card: c.card }) });
const text = (cabinets) => JSON.stringify(cabinets.map((c) => JSON.stringify(plain(c))).sort());
/** The same cabinets on the same cables, in whatever order they are listed. */
export const sameLayout = (a, b) => text(a ?? []) === text(b ?? []);

/** What of a layout can be sent: the cabinets that have a cable. */
export const wiredOf = (cabinets) => (cabinets ?? []).filter(isWired);
/** The picture a layout is in; one that nobody gave is Full HD, or as large as the cabinets need. */
export function screenSize({ cabinets = [], screen } = {}) {
  if (screen) return screen;
  const { x, y, width, height } = bounds(cabinets);
  return { width: Math.max(1920, x + width), height: Math.max(1080, y + height) };
}

const overlaps = (a, b) => a.x < b.x + b.width && b.x < a.x + a.width && a.y < b.y + b.height && b.y < a.y + a.height;

/**
 * What is wrong with a layout: `[{ code, … }]`. Its wired cabinets can be sent when nothing is wrong with them alone. `ports`: how many
 * the processor has, when known; `screen`: the picture they should be in.
 * The fields are parameters of the panel's text `problem.<code>`; `cabinets` are the indexes it is about.
 */
export function problems(cabinets, { ports = null, screen = null } = {}) {
  const found = [];
  if (!cabinets.length) return [{ code: 'empty', cabinets: [] }];
  const where = (test) => cabinets.flatMap((c, i) => (test(c) ? [i] : []));
  const add = (code, list, more = {}) => list.length && found.push({ code, count: list.length, ...more, cabinets: list });
  const whole = (n, min) => Number.isInteger(n) && n >= min && n <= MAX_PIXELS;
  add('range', where((c) => !(whole(c.x, 0) && whole(c.y, 0) && whole(c.width, 1) && whole(c.height, 1) && c.x + c.width <= MAX_PIXELS && c.y + c.height <= MAX_PIXELS)));
  add('unwired', where((c) => !isWired(c)));
  if (ports) add('port', where((c) => isWired(c) && c.port > ports), { ports });
  for (const [key, chain] of chains(cabinets)) {
    const port = key.replace(/^1\//, '');
    const of = (cards) => where((c) => cards.includes(c));
    const twice = chain.filter((c, i) => chain[i - 1]?.card === c.card || chain[i + 1]?.card === c.card);
    if (twice.length) add('twice', of(twice), { port, card: twice[0].card });
    else {
      const gap = chain.findIndex((c, i) => c.card !== i + 1);
      if (gap >= 0) add('gap', of(chain.slice(gap)), { port, card: gap + 1 });
    }
    if (chain.length > PORT_CARDS) add('cards', of(chain), { port, most: PORT_CARDS });
  }
  const byX = cabinets.map((c, i) => [c, i]).sort(([a], [b]) => a.x - b.x);
  const over = new Set();
  for (const [at, [a, i]] of byX.entries())
    for (let next = at + 1; next < byX.length && byX[next][0].x < a.x + a.width; next++) if (overlaps(a, byX[next][0])) over.add(i).add(byX[next][1]);
  add('overlap', [...over]);
  if (screen) add('outside', where((c) => c.x + c.width > screen.width || c.y + c.height > screen.height), screen);
  return found;
}

/** How full each port is: `[{ key, sender, port, cards, pixels, load }]`, `load` 1 at PORT_PIXELS. More than that is a warning: 30 Hz carries twice as much. */
export const loads = (cabinets) =>
  [...chains(cabinets)].map(([key, chain]) => {
    const pixels = pixelsOf(chain);
    return { key, sender: senderOf(chain[0]), port: chain[0].port, cards: chain.length, pixels, load: pixels / PORT_PIXELS };
  });

// ── editing: each takes the cabinets and returns new ones, in the same order ──

const bare = ({ x, y, width, height }) => ({ x, y, width, height });

/** `cols` × `rows` cabinets of one size, not wired, with the top left one at x, y. */
export const grid = ({ cols, rows, width, height, x = 0, y = 0 }) =>
  Array.from({ length: cols * rows }, (_, i) => ({ x: x + (i % cols) * width, y: y + Math.floor(i / cols) * height, width, height }));

/** Chains without gaps, each in the order it had. */
function closed(cabinets) {
  const card = new Map([...chains(cabinets).values()].flatMap((chain) => chain.map((c, i) => [c, i + 1])));
  return cabinets.map((c) => (card.has(c) && card.get(c) !== c.card ? { ...c, card: card.get(c) } : c));
}

/** Takes the cable off some cabinets, by index; the ones behind them move up. */
export const unwire = (cabinets, indexes) => closed(cabinets.map((c, i) => (indexes.includes(i) ? bare(c) : c)));
/** Without some cabinets. */
export const without = (cabinets, indexes) => closed(cabinets.filter((_, i) => !indexes.includes(i)));

/** Puts cabinets, in this order, at the end of a port's cable, taking them off the one they were on. */
export function wire(cabinets, indexes, port, sender = 1) {
  const free = unwire(cabinets, indexes);
  const from = free.filter((c) => isWired(c) && c.port === port && senderOf(c) === sender).length;
  return free.map((c, i) => {
    const at = indexes.indexOf(i);
    return at < 0 ? c : { ...bare(c), ...(sender > 1 && { sender }), port, card: from + at + 1 };
  });
}

/** Puts some cabinets at the end of one port's cable in a pattern of `autoWire`, however much the port then carries. */
export function wirePattern(cabinets, indexes, pattern, port, sender = 1) {
  const wired = autoWire(indexes.map((i) => cabinets[i]), { ...pattern, ports: Infinity, limit: Infinity });
  const order = indexes.map((index, i) => ({ index, ...wired[i] })).sort((a, b) => a.port - b.port || a.card - b.card);
  return wire(cabinets, order.map(({ index }) => index), port, sender);
}

/** Moves cabinets, by index, but never out of the picture. Those that are outside of `screen` already get no farther. */
export function move(cabinets, indexes, dx, dy, screen = { width: MAX_PIXELS, height: MAX_PIXELS }) {
  const { x, y, width, height } = bounds(indexes.map((i) => cabinets[i]));
  const within = (by, low, size, most) => Math.max(-low, Math.min(by, Math.max(0, most - low - size)));
  const [byX, byY] = [within(dx, x, width, screen.width), within(dy, y, height, screen.height)];
  return byX || byY ? cabinets.map((c, i) => (indexes.includes(i) ? { ...c, x: c.x + byX, y: c.y + byY } : c)) : cabinets;
}

/** The step nearest to dx, dy that puts an edge of the moved cabinets on an edge of another one, or on the picture's, within `reach`. */
export function snap(cabinets, indexes, dx, dy, reach, screen = null) {
  const box = bounds(indexes.map((i) => cabinets[i]));
  const others = cabinets.filter((_, i) => !indexes.includes(i));
  const nearest = (low, size, lines, step) => {
    const steps = lines.flatMap((line) => [line - low, line - low - size]).filter((s) => Math.abs(s - step) <= reach);
    return steps.length ? steps.reduce((a, b) => (Math.abs(b - step) < Math.abs(a - step) ? b : a)) : Math.round(step);
  };
  return [
    nearest(box.x, box.width, [0, ...(screen ? [screen.width] : []), ...others.flatMap((c) => [c.x, c.x + c.width])], dx),
    nearest(box.y, box.height, [0, ...(screen ? [screen.height] : []), ...others.flatMap((c) => [c.y, c.y + c.height])], dy),
  ];
}

// ── the picture that a VX processor scales onto the screen ──

/** What video has; the processor scales any other to the window it is given. */
/** What a processor gets when nobody said another size. */
export const INPUT = { width: 1920, height: 1080 };

/** Puts a picture on the screen `area`: `h` and `v` are 0 for left and top, 0.5 for the middle, 1 for right and bottom. */
export const alignPicture = ({ width, height }, area, h = 0.5, v = 0.5) => ({ x: area.x + Math.round((area.width - width) * h), y: area.y + Math.round((area.height - height) * v), width, height });

/**
 * Where the `input` goes for the cabinets in `area`: they are all inside of it (`fit`), they show all of it (`fill`), it takes their
 * shape (`stretch`), or a pixel of it is a pixel of the screen, from the top left corner (`same`).
 */
export function placePicture(how, area, input = INPUT) {
  if (how === 'same') return { x: 0, y: 0, width: input.width, height: input.height };
  if (how === 'stretch') return alignPicture(area, area);
  const [across, down] = [area.width / input.width, area.height / input.height];
  // An even size, and rounded so that no row of pixels is left out.
  const size = how === 'fit' ? (n) => Math.ceil(n * Math.max(across, down) / 2 - 1e-6) * 2 : (n) => Math.max(2, Math.floor(n * Math.min(across, down) / 2 + 1e-6) * 2);
  return alignPicture({ width: size(input.width), height: size(input.height) }, area);
}

/** Cabinets in rows (or columns): `[[cabinet]]`. One belongs to a line when its middle is within the line's first cabinet. */
function linesOf(cabinets, along) {
  const [across, size, on] = along === 'columns' ? ['x', 'width', 'y'] : ['y', 'height', 'x'];
  const lines = [];
  for (const c of [...cabinets].sort((a, b) => a[across] - b[across])) {
    const line = lines.at(-1);
    if (line && c[across] + c[size] / 2 < line[0][across] + line[0][size]) line.push(c);
    else lines.push([c]);
  }
  return lines.map((line) => line.sort((a, b) => a[on] - b[on]));
}

/**
 * Wires everything anew: the cable enters at `corner` (`bottomLeft`, `topRight`, …), runs `along` rows or columns and turns back at
 * the end of each, or without `snake` starts every one from the same side. A port takes whole lines while they fit in `limit` pixels, and each port begins at the corner's side again.
 * A line that is too much for one port goes on from where the cable is, and is divided. Cabinets that no port is left for stay without a cable.
 */
export function autoWire(cabinets, { corner = 'bottomLeft', along = 'rows', snake = true, ports = 4, sender = 1, limit = PORT_PIXELS } = {}) {
  const lines = linesOf(cabinets, along);
  const [bottom, right] = [corner.startsWith('bottom'), corner.endsWith('Right')];
  if (along === 'columns' ? right : bottom) lines.reverse();
  if (along === 'columns' ? bottom : right) for (const line of lines) line.reverse();
  const placed = new Map();
  let port = 0;
  let load = limit;
  let card = 0;
  let turned = false;
  const next = () => ([port, load, card, turned] = [port + 1, 0, 0, false]);
  const fits = (pixels, cards) => load + pixels <= limit && card + cards <= PORT_CARDS;
  for (const line of lines) {
    const divided = pixelsOf(line) > limit || line.length > PORT_CARDS;
    if (!port || (!divided && !fits(pixelsOf(line), line.length))) next();
    const back = turned;
    for (const c of back ? line.toReversed() : line) {
      if (card && !fits(c.width * c.height, 1)) next();
      if (port <= ports) placed.set(c, { ...(sender > 1 && { sender }), port, card: ++card });
      load += c.width * c.height;
    }
    turned = snake && !back;
  }
  return cabinets.map((c) => ({ ...bare(c), ...placed.get(c) }));
}
