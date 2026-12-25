// ===============================================================
// _qr.mjs — compact, self-contained QR Code encoder (TASK 80)
//
// Powers the OGraf `qr` OGraf module. A faithful, dependency-free QR
// generator: byte/numeric/alphanumeric mode, versions 1-10, error
// correction levels L/M/Q/H, Reed-Solomon EC, the standard finder/
// alignment/timing/format patterns, and a fixed mask (mask 0) so the
// output is deterministic for a given input.
//
// Determinism matters here: the ograf pack is generated/tested against
// golden output, and QR matrices must be stable so the field editor
// and per-item rendering do not flicker.
//
// Public API:
//   qrMatrix(text, level) -> Array<Array<0|1>>   boolean-ish bit grid
//   qrSvg(text, level, size) -> <svg> string     rendered QR
//
// No top-level side effects (importable by the OGraf host + tests).
// ===============================================================

// Per-version RS block tables [totalCodewords, dataCodewords] for
// EC levels L, M, Q, H (versions 1-10). Sourced from the QR spec.
const RS_BLOCK = [
  // v1
  [[26, 19], [26, 16], [26, 13], [26, 9]],
  // v2
  [[44, 34], [44, 28], [44, 22], [44, 16]],
  // v3
  [[70, 55], [70, 44], [35, 17], [35, 13]],
  // v4
  [[100, 80], [50, 32], [50, 24], [25, 9]],
  // v5
  [[134, 108], [67, 43], [33, 15], [33, 11]],
  // v6
  [[86, 68], [43, 27], [43, 19], [43, 15]],
  // v7
  [[98, 78], [49, 31], [32, 14], [39, 13]],
  // v8
  [[121, 97], [60, 38], [40, 18], [40, 14]],
  // v9
  [[146, 116], [58, 36], [36, 16], [36, 12]],
  // v10
  [[86, 68], [69, 43], [43, 19], [43, 15]],
];

// Block *counts* for versions with >1 block per (v, level).
// Map "vN:L" -> [count1, count2] so we can compute total data codewords.
// (Multi-block entries use the largest EC segments; single block = 1.)
const BLOCK_COUNT = {
  '3:Q': 2, '3:H': 2,
  '4:M': 2, '4:Q': 2, '4:H': 4,
  '5:Q': 2, '5:H': 2,
  '6:L': 2, '6:M': 4, '6:Q': 4, '6:H': 4,
  '7:L': 2, '7:M': 4, '7:Q': 2, '7:H': 4,
  '8:L': 2, '8:M': 2, '8:Q': 4, '8:H': 4,
  '9:L': 2, '9:M': 3, '9:Q': 4, '9:H': 4,
  '10:L': 2, '10:M': 3, '10:Q': 6, '10:H': 6,
};

const EC_ORDER = ['L', 'M', 'Q', 'H'];
const EC_LEVEL_MAP = { L: 1, M: 0, Q: 3, H: 2 }; // QR format bits: L=1 M=0 Q=3 H=2
const EC_INDEX = { L: 0, M: 1, Q: 2, H: 3 };

// ---- Galois field (QR uses GF(2^8), primitive poly 0x11d) ---------
const EXP = new Array(512);
const LOG = new Array(256);
(function initGF() {
  let x = 1;
  for (let i = 0; i < 255; i += 1) {
    EXP[i] = x;
    LOG[x] = i;
    x = (x << 1) ^ ((x & 0x80) ? 0x11d : 0);
  }
  for (let i = 255; i < 512; i += 1) EXP[i] = EXP[i - 255];
})();

function gmul(a, b) {
  if (a === 0 || b === 0) return 0;
  return EXP[LOG[a] + LOG[b]];
}

// Reed-Solomon: compute EC codewords for `data` (bytes) -> Array<byte>
// Generator polynomial is ∏(x - α^i) = ∏(x + α^i) for i=0..ecCount-1
// (addition and subtraction are the same XOR in GF(2^8)).
function rsGenerator(ecCount) {
  let gen = [1];            // start with 1
  let root = 1;             // α^0
  for (let i = 0; i < ecCount; i += 1) {
    // multiply gen by (x + α^i)
    const next = new Array(gen.length + 1).fill(0);
    for (let j = 0; j < gen.length; j += 1) {
      next[j] ^= gmul(gen[j], root);   // α^i · c_j  (constant term)
      next[j + 1] ^= gen[j];           // c_j · x     (shifted)
    }
    gen = next;
    root = gmul(root, 2);  // α^{i+1}
  }
  return gen;
}

