/**
 * Start a media element, including after a renderer refresh with no user gesture.
 *
 * A freshly loaded page has no user activation, so Chrome/Safari may reject an unmuted `play()` with
 * `NotAllowedError` even though the channel is playing. A muted element is always allowed to start;
 * restoring the previous muted state afterwards makes the output audible again. This is what lets an
 * on-air video continue on a refreshed renderer page instead of holding a frozen frame.
 *
 * The previous mute state is preserved: a muted element (the Preview panel's `?mute=1`, or a caller
 * that muted it) stays muted.
 *
 * Chromium logs an "Unmuting failed and the element was paused instead" warning for the no-activation
 * unmute; the element keeps playing, so the warning is expected and not a failed start.
 *
 * Returns whether playback was started. Callers may ignore the promise; a rejected play never throws.
 */
export async function playMedia(el) {
  if (!el || typeof el.play !== 'function') return false;
  try {
    await el.play();
    return true;
  } catch (err) {
    if (err?.name !== 'NotAllowedError') return false;
    const muted = el.muted;
    try {
      el.muted = true;
      await el.play();
      el.muted = muted;
      return true;
    } catch {
      el.muted = muted;
      return false;
    }
  }
}

export default playMedia;
