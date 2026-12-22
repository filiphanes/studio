/**
 * A QR code (ISO/IEC 18004) for a link: bytes, error correction level M, versions 1 to 10 (213 bytes).
 *   qrMatrix(text) → rows of booleans, true is dark        qrSvg(text) → an <svg> string with its quiet zone
 */

/** Level M per version: check bytes per block, then [blocks, data bytes] of each group. */
const BLOCKS = [null, [10, [1, 16]], [16, [1, 28]], [26, [1, 44]], [18, [2, 32]], [24, [2, 43]], [16, [4, 27]], [18, [4, 31]], [22, [2, 38], [2, 39]], [22, [3, 36], [2, 37]], [26, [4, 43], [1, 44]]];
const ALIGN = [null, [], [6, 18], [6, 22], [6, 26], [6, 30], [6, 34], [6, 22, 38], [6, 24, 42], [6, 26, 46], [6, 28, 50]];
const LEVEL_M = 0;

// ── error correction: Reed-Solomon over GF(256), polynomial 0x11d ──

const EXP = new Uint8Array(510);
const LOG = new Uint8Array(256);
for (let i = 0, x = 1; i < 255; i++) {
  EXP[i] = EXP[i + 255] = x;
  LOG[x] = i;
  x = (x << 1) ^ (x & 0x80 ? 0x11d : 0);
}
const times = (a, b) => (a && b ? EXP[LOG[a] + LOG[b]] : 0);

function checkBytes(data, count) {
  let divisor = [1]; // the product of (x − α^i), its highest term first
  for (let i = 0; i < count; i++) divisor = [...divisor, 0].map((c, at) => c ^ times(divisor[at - 1] ?? 0, EXP[i]));
  const rest = [...data, ...new Array(count).fill(0)];
  for (let i = 0; i < data.length; i++) {
    const factor = rest[i];
    for (let at = 0; at <= count; at++) rest[i + at] ^= times(divisor[at], factor);
  }
  return rest.slice(data.length);
}

// ── the bytes, in the order they are drawn ──

function codewords(bytes) {
  const lengthBits = (v) => (v < 10 ? 8 : 16);
  const room = (v) => BLOCKS[v].slice(1).reduce((sum, [blocks, size]) => sum + blocks * size, 0);
  const version = BLOCKS.findIndex((_, v) => v && 4 + lengthBits(v) + bytes.length * 8 <= room(v) * 8);
  if (version < 0) throw new RangeError(`${bytes.length} bytes are too many for a QR code of version 10`);
  let bits = '0100' + bytes.length.toString(2).padStart(lengthBits(version), '0') + [...bytes].map((b) => b.toString(2).padStart(8, '0')).join('');
  bits += '0'.repeat(Math.min(4, room(version) * 8 - bits.length));
  bits = bits.padEnd(Math.ceil(bits.length / 8) * 8, '0');
  const data = bits.match(/.{8}/g).map((b) => parseInt(b, 2));
  for (let pad = 0xec; data.length < room(version); pad ^= 0xec ^ 0x11) data.push(pad);

  const [check, ...groups] = BLOCKS[version];
  const blocks = [];
  let from = 0;
  for (const [count, size] of groups) for (let i = 0; i < count; i++) blocks.push(data.slice(from, (from += size)));
  const mixed = (lists) => Array.from({ length: Math.max(...lists.map((l) => l.length)) }, (_, i) => lists.map((l) => l[i])).flat().filter((b) => b !== undefined);
  return { version, words: [...mixed(blocks), ...mixed(blocks.map((b) => checkBytes(b, check)))] };
}

// ── drawing ──

const MASKS = [
  (x, y) => (x + y) % 2 === 0,
  (x, y) => y % 2 === 0,
  (x) => x % 3 === 0,
  (x, y) => (x + y) % 3 === 0,
  (x, y) => (Math.floor(x / 3) + Math.floor(y / 2)) % 2 === 0,
  (x, y) => ((x * y) % 2) + ((x * y) % 3) === 0,
  (x, y) => (((x * y) % 2) + ((x * y) % 3)) % 2 === 0,
  (x, y) => (((x + y) % 2) + ((x * y) % 3)) % 2 === 0,
];

/** `value` followed by its remainder by `poly`, both of the BCH codes a QR code uses. */
function bch(value, poly, bits) {
  let rest = value << bits;
  for (let i = 31 - Math.clz32(rest); i >= bits; i--) if ((rest >> i) & 1) rest ^= poly << (i - bits);
  return (value << bits) | rest;
}

