/**
 * What the dynamics among an X32's and an X-Air's effects take away now. The desks send ten "state" words for each unit and no
 * document says what they mean. The needles of the X32 were measured on one (firmware 4.15) with a tone, and its limiter, Leisure
 * Comp and Combinator agree with a tone too. The rest, and all of the X-Air, is as the Mixing Station app reads them.
 *
 * Both families send the same words, an X32 as floats and an X-Air as integers 2048 times as large; here a word is the float.
 */
import { along } from '../lib/model.js';

const FLOOR = -20;
/** A word that is nought at rest and moves by its reduction; `full`: the dB at 1. */
const bar = (full) => (word) => -Math.abs(word) * full;
/** A drawn needle, which rests at about 0.63 and falls: [word, dB], lowest first. */
const needle = (marks) => (word) => Math.min(0, Math.max(FLOOR, along(marks, word, 0, 1)));

const LEISURE = (word) => (word <= 0 ? FLOOR : Math.min(0, Math.max(FLOOR, 13 * Math.log10(word / 0.625))));
const NEEDLES = {
  x32: {
    fair: needle([[-0.277, -20], [-0.151, -16.1], [-0.029, -12.4], [0.102, -8.8], [0.17, -7], [0.244, -5.3], [0.325, -3.5], [0.422, -1.9], [0.63, 0]]),
    ultimo: needle([[-0.538, -20], [0.666, 0]]),
  },
  xair: {
    fair: needle([[-0.62, -20], [0.63, 0]]),
    ultimo: needle([[0.017, -20], [0.055, -14], [0.092, -12], [0.105, -10], [0.155, -8], [0.205, -7], [0.255, -6], [0.63, 0]]),
  },
};

const LR = ['L', 'R'];
const AB = ['A', 'B'];
const BANDS = ['1', '2', '3', '4', '5'];

/** Model → [the names of its reductions, the word of each, the scale]. */
const reductions = ({ fair, ultimo }) => ({
  LIM: [LR, [0, 1], bar(200)],
  CMB: [BANDS, [0, 2, 4, 6, 8], bar(6)],
  CMB2: [AB.flatMap((side) => BANDS.map((band) => side + band)), [0, 2, 4, 6, 8, 1, 3, 5, 7, 9], bar(6)],
  DES: [['L Lo', 'L Hi', 'R Lo', 'R Hi'], [0, 2, 1, 3], bar(20.48)],
  DES2: [['A Lo', 'A Hi', 'B Lo', 'B Hi'], [0, 2, 1, 3], bar(20.48)],
  FAC: [[''], [0], fair],
  FAC1M: [['M', 'S'], [0, 1], fair],
  FAC2: [AB, [0, 1], fair],
  LEC: [[''], [0], LEISURE],
  LEC2: [AB, [0, 1], LEISURE],
  ULC: [[''], [0], ultimo],
  ULC2: [AB, [0, 1], ultimo],
});

/** A Combinator's words are what its own meter switch is on, so they are reductions only while that says so. */
const switchOf = (model, name) => (model === 'CMB' ? '' : model === 'CMB2' ? `${name[0].toLowerCase()}/` : null);

export function createReductions(type) {
  const models = reductions(NEEDLES[type]);
  return {
    names: Object.fromEntries(Object.entries(models).map(([model, [names]]) => [model, names])),
    /** The reductions among a unit's ten words, null for one not known. `unit`: { model, meters: { '' | 'a/' | 'b/': its switch } }. */
    read(words, unit) {
      const [names, at, dB] = models[unit?.model] ?? [[]];
      return names.map((name, i) => {
        const side = switchOf(unit.model, name);
        return side !== null && unit.meters[side] !== 'GR' ? null : dB(words[at[i]]);
      });
    },
  };
}