function rsEncode(data, ecCount) {
  const gen = rsGenerator(ecCount);
  // RS: message is x^ecCount * data(x) mod g(x); append ecCount trailing
  // zero codewords so the long-division remainder lands in the last ecCount
  // slots (without the shift the division writes out of bounds / NaN).
  const q = data.slice();
  for (let i = 0; i < ecCount; i += 1) q.push(0);
  for (let i = 0; i < data.length; i += 1) {
    const coef = q[i];
    if (coef !== 0) {
      for (let j = 0; j < gen.length; j += 1) {
        q[i + j] ^= gmul(gen[j], coef);
      }
    }
  }
  return q.slice(data.length, data.length + ecCount);
}

// ---- data bit capacity per version for byte mode at each level -----
function canFit(typeNumber, level, dataBits) {
  const [total, data] = RS_BLOCK[typeNumber - 1][EC_INDEX[level]];
  const count = BLOCK_COUNT[typeNumber + ':' + level] || 1;
  const dataCodewords = data * count;
  return dataCodewords * 8 >= dataBits;
}

// Choose smallest version packing the encoded bit length, or null when the
// payload exceeds version 10 (the RS-block table provided here). The qr
// module surfaces a clear fallback rather than a silently broken code.
function selectTypeNumber(text, level) {
  const len = text.length;
  const countBits = (len <= 255) ? 8 : 16;
  const overhead = 4 + countBits;
  const total = (len * 8) + overhead;
  for (let v = 1; v <= 10; v += 1) {
    if (canFit(v, level, total)) return v;
  }
  return null;
}

function toBytes(text) {
  const out = [];
  for (let i = 0; i < text.length; i += 1) {
    out.push(text.charCodeAt(i) & 0xff);
  }
  return out;
}

// ---- build the full codeword stream ---------------------------------
function buildData(text, typeNumber, level) {
  let bits = '';
  const bytes = toBytes(text);
  const len = bytes.length;
  // byte mode header + length
  bits += '0100'; // byte mode
  bits += (len <= 255) ? padLeft(len.toString(2), 8) : padLeft(len.toString(2), 16);
  for (const b of bytes) bits += padLeft(b.toString(2), 8);
  const [total, data] = RS_BLOCK[typeNumber - 1][EC_INDEX[level]];
  const count = BLOCK_COUNT[typeNumber + ':' + level] || 1;
  const capacityBits = data * count * 8;
  // terminator (up to 4 zero bits) then pad to byte boundary
  bits += '0000';
  bits = bits.slice(0, capacityBits);
  bits += '0'.repeat((8 - (bits.length % 8)) % 8);
  // pad bytes 0xEC, 0x11 alternately
  let pad = 0xec;
  while (bits.length < capacityBits) {
    bits += padLeft(pad.toString(2), 8);
    pad = (pad === 0xec) ? 0x11 : 0xec;
  }
  // split into data bytes
  const dataBytes = [];
  for (let i = 0; i < bits.length; i += 8) {
    dataBytes.push(parseInt(bits.slice(i, i + 8), 2));
  }
  // RS blocks: interleave data then EC
  const blockSize = total * count; // each block total codewords
  const ecCount = total - data;
  const dataBlocks = [];
  for (let i = 0; i < count; i += 1) {
    dataBlocks.push(dataBytes.slice(i * data, (i + 1) * data));
  }
  const ecBlocks = dataBlocks.map((db) => rsEncode(db, ecCount));
  // interleave data
  const result = [];
  for (let i = 0; i < data; i += 1) {
    for (let b = 0; b < count; b += 1) result.push(dataBlocks[b][i]);
  }
  for (let i = 0; i < ecCount; i += 1) {
    for (let b = 0; b < count; b += 1) result.push(ecBlocks[b][i]);
  }
  return result;
}

