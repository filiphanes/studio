/**
 * OGraf Preview panel (./OgrafPreview): what the audience sees on one renderer, as a panel.
 *
 * The iframe runs at the renderer's full resolution and is scaled down by CSS — like the compositor and
 * the thumbnails — so vw-based theme sizes measure against the real 1920px viewport instead of being
 * shrunk twice. The frame is a checkerboard (the classic transparency indicator: keyed graphics have
 * no background); the letterbox around it stays the plain panel gray.
 */
export const icon = 'preview'; // the panel menu reads this literal (core/src/manifest.rs discover_panels)
export const role = 'monitor';
import { ograf, RENDERER_PAGE } from '../common.js';

export function mount(el, ctx) {
  const { van, t } = ctx;
  const { div, iframe } = van.tags;
  const O = ograf(ctx);
  const selection = O.selection; // the layout's selection (kind ograf.source)

  // Preview sound starts muted: a preview must not double the program audio. Only this iframe is
  // affected; the output page and other previews keep playing as before.
  let muted = ctx.state.get().muted !== false;
  const frame = iframe({ title: t('preview.title'), tabindex: '-1', allow: 'autoplay' });
  const box = div({ class: 'og-frame' }, frame);
  const panel = div({ class: 'og-preview' }, box);
  van.add(el, panel);

  const postMute = () => {
    try {
      frame.contentWindow?.postMessage({ type: 'ograf.preview.mute', muted }, location.origin);
    } catch {
      /* the frame is between documents */
    }
  };
  frame.addEventListener('load', postMute);

  const setSrc = (rid) => {
    const src = `${RENDERER_PAGE}?renderer=${encodeURIComponent(rid)}&preview=1${muted ? '&mute=1' : ''}`;
    if (frame.getAttribute('src') !== src) frame.setAttribute('src', src);
  };

  // Full-resolution frame, CSS-scaled to fit the panel; refit on resize.
  let fw = 1920;
  let fh = 1080;
  const fit = () => {
    box.style.width = `${fw}px`;
    box.style.height = `${fh}px`;
    const s = Math.min(el.clientWidth / fw, el.clientHeight / fh) || 0.1;
    box.style.transform = `scale(${s})`;
  };
  const sizeTo = (w, h) => {
    if (w && h && (w !== fw || h !== fh)) {
      fw = w;
      fh = h;
    }
    fit();
  };
  const ro = new ResizeObserver(fit);
  ro.observe(el);

  // ── header ──
  // The channel is per panel (tab state), so several Previews can show several channels at once.
  let channel = ctx.state.get().renderer ?? selection.get().renderer ?? null;
  const setChannel = (id) => {
    if (!id || id === channel) return;
    channel = id;
    ctx.state.set({ renderer: id });
    setSrc(id);
    const r = sizes.get(id);
    if (r) sizeTo(r.width, r.height);
    picker.setValue(id);
  };
  const picker = ctx.ui.channelPicker(ctx, {
    ext: 'ograf',
    value: channel,
    onChange: (id) => setChannel(id),
    title: t('layers.renderer'),
  });
  // Checkerboard (transparency) ⇄ solid black, saved per panel. Icon-only, the icon IS the state.
  const savedSolid = !!ctx.state.get().solid;
  panel.classList.toggle('solid', savedSolid);
  const bgToggle = ctx.header.addToggle({
    icon: savedSolid ? 'square' : 'grid',
    title: t('preview.bgTitle'),
    value: savedSolid,
    onChange: (v) => {
      panel.classList.toggle('solid', v);
      ctx.state.set({ solid: v });
      bgToggle.setIcon(v ? 'square' : 'grid');
    },
  });
  const muteToggle = ctx.header.addToggle({
    icon: muted ? 'volumeOff' : 'volume',
    title: t(muted ? 'preview.unmute' : 'preview.mute'),
    value: muted,
    onChange: (v) => {
      muted = v;
      ctx.state.set({ muted: v });
      const label = t(v ? 'preview.unmute' : 'preview.mute');
      muteToggle.setIcon(v ? 'volumeOff' : 'volume');
      muteToggle.setTitle(label);
      muteToggle.el.setAttribute('aria-label', label);
      muteToggle.el.setAttribute('aria-pressed', String(v));
      postMute();
    },
  });
  muteToggle.el.setAttribute('aria-label', t(muted ? 'preview.unmute' : 'preview.mute'));
  muteToggle.el.setAttribute('aria-pressed', String(muted));
  ctx.header.addSpacer();
  ctx.header.addButton({ icon: 'refresh', title: t('compositor.reloadPreview'), onClick: () => frame.contentWindow?.location.reload() });
  ctx.header.addButton({ icon: 'external', title: t('layers.openOutput'), onClick: () => window.open(`${RENDERER_PAGE}?renderer=${encodeURIComponent(channel ?? '')}`, '_blank', 'noopener') });

  setSrc(channel);

  const sizes = new Map(); // renderer id → { width, height }
  // Channels are live from the renderer instances; a channel added in the Sources menu appears here too.
  const offRenderers = O.onRenderers((rs) => {
    sizes.clear();
    for (const r of rs) sizes.set(r.id, r);
    picker.setChannels(rs, { prefer: selection.get().renderer });
    if (!channel) setChannel(picker.value);
    else picker.setValue(channel);
    setSrc(channel);
    const r = sizes.get(channel);
    if (r) sizeTo(r.width, r.height);
  });

  return () => {
    ro.disconnect();
    offRenderers();
  };
}
