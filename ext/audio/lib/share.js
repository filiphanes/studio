/**
 * Hands a monitor mix to a musician's phone or tablet: the address of the Mix panel as a kiosk page, as a QR code to scan and
 * a text to copy. The hub's machine may be in several networks, so the address says which, and the engineer can choose another.
 */
import { panelQuery } from '@studio/panel-url';
import { qrSvg } from './qr.js';

export const SHARE_CSS = `
.picker.wq { width:264px; max-height:calc(100vh - 16px); padding:8px; }
.wq > b { display:block; margin-bottom:6px; }
.wq-code svg { display:block; width:248px; height:248px; }
.wq-link { margin:6px 0; font:11px/1.35 var(--mono); overflow-wrap:anywhere; user-select:all; -webkit-user-select:all; }
.wq select { width:100%; margin-top:6px; }
.wq-none { padding:8px 0; }
`;

const LOOPBACK = /^(localhost|127\.|\[?::1)/;

/** The hub's `host:port` as another device may reach it: the way this browser does first, unless that is this machine's own. */
export async function hubHosts() {
  const { addresses = [], port } = await fetch('/api/info', { cache: 'no-store' }).then((res) => res.json()).catch(() => ({}));
  return [...new Set([...(LOOPBACK.test(location.hostname) ? [] : [location.host]), ...addresses.map((a) => `${a}:${port}`)])];
}

export async function shareMix(ctx, anchor, layer) {
  const { h, Btn, Select, placePicker, copyText } = ctx.ui;
  const { t } = ctx;
  const hosts = await hubHosts();
  const code = h('div', { class: 'wq-code', role: 'img', 'aria-label': t('share.code') });
  const link = h('div', { class: 'wq-link' });
  const show = (host) => {
    link.textContent = `http://${host}/panel.html?${panelQuery({ panel: 'audio/mix', state: { channel: layer.desk, layer: layer.id }, kiosk: true })}`;
    code.innerHTML = qrSvg(link.textContent);
  };
  const choice = hosts.length > 1 ? Select({ options: hosts.map((host) => ({ value: host, label: host })), title: t('share.network') }) : null;
  choice?.addEventListener('change', () => show(choice.value));
  const copy = Btn({ label: t('share.copy'), icon: 'copy', onClick: async () => ctx.toast(t((await copyText(link.textContent)) ? 'share.copied' : 'share.notCopied'), 'ok') });
  const pop = h('div', { class: 'picker wq', popover: 'auto' }, h('b', {}, layer.label), ...(hosts.length ? [code, choice, link, h('div', { class: 'sc-hint' }, t('share.hint')), copy] : [h('div', { class: 'wq-none' }, t('share.offline'))]));
  if (hosts.length) show(hosts[0]);
  pop.addEventListener('toggle', (e) => e.newState === 'closed' && setTimeout(() => pop.remove(), 200));
  anchor.after(pop);
  pop.showPopover({ source: anchor });
  placePicker(anchor, pop, { align: 'end' });
}
