/** What is known of processor models by their id, the 16 bits at address 2. The library knows the ports of many more. */

/** Models that take the VX family's own commands: test patterns of the processor and presets (THIRD_PARTY.md says from where). */
const VX = { 0x6211: 'VX400', 0x620e: 'VX600', 0x620c: 'VX1000', 0x620b: 'VX16s', 0x6229: 'VX400 Pro', 0x622a: 'VX600 Pro', 0x622b: 'VX1000 Pro', 0x622c: 'VX2000 Pro', 0x6237: 'VX1000 Plus' };
const NAMES = { ...VX, 0x6107: 'VX4S', 0x6203: 'VX6s', 0x6128: 'VX400s', 0x612a: 'VX4S-N', 0x6213: 'VX400s-N', 0x1107: 'MCTRL660 PRO' };

export const isVx = (id) => id in VX;
export const modelName = (id, fallback = '') => NAMES[id] ?? (fallback && fallback !== 'Unknown' ? fallback : `0x${id.toString(16)}`);

/** Test pictures that a receiving card draws, on every model: the value of its self-test register. */
export const CARD_TESTS = { off: 0, red: 2, green: 3, blue: 4, white: 5, horizontal: 6, vertical: 7, diagonal: 8, gray: 9, aging: 10 };
/** Test pictures that a VX processor sends instead of its input: they cross the whole screen, so they show a wrong arrangement. */
export const PROCESSOR_TESTS = { grid: 0x14, crosshatch: 0x15, chess: 7 };
/** Receiving cards are rated to 85 °C; this is when somebody should look. */
export const HOT = 70;
/** Presets of a VX processor. */
export const PRESETS = 10;
