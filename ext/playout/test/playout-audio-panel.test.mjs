/**
 * Browser-level test of the playout Audio panel, driven over CDP with headless Chromium.
 * A scratch hub serves a seeded channel; a real bus client asserts that the panel writes the audio keys the
 * manifest declares and that the meter and loudness streams reach the readouts.
 *
 *   HUB_BIN=dist/studio-agent node test/run.mjs ext/playout/test/playout-audio-panel.test.mjs
 *
 * The panel is independent of the backend's state machines: the test seeds the audio keys, then checks the
 * writes (master fader, processor enable/preset, layer volume, gate/comp/EQ fields) and publishes a meter frame
 * and loudness records on the bus.
 */
import assert from 'node:assert/strict';
import test from 'node:test';
import { CHROME, until, wait } from '../../../test/helpers/browser-harness.mjs';
import { startStation } from '../../../test/helpers/station.mjs';

const channel = {
  name: 'Program',
  order: 0,
  width: 1920,
  height: 1080,
  frameRate: 50,
  sampleRate: 48000,
  audioChannels: 2,
  background: '#000000',
  tally: true,
};
const gate = { enabled: false, mode: 'gate', openThreshold: -40, closeThreshold: -50, attack: 5, hold: 50, release: 150, reduction: 0, ratio: 1 };
const comp = { enabled: false, threshold: 0, ratio: 1, attack: 10, release: 100, makeupGain: 0, knee: 0 };
const eq = {
  enabled: false,
  bands: [
    { enabled: false, type: 'off', frequency: 100, gain: 0, q: 1 },
    { enabled: false, type: 'off', frequency: 500, gain: 0, q: 1 },
    { enabled: false, type: 'off', frequency: 2000, gain: 0, q: 1 },
    { enabled: false, type: 'off', frequency: 8000, gain: 0, q: 1 },
  ],
};