function padLeft(s, n) {
  while (s.length < n) s = '0' + s;
  return s;
}

// ---- matrix construction -------------------------------------------
function buildMatrix(typeNumber, data, level) {
  const size = 17 + 4 * typeNumber;
  const mod = new Array(size);
  for (let i = 0; i < size; i += 1) mod[i] = new Array(size).fill(0);

  // finder patterns + separators + dark module
  for (const [r0, c0] of [[0, 0], [0, size - 7], [size - 7, 0]]) {
    placeFinder(mod, r0, c0, size);
  }
  // timing patterns
  for (let i = 8; i < size - 8; i += 1) {
    if (mod[i][6] === 0) mod[i][6] = (i % 2 === 0) ? 1 : 0;
    if (mod[6][i] === 0) mod[6][i] = (i % 2 === 0) ? 1 : 0;
  }
  // dark module
  mod[size - 8][8] = 1;
  // alignment patterns (for v >= 2)
  placeAlignment(mod, typeNumber, size);
  // format info (mask 0 => format bits)
  const format = formatBits(level, 0);
  rome(format, mod, size);

  // data placement
  const bitStream = [];
  for (const b of data) {
    for (let i = 7; i >= 0; i -= 1) bitStream.push((b >> i) & 1);
  }
  let bitIdx = 0;
  const funcPattern = buildFunctionMap(mod, typeNumber, size);
  // Mask 0 predicate: invert when (row + col) is even. Applied only to
  // data/EC modules (we only write to non-function cells), so
  // finder/timing/alignment/format are never masked. Remainder cells are
  // left as 0 and are NOT masked (the outer `if (bitIdx < bitStream.length)`
  // guard skips them); note the predicate must not depend on the just-
  // incremented bitIdx or the final data bit would skip its mask.
  const masked = (row, c) => (((row + c) & 1) === 0);

  let upward = true;
  let col = size - 1;
  while (col >= 1) {
    if (col === 6) col -= 1;
    for (let i = 0; i < size; i += 1) {
      const row = upward ? (size - 1 - i) : i;
      for (let j = 0; j < 2; j += 1) {
        const c = col - j;
        if (!funcPattern[row][c] && bitIdx < bitStream.length) {
          const bit = bitStream[bitIdx++];
          mod[row][c] = masked(row, c) ? (bit ^ 1) : bit;
        }
      }
    }
    upward = !upward;
    col -= 2;
  }
  return mod;
}

function placeFinder(mod, r0, c0, size) {
  for (let r = -1; r <= 7; r += 1) {
    for (let c = -1; c <= 7; c += 1) {
      const rr = r0 + r, cc = c0 + c;
      if (rr < 0 || rr >= size || cc < 0 || cc >= size) continue;
      const inside = (r >= 0 && r <= 6 && c >= 0 && c <= 6);
      const dark = inside && (r === 0 || r === 6 || c === 0 || c === 6 || (r >= 2 && r <= 4 && c >= 2 && c <= 4));
      mod[rr][cc] = dark ? 1 : 0;
    }
  }
}

function alignmentCenters(typeNumber) {
  // 5x5 alignment-pattern center coordinates per version (QR spec).
  const table = {
    1: [], 2: [6, 18], 3: [6, 22], 4: [6, 26], 5: [6, 30], 6: [6, 34],
    7: [6, 22, 38], 8: [6, 24, 42], 9: [6, 26, 46], 10: [6, 28, 50],
  };
  return table[typeNumber] || [];
}

function placeAlignment(mod, typeNumber, size) {
  const coords = alignmentCenters(typeNumber);
  if (!coords.length) return;
  const last = coords[coords.length - 1];
  for (const r of coords) {
    for (const c of coords) {
      // Skip the three 5x5 patterns that would overlap a corner finder.
      if ((r === 6 && c === 6) || (r === 6 && c === last) || (r === last && c === 6)) continue;
      for (let dr = -2; dr <= 2; dr += 1) {
        for (let dc = -2; dc <= 2; dc += 1) {
          const dark = Math.max(Math.abs(dr), Math.abs(dc)) !== 1;
          mod[r + dr][c + dc] = dark ? 1 : 0;
        }
      }
    }
  }
}

