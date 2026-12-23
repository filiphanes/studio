/** Tap tempo: call the returned function at each tap; it answers the BPM (in tenths) from the second one on, else null. */
export function tapTempo(now = () => performance.now()) {
  let taps = [];
  return () => {
    const at = now();
    taps = [...taps.filter((x) => at - x < 2500), at].slice(-6);
    if (taps.length < 2) return null;
    return Math.min(999, Math.round((600_000 * (taps.length - 1)) / (at - taps[0])) / 10);
  };
}
