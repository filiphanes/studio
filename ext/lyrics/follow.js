/**
 * The verse numbers of a song (`lyrics/index`, `lyrics/live` index): 0 is the empty slide before the first verse, the
 * verses follow from 1, and one after the last is the empty end slide. A song whose own first section is empty has it as
 * its slide 0. This is the number of its first section: `sections[index - firstIndex(sections)]`.
 */
export const isEmpty = (section) => !String(section?.text ?? '').trim();
export const firstIndex = (sections) => (sections?.length && isEmpty(sections[0]) ? 0 : 1);

/**
 * Where the verse on air is after its song was edited: followVerse(before, after, index) → { index, found }, over the
 * verses ([{ name, text }]) the song had and has. The indices here are places in those lists, not verse numbers.
 *
 * What did not change is known: the verses before the first edited one and after the last. A verse on air between them
 * is the edited verse that shares the most words with it (a typo fixed, a verse split in two, one inserted above it);
 * when nothing resembles it but the number of edited verses is the same, the one in its place. Otherwise it was
 * removed: `found` is false, its words stay on the screen, and `index` is the place NEXT goes on from.
 * `before.length` is the empty end slide, which stays the end.
 */
export function followVerse(before, after, index) {
  const [n, m] = [before.length, after.length];
  const shorter = Math.min(n, m);
  let head = 0;
  while (head < shorter && before[head].text === after[head].text) head++;
  let tail = 0;
  while (tail < shorter - head && before[n - 1 - tail].text === after[m - 1 - tail].text) tail++;
  if (index < head) return { index, found: true };
  if (index >= n - tail) return { index: index + m - n, found: true };

  let best = null;
  for (let i = head; i < m - tail; i++) {
    const score = alike(before[index].text, after[i].text);
    if (score < 0.5) continue;
    if (!best || score > best.score || (score === best.score && Math.abs(i - index) < Math.abs(best.index - index))) best = { index: i, score };
  }
  if (best) return { index: best.index, found: true };
  if (n === m) return { index, found: true };
  return { index: Math.max(0, Math.min(index, index + m - n)), found: false };
}

const wordsOf = (text) => text.toLowerCase().match(/[\p{L}\p{N}]+/gu) ?? [];

/** How much of two verses is the same words, 0 to 1. The first part of a split verse, or a verse with more added, is 1. */
export function alike(a, b) {
  if (a.startsWith(b) || b.startsWith(a)) return 1;
  const [x, y] = [wordsOf(a), wordsOf(b)];
  const left = [...y];
  let same = 0;
  for (const word of x) {
    const at = left.indexOf(word);
    if (at >= 0) (same++, left.splice(at, 1));
  }
  return (2 * same) / (x.length + y.length || 1);
}
