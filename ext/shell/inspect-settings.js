/**
 * Inspector editor for the global settings (selection kind `shell.settings`, opened by the system bar's gear):
 * the station's language and dock/tile view, dev mode (config/hub/dev), and the hub's listening addresses and ports.
 */
import { bus } from '@studio/bus';
import { LANGUAGES, locale, setLocale } from '@studio/i18n';
import { segmented } from '@studio/schema-form';
import { useStyle } from './common.js';

export function mount(el, ctx) {
  useStyle(ctx);
  const { div, span } = ctx.van.tags;
  const { Section, Field } = ctx.ui;
  const t = ctx.t;

  // Language and view are per-station (localStorage); dev mode is a document the hub follows.
  const language = segmented({
    id: `${ctx.instanceId}-language`,
    options: Object.entries(LANGUAGES).map(([value, label]) => ({ value, label })),
    value: locale.val,
    onChange: (lang) => setLocale(lang),
    label: t('settings.language'),
  });
  const view = segmented({
    id: `${ctx.instanceId}-view`,
    options: [
      { value: 'tabs', label: t('settings.dock') },
      { value: 'tiles', label: t('settings.tile') },
    ],
    value: ctx.shell.mode.val,
    onChange: (mode) => ctx.shell.setMode(mode),
    label: t('settings.view'),
  });
  ctx.van.derive(() => view.set(ctx.shell.mode.val));
  const dev = segmented({
    id: `${ctx.instanceId}-dev`,
    options: [
      { value: false, label: t('settings.off') },
      { value: true, label: t('settings.on') },
    ],
    value: ctx.kv.get('config/hub/dev')?.enabled === true,
    onChange: (on) =>
      ctx.kv.put('config/hub/dev', { enabled: on }).then(
        () => ctx.toast(t(on ? 'toast.devOn' : 'toast.devOff'), 'ok', 2500),
        (err) => {
          dev.set(!on);
          ctx.toast(err.message, 'error');
        },
      ),
    label: t('settings.dev'),
  });
  ctx.kv.watch('config/hub/dev', (_k, v) => dev.set(v?.enabled === true));

  // Listening addresses and ports come from the hub's /api/info (bus.server).
  const net = div({ class: 'set-net' });
  const renderNet = () => {
    const s = bus.server;
    if (!s) return void net.replaceChildren(div({ class: 'sc-hint' }, t('settings.noHub')));
    const urls = [...(s.mdns && s.host ? [`http://${s.host}:${s.port}`] : []), ...(s.addresses ?? []).map((a) => `http://${a}:${s.port}`)];
    const rows = [
      [t('settings.http'), urls],
      [t('settings.zenoh'), [String(s.zenoh?.port ?? '—')]],
      [t('settings.websocket'), [String(s.zenoh?.websocketPort ?? '—')]],
      [t('settings.rest'), [s.zenoh?.restPort == null ? t('settings.off') : String(s.zenoh.restPort)]],
      [t('settings.namespace'), [s.zenoh?.namespace ?? '—']],
    ];
    net.replaceChildren(
      ...rows.map(([label, values]) => Field({ label, control: div({ class: 'set-vals' }, values.map((v) => span({ class: 'mono' }, v))) })),
    );
  };
  ctx.addDisposer(ctx.bus.on('hello', renderNet));
  renderNet();

  el.append(
    Section({ title: t('settings.station') }, Field({ label: t('settings.language'), control: language.el }), Field({ label: t('settings.view'), control: view.el })),
    Section({ title: t('settings.hub') }, Field({ label: t('settings.dev'), title: t('ext.devTitle'), control: dev.el }), div({ class: 'sc-hint' }, t('ext.devTitle'))),
    Section({ title: t('settings.network') }, net),
  );
}
