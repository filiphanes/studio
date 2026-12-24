/**
 * Selections of fixtures and of parts of them. Pure. The engine's rules are in model.js (resolveLines); this module turns
 * what they select into the form the panels keep, and back into the lines of a group.
 *
 *   pack(show, list)              [[fixture, part], …] → { ids, parts }: the fixtures in their order, and for those that are
 *                                 not whole { [fixture]: [its parts] }
 *   unpack(show, ids, parts)      the way back
 *   linesOf(show, ids, parts)     the lines of a group that selects exactly this, in this order
 *   selectionText(ids, parts)     “1–4, 9.1–8”   runsText(ids) “5–3, 9”   idRuns(ids) [{ from, to }], up or down
 *   selectionCommand(show, ids, parts)   “Fixture 1 Thru 4 + 9.1 Thru 9.8”: the command that selects it (command.js)
 *
 * A part is a subfixture by number (a cell of an LED bar); 0 is what belongs to the whole fixture, such as its dimmer.
 */
import { partsOf, resolveLines } from './model.js';

/** A list of numbers as [from..to] runs in its order: 5 4 3 9 → 5..3, 9. */
export function idRuns(ids) {
  const runs = [];
  for (const id of new Set(ids)) {
    const last = runs.at(-1);
    const step = last && id - last.to;
    if (last && Math.abs(step) === 1 && (last.from === last.to || step === Math.sign(last.to - last.from))) last.to = id;
    else runs.push({ from: id, to: id });
  }
  return runs;
}
export const runsText = (ids) => idRuns(ids).map((r) => (r.from === r.to ? r.from : `${r.from}–${r.to}`)).join(', ');

export function pack(show, list) {
  const own = new Map();
  for (const [fixture, part] of list) own.set(fixture, [...(own.get(fixture) ?? []), part]);
  const parts = {};
  for (const [fixture, some] of own) if (some.length < partsOf(show, fixture).length) parts[fixture] = some;
  return { ids: [...own.keys()], parts };
}

export const unpack = (show, ids, parts = {}) => ids.flatMap((id) => (parts[id] ?? partsOf(show, id)).map((part) => [id, part]));

const line = (from, to, more = {}) => ({ plus: true, target: 'fixture', from, thru: from !== to, to, subFrom: 0, subTo: 0, every: 1, ...more });
const cells = ({ from, to }) => ({ subFrom: from, subTo: from === to ? 0 : to });

/** The lines for some parts of one fixture. */
function partLines(show, id, some) {
  if (some.includes(0)) {
    const has = new Set(some); // part 0 comes only with the whole fixture: take the others out of it
    return [line(id, id), ...idRuns(partsOf(show, id).filter((p) => !has.has(p))).map((r) => line(id, id, { plus: false, ...cells(r) }))];
  }
  const every = Math.abs(some[1] - some[0]);
  if (some.length > 2 && every > 1) {
    const one = [line(id, id, { subFrom: some[0], subTo: some.at(-1), every })];
    if (String(resolveLines(show, one).map(([, p]) => p)) === String(some)) return one;
  }
  return idRuns(some).map((r) => line(id, id, cells(r)));
}

export function linesOf(show, ids, parts = {}) {
  const lines = [];
  let whole = [];
  const flush = () => {
    lines.push(...idRuns(whole).map((r) => line(r.from, r.to)));
    whole = [];
  };
  let last = null; // { key, line, step }: neighbours with the same run of parts share a line
  for (const id of ids) {
    if (!parts[id]) {
      whole.push(id);
      last = null;
      continue;
    }
    flush();
    const made = partLines(show, id, parts[id]);
    const key = made.length === 1 ? JSON.stringify([made[0].subFrom, made[0].subTo, made[0].every]) : null;
    const step = last && id - last.line.to;
    if (key && last?.key === key && Math.abs(step) === 1 && (!last.step || step === last.step)) {
      Object.assign(last.line, { to: id, thru: true });
      last.step = step;
      continue;
    }
    lines.push(...made);
    last = key ? { key, line: made[0], step: 0 } : null;
  }
  flush();
  return lines;
}

export function selectionText(ids, parts = {}) {
  const out = [];
  let whole = [];
  const flush = () => {
    if (whole.length) out.push(runsText(whole));
    whole = [];
  };
  for (const id of ids) {
    if (!parts[id]) whole.push(id);
    else flush(), out.push(`${id}.${runsText(parts[id])}`);
  }
  flush();
  return out.join(', ');
}

export function selectionCommand(show, ids, parts = {}) {
  const end = (id, sub) => (sub ? `${id}.${sub}` : `${id}`);
  const one = (l) => `${end(l.from, l.subFrom)}${l.thru || l.subTo ? ` Thru ${end(l.to, l.subTo || l.subFrom)}` : ''}${l.every > 1 ? ` Every ${l.every}` : ''}`;
  return linesOf(show, ids, parts).reduce((text, l) => (text ? `${text} ${l.plus ? '+' : '-'} ${one(l)}` : `Fixture ${one(l)}`), '');
}
