/** The first of `nameOf(1)`, `nameOf(2)`, … that no record is called. */
export function numberedName(records, nameOf) {
  const names = new Set([...records].map((rec) => rec?.name));
  let n = 1;
  while (names.has(nameOf(n))) n++;
  return nameOf(n);
}