/** How hard a code is to read: long runs, blocks of one colour, false finders, too much of one colour. */
function penalty(m) {
  const size = m.length;
  const lines = [...m, ...m.map((_, x) => m.map((row) => row[x]))].map((line) => line.map(Number).join(''));
  let score = 0;
  for (const line of lines) {
    for (const [run] of line.matchAll(/0{5,}|1{5,}/g)) score += run.length - 2;
    for (const finder of ['10111010000', '00001011101']) for (let at = line.indexOf(finder); at >= 0; at = line.indexOf(finder, at + 1)) score += 40;
  }
  for (let y = 1; y < size; y++) for (let x = 1; x < size; x++) if (m[y][x] === m[y][x - 1] && m[y][x] === m[y - 1][x] && m[y][x] === m[y - 1][x - 1]) score += 3;
  const dark = m.flat().filter(Boolean).length / size ** 2;
  return score + Math.floor(Math.abs(dark * 100 - 50) / 5) * 10;
}

export function qrMatrix(text) {
  const { version, words } = codewords(new TextEncoder().encode(text));
  const size = 17 + version * 4;
  const grid = Array.from({ length: size }, () => new Array(size).fill(null)); // null: free for data
  const put = (x, y, dark) => {
    if (x >= 0 && y >= 0 && x < size && y < size) grid[y][x] = !!dark;
  };
  /** Rings around a centre: `dark(distance)`. */
  const rings = (cx, cy, radius, dark) => {
    for (let dy = -radius; dy <= radius; dy++) for (let dx = -radius; dx <= radius; dx++) put(cx + dx, cy + dy, dark(Math.max(Math.abs(dx), Math.abs(dy))));
  };
  for (let i = 0; i < size; i++) put(6, i, i % 2 === 0), put(i, 6, i % 2 === 0);
  for (const [x, y] of [[3, 3], [size - 4, 3], [3, size - 4]]) rings(x, y, 4, (d) => d !== 2 && d !== 4);
  const centres = ALIGN[version];
  const last = centres.length - 1;
  for (const [i, x] of centres.entries()) for (const [j, y] of centres.entries()) if (!((i === 0 && (j === 0 || j === last)) || (i === last && j === 0))) rings(x, y, 2, (d) => d !== 1);
  if (version >= 7) {
    const bits = bch(version, 0x1f25, 12);
    for (let i = 0; i < 18; i++) {
      const [near, far] = [Math.floor(i / 3), size - 11 + (i % 3)];
      put(near, far, (bits >> i) & 1);
      put(far, near, (bits >> i) & 1);
    }
  }
  const format = (mask) => {
    const bits = bch((LEVEL_M << 3) | mask, 0x537, 10) ^ 0x5412;
    const bit = (i) => (bits >> i) & 1;
    for (let i = 0; i < 15; i++) {
      // Beside the top left finder, around the timing lines; and again, split between the other two.
      if (i < 8) put(8, i < 6 ? i : i + 1, bit(i));
      else put(i === 8 ? 7 : 14 - i, 8, bit(i));
      if (i < 8) put(size - 1 - i, 8, bit(i));
      else put(8, size - 15 + i, bit(i));
    }
    put(8, size - 8, true);
  };
  format(0); // its place, so that no data goes there

  const free = [];
  for (let right = size - 1, up = true; right >= 1; right -= 2, up = !up) {
    if (right === 6) right = 5; // the timing line has a column of its own
    for (let i = 0; i < size; i++) for (const x of [right, right - 1]) if (grid[up ? size - 1 - i : i][x] === null) free.push([x, up ? size - 1 - i : i]);
  }
  let best = null;
  for (const [mask, flips] of MASKS.entries()) {
    format(mask);
    for (const [i, [x, y]] of free.entries()) grid[y][x] = (((words[i >> 3] ?? 0) >> (7 - (i & 7))) & 1) === 1 !== flips(x, y);
    const score = penalty(grid);
    if (!best || score < best.score) best = { score, grid: grid.map((row) => [...row]) };
  }
  return best.grid;
}

export function qrSvg(text) {
  const m = qrMatrix(text);
  const size = m.length + 8;
  const path = m.flatMap((row, y) => row.map((dark, x) => (dark ? `M${x + 4} ${y + 4}h1v1h-1z` : ''))).join('');
  return `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${size} ${size}" shape-rendering="crispEdges"><path fill="#fff" d="M0 0h${size}v${size}H0z"/><path fill="#000" d="${path}"/></svg>`;
}