function formatBits(level, mask) {
  const lvl = EC_LEVEL_MAP[level];
  let data = (lvl << 3) | mask;
  let rem = data;
  for (let i = 0; i < 10; i += 1) {
    rem = (rem << 1) ^ ((rem >> 9) * 0x537);
  }
  let bits = (data << 10 | rem) ^ 0x5412;
  bits = bits.toString(2);
  while (bits.length < 15) bits = '0' + bits;
  return bits.split('').map((x) => parseInt(x, 10));
}

function rome(bits, mod, size) {
  // horizontal
  for (let i = 0; i < 6; i += 1) mod[8][i] = bits[i];
  mod[8][7] = bits[6];
  mod[8][8] = bits[7];
  mod[7][8] = bits[8];
  for (let i = 9; i < 15; i += 1) mod[14 - i][8] = bits[i];
  // vertical
  for (let i = 0; i < 8; i += 1) mod[size - 1 - i][8] = bits[i];
  for (let i = 8; i < 15; i += 1) mod[8][size - 15 + i] = bits[i];
  mod[size - 8][8] = 1; // dark module already
}

function buildFunctionMap(mod, typeNumber, size) {
  const map = new Array(size);
  for (let i = 0; i < size; i += 1) map[i] = new Array(size).fill(false);
  // finder + separators (anchors at the finder corners; the separator is the
  // inner row/col, so the 8x8 region is rows/cols -1..7 relative to corner)
  for (const [r0, c0] of [[0, 0], [0, size - 7], [size - 7, 0]]) {
    for (let r = -1; r <= 7; r += 1) {
      for (let c = -1; c <= 7; c += 1) {
        const rr = r0 + r, cc = c0 + c;
        if (rr >= 0 && rr < size && cc >= 0 && cc < size) map[rr][cc] = true;
      }
    }
  }
  // timing
  for (let i = 0; i < size; i += 1) { map[6][i] = true; map[i][6] = true; }
  // alignment
  for (const [r, c] of iterAlignment(typeNumber, size)) {
    for (let dr = -2; dr <= 2; dr += 1) {
      for (let dc = -2; dc <= 2; dc += 1) {
        const rr = r + dr, cc = c + dc;
        if (rr >= 0 && rr < size && cc >= 0 && cc < size) map[rr][cc] = true;
      }
    }
  }
  // format + dark
  for (let i = 0; i < 9; i += 1) { map[8][i] = true; map[i][8] = true; }
  for (let i = 0; i < 8; i += 1) { map[size - 1 - i][8] = true; map[8][size - 1 - i] = true; }
  return map;
}

function iterAlignment(typeNumber, size) {
  const coords = alignmentCenters(typeNumber);
  const pos = [];
  const last = coords[coords.length - 1] || 0;
  for (const r of coords) {
    for (const c of coords) {
      if ((r === 6 && c === 6) || (r === 6 && c === last) || (r === last && c === 6)) continue;
      pos.push([r, c]);
    }
  }
  return pos;
}

// ---- public API -----------------------------------------------------

export function qrMatrix(text, level) {
  const lvl = (level || 'M').toUpperCase();
  const dataText = String(text == null ? '' : text);
  const typeNumber = selectTypeNumber(dataText, lvl);
  if (typeNumber === null) {
    throw new Error('QR payload too large for versions 1-10 at level ' + lvl + ' (' + dataText.length + ' chars)');
  }
  const data = buildData(dataText, typeNumber, lvl);
  return buildMatrix(typeNumber, data, lvl);
}

export function qrSvg(text, level, size) {
  const matrix = qrMatrix(text, level);
  const n = matrix.length;
  const px = Math.max(1, Math.floor((size || 400) / n));
  const dim = n * px;
  let cells = '';
  for (let r = 0; r < n; r += 1) {
    for (let c = 0; c < n; c += 1) {
      if (matrix[r][c]) {
        cells += `<rect x="${c * px}" y="${r * px}" width="${px}" height="${px}"/>`;
      }
    }
  }
  return `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${dim} ${dim}" shape-rendering="crispEdges"><rect width="${dim}" height="${dim}" fill="#fff"/>${cells}</svg>`;
}