test(
  'playout audio panel: master, processor and layer stories write their keys; meters and loudness render',
  { timeout: 120_000, skip: !CHROME ? 'no Chromium-based browser found (set CHROME_BIN)' : undefined },
  async (t) => {
    const tree = {
      type: 'split',
      id: 's1',
      direction: 'horizontal',
      ratio: 0.58,
      a: { type: 'pane', id: 'p1', tabs: [{ id: 't1', panel: 'playout/audio' }], activePanel: 't1' },
      b: { type: 'pane', id: 'p2', tabs: [{ id: 't2', panel: 'shell/inspector' }], activePanel: 't2' },
    };
    const { bus, page } = await startStation(t, {
      prefix: 'studio-playout-audio-panel-',
      layout: 'playout-audio',
      width: 1280,
      height: 860,
      seed: {
        'config/ext/playout': { enabled: true },
        'layout/playout-audio': { id: 'playout-audio', name: 'Audio', order: 0, tree },
        'channel/playout/main': channel,
        'channel/playout/aux': { ...channel, name: 'Aux', order: 1 },
        'playout/main/master': 0,
        'playout/main/masterProcessor': { enabled: false, preset: 'ebu-r128', inputGain: 0 },
        'playout/aux/master': -3,
        'playout/aux/masterProcessor': { enabled: false, preset: 'streaming', inputGain: -2 },
        'playout/main/layer/10/label': 'Host',
        'playout/main/layer/10/producer': { type: 'color', color: '#102030' },
        'playout/main/layer/10/volume': -6,
        'playout/main/layer/10/gate': gate,
        'playout/main/layer/10/comp': comp,
        'playout/main/layer/10/eq': eq,
        'playout/main/layer/20/label': 'Music',
        'playout/main/layer/20/producer': { type: 'color', color: '#301020' },
        'playout/main/layer/20/volume': 0,
      },
      ready: async (bus) => {
        await until(async () => (await bus.kv.fetch(`ext/playout/${bus.server.name}`).catch(() => null))?.status === 'running', { timeout: 30_000, what: 'playout running' });
      },
    });

    // ── rows and header order ──
    await until(() => page.eval(`document.querySelectorAll('.ap-row').length === 2`), { timeout: 45_000, what: 'two layer strips' }).catch(async (err) => {
      t.diagnostic('panel debug: ' + (await page.eval(`JSON.stringify({ url: location.href, ap: document.querySelectorAll('.ap').length, rows: document.querySelectorAll('.ap-row').length, panes: document.querySelectorAll('.pane').length, text: document.body.innerText.slice(0, 600) })`)));
      throw err;
    });
    assert.deepEqual(await page.eval(`[...document.querySelectorAll('.ap-row')].map((r) => r.dataset.layer)`), ['20', '10'], 'top z-order first');
    assert.equal(await page.eval(`document.querySelector('.ap-row[data-layer="10"] .ap-label').textContent`), 'Host');
    assert.equal(await page.eval(`document.querySelector('.ap-row[data-layer="10"] .ap-db').textContent`), '-6.0 dB');
    // A layer without a name shows its number once, and its fader stays level with the others.
    await bus.kv.put('playout/main/layer/30/volume', 0);
    await until(() => page.eval(`!!document.querySelector('.ap-row[data-layer="30"]')`), { what: 'a layer without a name' });
    assert.deepEqual(await page.eval(`(() => { const [a, b] = [30, 10].map((n) => document.querySelector('.ap-row[data-layer="' + n + '"]')); const top = (r) => Math.round(r.querySelector('sc-fader').getBoundingClientRect().top); return [a.querySelector('.ap-z').textContent, a.querySelector('.ap-label').textContent, top(a) - top(b)]; })()`), ['30', '', 0]);
    await bus.kv.delete('playout/main/layer/30/volume');
    await until(() => page.eval(`document.querySelectorAll('.ap-row').length === 2`), { what: 'two layer strips again' });
    const header = await page.eval(`[...document.querySelectorAll('.pane-toolbar > *')].map((e) => e.tagName + ':' + (e.title || e.textContent.trim()))`);
    t.diagnostic(`header: ${header.join(' | ')}`);
    assert.ok(header.some((x) => x.startsWith('SELECT:')), 'channel picker first');
    assert.ok(header.some((x) => x === 'BUTTON:Processor'), 'processor toggle in the header');
    assert.ok(await page.eval(`document.querySelector('.ap-master [data-master-fader]').tabIndex >= 0`), 'the master fader is keyboard reachable');
    await page.shot('01-audio');

    // ── master fader writes playout/<c>/master ──
    await page.eval(`document.querySelector('.ap-master [data-master-fader]').dispatchEvent(new CustomEvent('input', { detail: { value: 1 }, bubbles: true, composed: true }))`);
    await until(async () => (await bus.kv.fetch('playout/main/master')) === 12, { what: 'the master fader write' });

    // ── processor enable (header) and preset (master strip) merge the record ──
    await page.eval(`[...document.querySelectorAll('.pane-toolbar .tb-btn')].find((b) => b.title === 'Processor').click()`);
    await until(async () => (await bus.kv.fetch('playout/main/masterProcessor'))?.enabled === true, { what: 'the processor enable write' });
    await until(() => page.eval(`[...document.querySelectorAll('.pane-toolbar .tb-btn')].find((b) => b.title === 'Processor').classList.contains('active')`), { what: 'the processor toggle to show on' });
    await wait(250); // the KV echo into this station's cache before the next merge
    // The master strip selects the master; the Inspector edits the processor record.
    await page.eval(`document.querySelector('.ap-master').click()`);
    await until(() => page.eval(`!!document.querySelector('.px [data-inspector-record="playout/main/masterProcessor"] select[id$="-masterProcessor-root-preset"]')`), { what: 'the master processor form' });
    await page.eval(`(() => { const s = document.querySelector('.px [data-inspector-record="playout/main/masterProcessor"] select[id$="-masterProcessor-root-preset"]'); s.value = 'speech'; s.dispatchEvent(new Event('change', { bubbles: true })); })()`);
    await until(async () => {
      const rec = await bus.kv.fetch('playout/main/masterProcessor');
      return rec?.preset === 'speech' && rec.enabled === true && rec.inputGain === 0;
    }, { what: 'the preset write, merged into the record' });
    await page.eval(`(() => { const i = document.querySelector('.px [data-inspector-record="playout/main/masterProcessor"] input[id$="-masterProcessor-root-inputGain"]'); i.value = '3'; i.dispatchEvent(new Event('input', { bubbles: true })); })()`);
    await until(async () => (await bus.kv.fetch('playout/main/masterProcessor'))?.inputGain === 3, { what: 'the input gain write' });
    // Its mute and its level stand above that, from the manifest.
    const master = `document.querySelector('.px [data-inspector-live="playout/main"]')`;
    await until(() => page.eval(`${master}.querySelector('input[id$="-master"]')?.closest('.sf-slider').textContent.includes('12')`), { what: 'the master level' });
    await page.eval(`${master}.querySelector('[data-live="masterMute"] .sc-btn').click()`);
    await until(async () => (await bus.kv.fetch('playout/main/masterMute')) === true, { what: 'the master mute write' });
    await page.eval(`${master}.querySelector('[data-live="masterMute"] .sc-btn').click()`);
    await until(async () => (await bus.kv.fetch('playout/main/masterMute')) === false, { what: 'the master heard again' });

    // ── layer fader and the three strip forms in the Inspector ──
    await page.eval(`document.querySelector('.ap-row[data-layer="20"] [data-audio-volume]').dispatchEvent(new CustomEvent('input', { detail: { value: 1 }, bubbles: true, composed: true }))`);
    await until(async () => (await bus.kv.fetch('playout/main/layer/20/volume')) === 12, { what: 'the layer fader write' });

    await page.eval(`document.querySelector('.ap-row[data-layer="10"] .ap-label').click()`);
    await until(() => page.eval(`document.querySelector('.ap-row[data-layer="10"]').classList.contains('is-sel')`), { what: 'the selected audio strip' });
    await until(() => page.eval(`document.querySelectorAll('.px [data-inspector-record$="/gate"]').length === 1`), { what: 'the three strip forms' });
    assert.deepEqual(
      await page.eval(`[...document.querySelectorAll('.px [data-inspector-record] .sc-sec-h')].slice(0, 3).map((e) => e.textContent)`),
      ['Gate', 'Compressor', 'Equalizer'],
    );
    await page.shot('02-audio-inspector');

    await page.eval(`(() => { const i = document.querySelector('.px input[id$="-gate-root-openThreshold"]'); i.value = '-30'; i.dispatchEvent(new Event('input', { bubbles: true })); })()`);
    await until(async () => (await bus.kv.fetch('playout/main/layer/10/gate'))?.openThreshold === -30, { timeout: 5000, what: 'the gate form write' });
    await page.eval(`(() => { const i = document.querySelector('.px input[id$="-comp-root-ratio"]'); i.value = '4'; i.dispatchEvent(new Event('input', { bubbles: true })); })()`);
    await until(async () => (await bus.kv.fetch('playout/main/layer/10/comp'))?.ratio === 4, { timeout: 5000, what: 'the compressor form write' });
    await page.eval(`(() => { const i = document.querySelector('.px input[id$="-eq-bands-0-gain"]'); i.value = '3'; i.dispatchEvent(new Event('input', { bubbles: true })); })()`);
    await until(async () => {
      const rec = await bus.kv.fetch('playout/main/layer/10/eq');
      return rec?.bands?.length === 4 && rec.bands[0].gain === 3;
    }, { timeout: 5000, what: 'the EQ form write, merged over four bands' });

    // ── mute: a key of its own, so the fader stays where it is; the strip and the master have one each ──
    const mute = (scope) => `document.querySelector('${scope} [data-audio-mute]')`;
    for (const [scope, key] of [['.ap-row[data-layer="10"]', 'playout/main/layer/10/mute'], ['.ap-master', 'playout/main/masterMute']]) {
      const level = await page.eval(`document.querySelector('${scope} sc-fader').value`);
      await page.eval(`${mute(scope)}.click()`);
      await until(async () => (await bus.kv.fetch(key)) === true, { what: `${key} on` });
      await until(() => page.eval(`${mute(scope)}.getAttribute('aria-pressed') === 'true' && ${mute(scope)}.textContent === 'Muted'`), { what: 'the button says so' });
      assert.equal(await page.eval(`document.querySelector('${scope} sc-fader').value`), level);
    }
    await page.shot('02-muted');
    await page.eval(`${mute('.ap-master')}.click()`);
    await until(async () => (await bus.kv.fetch('playout/main/masterMute')) === false, { what: 'the master heard again' });

    // ── meter frame: one four-byte element per layer with a picture in ascending order, then the master last ──
    await bus.kv.put('playout/main/layer/15/volume', 0); // a strip without a picture has no place in the frame
    await until(() => page.eval(`!!document.querySelector('.ap-row[data-layer="15"]')`), { what: 'a layer without a picture' });
    const frame = new Uint8Array([255, 255, 255, 255, 128, 128, 128, 128, 200, 200, 200, 200]);
    bus.publish('playout/main/@meter', frame);
    await wait(100);
    bus.publish('playout/main/@meter', frame);
    await until(() => page.eval(`document.querySelector('.ap-row[data-layer="10"] [data-audio-meter]').value > 0.99`), { what: 'the layer meter at 0 dBFS' });
    assert.ok((await page.eval(`document.querySelector('.ap-row[data-layer="20"] [data-audio-meter]').value`)) > 0.45, 'the second layer slice');
    assert.equal(await page.eval(`document.querySelector('.ap-row[data-layer="15"] [data-audio-meter]').value`), 0, 'no meter for a layer without a picture');
    assert.ok((await page.eval(`document.querySelector('.ap-master [data-master-meter]').value`)) > 0.7, 'the master (last four bytes)');

    // ── loudness readout: compact, and silence reads -200 ──
    bus.publish('playout/main/@loudness', {
      momentary: -23.1,
      shortTerm: -23,
      integrated: -23.2,
      range: 4.1,
      truePeak: -1.2,
      samplePeak: -1,
      rms: [-20.1, -20.2],
      correlation: 0.98,
      channels: 2,
      time: Date.now(),
    });
    await until(() => page.eval(`document.querySelector('[data-loud="momentary"]').textContent === '-23.1'`), { what: 'the momentary readout' });
    assert.equal(await page.eval(`document.querySelector('[data-loud="integrated"]').textContent`), '-23.2');
    assert.equal(await page.eval(`document.querySelector('[data-loud="truePeak"]').textContent`), '-1.2');
    assert.doesNotMatch(await page.eval(`[...document.querySelectorAll('.pane-toolbar .tb-text')].map((e) => e.textContent).join(' ')`), /-23\.1/, 'the header does not repeat it');
    bus.publish('playout/main/@loudness', {
      momentary: -200,
      shortTerm: -200,
      integrated: -200,
      range: 0,
      truePeak: -200,
      samplePeak: -200,
      rms: [-200, -200],
      correlation: 1,
      channels: 2,
      time: Date.now(),
    });
    await until(() => page.eval(`document.querySelector('[data-loud="momentary"]').textContent === '-200'`), { what: 'silence as -200' });
    assert.equal(await page.eval(`document.querySelector('[data-loud="truePeak"]').textContent`), '-200');

    // ── the channel picker follows another channel: its master, processor and (no) layers replace the old ones ──
    await page.eval(`(() => { const s = document.querySelector('.pane-toolbar select[title="Channel"]'); s.value = 'aux'; s.dispatchEvent(new Event('change', { bubbles: true })); })()`);
    await until(() => page.eval(`document.querySelector('.ap-master-db').textContent === '-3.0 dB'`), { what: 'the aux master' });
    assert.equal(await page.eval(`document.querySelectorAll('.ap-row').length`), 0, 'the previous channel’s layers are gone');
    await page.eval(`document.querySelector('.ap-master').click()`);
    await until(() => page.eval(`document.querySelector('.px [data-inspector-record="playout/aux/masterProcessor"] select[id$="-masterProcessor-root-preset"]')?.value === 'streaming'`), { what: 'the aux processor preset in the Inspector' });
    assert.equal(await page.eval(`[...document.querySelectorAll('.pane-toolbar .tb-btn')].find((b) => b.title === 'Processor').classList.contains('active')`), false);
    assert.equal(await page.eval(`!document.querySelector('.ap-empty').hidden`), true, 'the empty hint shows');

    assert.deepEqual(page.errors(), [], `console errors: ${JSON.stringify(page.errors())}`);
  },
);
