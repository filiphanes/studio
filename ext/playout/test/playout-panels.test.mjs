/**
 * Browser-level test of the playout Layers and Switcher panels, driven over CDP with a headless
 * Chromium browser. A scratch hub serves a seeded layout; a real bus client asserts that the operator
 * controls write the keys the manifest declares.
 *
 *   HUB_BIN=dist/studio-agent CHROME_BIN="/Applications/Brave Browser.app/Contents/MacOS/Brave Browser" \
 *     node test/run.mjs ext/playout/test/playout-panels.test.mjs
 *
 * The backend (it checks and stores writes, no layer state machine yet), so this test drives the
 * panels' parameter writes; command-driven AUTO/CUT and the live tally flip need the layer state machine and are covered by the
 * playout workflow test once it lands.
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
const red = { type: 'color', color: '#ff0000' };
const green = { type: 'color', color: '#00ff00' };

test(
  'playout panels: layers drive their keys, switcher drives preview/program, T-bar, keys and black',
  { timeout: 120_000, skip: !CHROME ? 'no Chromium-based browser found (set CHROME_BIN)' : undefined },
  async (t) => {
    const tree = {
      type: 'split',
      id: 's1',
      direction: 'horizontal',
      ratio: 0.62,
      a: {
        type: 'split',
        id: 's2',
        direction: 'horizontal',
        ratio: 0.68,
        a: { type: 'pane', id: 'p1', tabs: [{ id: 't1', panel: 'playout/layers' }], activePanel: 't1' },
        b: { type: 'pane', id: 'p3', tabs: [{ id: 't3', panel: 'shell/inspector' }], activePanel: 't3' },
      },
      b: { type: 'pane', id: 'p2', tabs: [{ id: 't2', panel: 'playout/switcher' }], activePanel: 't2' },
    };
    const now = Date.now();
    const { bus, page } = await startStation(t, {
      prefix: 'studio-playout-panels-',
      layout: 'playout-panels',
      seed: {
        'config/ext/playout': { enabled: true },
        'layout/playout-panels': { id: 'playout-panels', name: 'Playout panels', order: 0, tree },
        'channel/playout/main': channel,
        'playout/input/cam1': { name: 'Camera 1', order: 0, kind: 'stream', uri: 'rtsp://example/one', audio: { gain: 0, delay: 0 } },
        'playout/input/cam2': { name: 'Camera 2', order: 1, kind: 'stream', uri: 'rtsp://example/two', audio: { gain: 0, delay: 0 } },
        'playout/main/layer/10/label': 'Opening',
        'playout/main/layer/10/producer': red,
        'playout/main/layer/10/next': green,
        'playout/main/layer/10/on': true,
        'playout/main/layer/10/blend': 'normal',
        'playout/main/layer/10/volume': 0,
        'playout/main/layer/10/live': { producer: red, next: green, visible: true, inputs: [], transition: null, fade: null, tweens: {} },
        'playout/main/layer/20/label': 'Clip',
        'playout/main/layer/20/producer': { type: 'media', file: 'ograf/media/clip.mp4' },
        'playout/main/layer/20/volume': -6,
        'playout/main/layer/20/paused': false,
        'playout/main/layer/20/position': 0,
        'playout/main/layer/20/live': {
          producer: { type: 'media', file: 'ograf/media/clip.mp4' },
          next: null,
          visible: true,
          inputs: [],
          transition: null,
          fade: null,
          tweens: {},
          file: 'ograf/media/clip.mp4',
          paused: false,
          position: 0,
          startedAt: now,
          start: 0,
          end: 0,
          loop: false,
          speed: 1,
          duration: 60,
        },
      },
    });

    // The panels, commands and schemas follow the extension's enabled state; the backend's own wiring
    // may still be landing, so the command-driven checks below are skipped when it is not serving yet.
    const commandsReady = await until(
      () => bus.request('playout/@command/clear', { channel: 'main', layer: 999999 }, { timeout: 800 }).then(() => true).catch(() => false),
      { timeout: 12_000, interval: 300, what: 'playout commands' },
    ).catch(() => false);
    t.diagnostic(commandsReady ? 'playout commands are served: AUTO, CUT and the T-bar are exercised' : 'playout commands are not served yet: command checks skipped');

    // ── layers ──
    await until(() => page.eval(`document.querySelectorAll('.pl-row').length === 2`), { timeout: 20_000, what: 'two layer rows' });
    assert.deepEqual(await page.eval(`[...document.querySelectorAll('.pl-row')].map((r) => r.dataset.layer)`), ['20', '10'], 'top z-order first');
    assert.equal(await page.eval(`document.querySelector('.pl-row[data-layer="20"] .pl-prod').textContent.includes('clip.mp4')`), true);
    assert.equal(await page.eval(`document.querySelector('.pl-row[data-layer="10"] .pl-next').classList.contains('loaded')`), true, 'a loaded next is green');
    assert.equal(await page.eval(`document.querySelector('.pl-row[data-layer="10"]').classList.contains('is-live')`), true, 'a visible layer of a tally channel is red');
    await page.shot('01-layers');
    await bus.kv.put('playout/main/layer/30/volume', 0);
    await until(() => page.eval(`document.querySelector('.pl-row[data-layer="30"] .pl-label')?.textContent === ''`), { what: 'a layer without a name: its number is in the # column only' });
    await bus.kv.delete('playout/main/layer/30/volume');
    await until(() => page.eval(`document.querySelectorAll('.pl-row').length === 2`), { what: 'two layer rows again' });

    // On, blend and volume write their keys.
    await page.eval(`document.querySelector('.pl-row[data-layer="10"] [data-layer-on]').shadowRoot.querySelector('button').click()`);
    await until(async () => (await bus.kv.fetch('playout/main/layer/10/on')) === false, { what: 'the on toggle write' });
    await page.eval(`(() => { const s = document.querySelector('.pl-row[data-layer="10"] [data-blend]'); s.value = 'screen'; s.dispatchEvent(new Event('change', { bubbles: true })); })()`);
    await until(async () => (await bus.kv.fetch('playout/main/layer/10/blend')) === 'screen', { what: 'the blend write' });
    await page.eval(`document.querySelector('.pl-row[data-layer="10"] [data-volume]').dispatchEvent(new CustomEvent('input', { detail: { value: 1 }, bubbles: true, composed: true }))`);
    await until(async () => (await bus.kv.fetch('playout/main/layer/10/volume')) === 12, { what: 'the volume knob write' });
    await page.eval(`document.querySelector('.pl-row[data-layer="10"] [data-volume]').scrollIntoView({ inline: 'center' })`);
    await page.shot('01-layers-volume');
    await page.eval(`document.querySelector('.pl-row[data-layer="10"] .pl-label').scrollIntoView({ inline: 'nearest' })`);

    // Clicking a layer selects it; the Inspector edits the manifest forms.
    await page.eval(`document.querySelector('.pl-row[data-layer="10"] .pl-label').click()`);
    await until(() => page.eval(`document.querySelector('.pl-row[data-layer="10"]').classList.contains('sel')`), { what: 'the selected layer row' });
    await until(() => page.eval(`document.querySelectorAll('.px [data-inspector-record]').length === 6`), { what: 'the layer forms in the Inspector' });
    assert.deepEqual(
      await page.eval(`[...document.querySelectorAll('.px [data-inspector-record] .sc-sec-h')].map((e) => e.textContent)`),
      ['Transform', 'Transition', 'Fade', 'Gate', 'Compressor', 'Equalizer'],
    );
    await page.shot('02-layers-inspector');
    await page.eval(`(() => { const i = document.querySelector('[data-inspector-live="playout/main/layer/10"] input[id$="-label"]'); i.value = 'Overture'; i.dispatchEvent(new Event('input', { bubbles: true })); })()`);
    await until(async () => (await bus.kv.fetch('playout/main/layer/10/label')) === 'Overture', { timeout: 5000, what: 'the label write' });
    await page.eval(`(() => { const i = document.querySelector('[data-inspector-record="playout/main/layer/10/transform"] input[id$="-transform-root-x"]'); i.value = '0.25'; i.dispatchEvent(new Event('input', { bubbles: true })); })()`);
    await until(async () => (await bus.kv.fetch('playout/main/layer/10/transform'))?.x === 0.25, { timeout: 5000, what: 'the transform form write' });

    // What operates a layer is made from the manifest: its takes, its switches, and for a clip its loop, speed and trim.
    const live = (n) => `document.querySelector('.px [data-inspector-live="playout/main/layer/${n}"]')`;
    const offered = (n) => page.eval(`[...${live(n)}.querySelectorAll('[data-command], [data-live], .sc-field-label')].filter((e) => e.checkVisibility()).map((e) => e.dataset.command ?? e.dataset.live ?? e.textContent)`);
    const layerControls = ['playout.play', 'playout.cut', 'playout.stop', 'playout.clear', 'on', 'mute', 'Label', 'Blend', 'Volume'];
    assert.deepEqual(await offered(10), layerControls);
    await page.eval(`document.querySelector('.pl-row[data-layer="20"] .pl-label').click()`);
    await until(() => page.eval(`!!${live(20)}`), { what: 'the clip in the Inspector' });
    assert.deepEqual((await offered(20)).sort(), [...layerControls, 'loop', 'paused', 'In point', 'Out point', 'Speed'].sort());
    await page.shot('02-clip-inspector');
    await page.eval(`${live(20)}.querySelector('[data-live="loop"] .sc-btn').click()`);
    await until(async () => (await bus.kv.fetch('playout/main/layer/20/loop')) === true, { what: 'the loop write' });
    assert.equal(await page.eval(`${live(20)}.querySelector('[data-live="on"] .sc-btn').getAttribute('aria-pressed')`), 'true', 'a layer is on until it is switched off');
    if (commandsReady) {
      // CUT is for the layer in the Inspector, not for the one that the Switcher (used last) is on.
      await bus.kv.put('playout/main/layer/20/next', red);
      await page.eval(`document.querySelector('.sw').dispatchEvent(new PointerEvent('pointerdown', { bubbles: true }))`);
      await page.eval(`${live(20)}.querySelector('[data-command="playout.cut"]').click()`);
      await until(async () => (await bus.kv.fetch('playout/main/layer/20/producer'))?.color === red.color, { what: 'the cut on layer 20' });
      assert.deepEqual(await bus.kv.fetch('playout/main/layer/10/next'), green, 'layer 10 keeps what is next');
      await until(async () => !(await offered(20)).includes('loop'), { what: 'no clip, no loop' });
      await bus.kv.put('playout/main/layer/20/next', { type: 'media', file: 'ograf/media/clip.mp4' });
      await bus.request('playout/@command/cut', { channel: 'main', layer: 20 });
      await until(async () => (await offered(20)).includes('loop'), { what: 'the clip again' });
    }

    // The media transport's mini play/pause writes the layer's `paused` key.
    await page.eval(`document.querySelector('.pl-row[data-layer="20"] [data-playpause]').click()`);
    await until(async () => (await bus.kv.fetch('playout/main/layer/20/paused')) === true, { what: 'the transport pause write' });
    // The button toggles the value the station last received: resume once the pause has reached the page too,
    // as an operator would (the storage can have it before the page's watch does).
    await until(() => page.eval(`(async () => (await import('/bus-client.js')).bus.kv.get('playout/main/layer/20/paused') === true)()`), { what: 'the pause on the station' });
    await page.eval(`document.querySelector('.pl-row[data-layer="20"] [data-playpause]').click()`);
    await until(async () => (await bus.kv.fetch('playout/main/layer/20/paused')) === false, { what: 'the transport resume write' });

    // A media library drag onto a row writes `next`, converting the /files URL to a producer path.
    await page.eval(`(() => {
      const row = document.querySelector('.pl-row[data-layer="20"]');
      const dt = new DataTransfer();
      dt.setData('application/x-studio-cue', JSON.stringify({ item: 'media.media', value: '/files/ograf/media/other.mp4', title: 'Other' }));
      row.dispatchEvent(new DragEvent('dragover', { dataTransfer: dt, bubbles: true, cancelable: true }));
      row.dispatchEvent(new DragEvent('drop', { dataTransfer: dt, bubbles: true, cancelable: true }));
    })()`);
    await until(async () => {
      const v = await bus.kv.fetch('playout/main/layer/20/next');
      return v?.type === 'media' && v.file === 'ograf/media/other.mp4';
    }, { what: 'the media drop write' });
    // An output page dropped on a row becomes a `page` producer (the same cue-drag path).
    await page.eval(`(() => {
      const row = document.querySelector('.pl-row[data-layer="20"]');
      const dt = new DataTransfer();
      dt.setData('application/x-studio-cue', JSON.stringify({ item: 'shell.output', value: '/n/ograf/renderer.html?renderer=main', title: 'Renderer' }));
      row.dispatchEvent(new DragEvent('drop', { dataTransfer: dt, bubbles: true, cancelable: true }));
    })()`);
    await until(async () => {
      const v = await bus.kv.fetch('playout/main/layer/20/next');
      return v?.type === 'page' && v.url === '/n/ograf/renderer.html?renderer=main';
    }, { what: 'the output-page drop write' });
    assert.equal(await page.eval(`[...document.querySelectorAll('.pane-toolbar .tb-btn')].some((b) => b.title === 'Add layer')`), true, 'the add-layer menu is in the header');

    // ── switcher ──
    await until(() => page.eval(`document.querySelectorAll('.sw-srcs .sw-src').length === 2`), { timeout: 15_000, what: 'the input source buttons' });
    assert.equal(await page.eval(`document.querySelectorAll('.sw-src .sw-thumb').length`), 0, 'the switcher source buttons have no thumbnails');
    await page.eval(`document.querySelector('.sw-srcs .sw-src[data-source="input:cam1"]').click()`);
    await until(async () => {
      const v = await bus.kv.fetch('playout/main/layer/10/next');
      return v?.type === 'input' && v.input === 'cam1';
    }, { what: 'the preview write' });
    if (commandsReady) {
      // Let the backend's KV watch deliver `next` before the command (bus and KV travel different paths).
      await wait(300);
      // AUTO takes the preview; the program button turns red from the layer's live record.
      await page.eval(`document.querySelector('.sw-auto').click()`);
      await until(async () => (await bus.kv.fetch('playout/main/layer/10/live'))?.producer?.input === 'cam1', { timeout: 5000, what: 'AUTO to take the preview' });
      await until(() => page.eval(`document.querySelector('.sw-srcs .sw-src[data-source="input:cam1"]').classList.contains('on-air')`), { what: 'the AUTO tally' });
    }
    await page.eval(`document.querySelector('.sw-srcs .sw-src[data-source="input:cam2"]').dispatchEvent(new MouseEvent('click', { bubbles: true, shiftKey: true }))`);
    await until(async () => {
      const v = await bus.kv.fetch('playout/main/layer/10/producer');
      return v?.type === 'input' && v.input === 'cam2' && v.transition?.style === 'cut';
    }, { what: 'the program cut write' });
    if (commandsReady) {
      await until(async () => (await bus.kv.fetch('playout/main/layer/10/live'))?.producer?.input === 'cam2', { timeout: 5000, what: 'the program cut to land' });
      await until(() => page.eval(`document.querySelector('.sw-srcs .sw-src[data-source="input:cam2"]').classList.contains('on-air')`), { what: 'the program tally' });
    }

    // Header transition controls write the bus transition with swap forced on.
    await page.eval(`(() => { const s = document.querySelector('.pane-toolbar select[title="Transition style"]'); s.value = 'dip'; s.dispatchEvent(new Event('change', { bubbles: true })); })()`);
    await until(async () => {
      const t = await bus.kv.fetch('playout/main/layer/10/transition');
      return t?.style === 'dip' && t.swap === true;
    }, { what: 'the transition style write' });
    await page.eval(`(() => { const i = document.querySelector('.pane-toolbar input[title="Duration (ms)"]'); i.value = '900'; i.dispatchEvent(new Event('input', { bubbles: true })); })()`);
    await until(async () => (await bus.kv.fetch('playout/main/layer/10/transition'))?.duration === 900, { timeout: 5000, what: 'the transition duration write' });

    // The T-bar writes mix latest-wins; dragged to 1 it completes a manual take.
    await page.eval(`document.querySelector('.sw-srcs .sw-src[data-source="input:cam1"]').click()`);
    await until(async () => {
      const v = await bus.kv.fetch('playout/main/layer/10/next');
      return v?.type === 'input' && v.input === 'cam1';
    }, { what: 'the second preview write' });
    await wait(300); // the backend's KV watch before the mix writes
    await page.eval(`document.querySelector('.sw-tbar sc-fader').dispatchEvent(new CustomEvent('input', { detail: { value: 0.5 }, bubbles: true, composed: true }))`);
    await until(async () => (await bus.kv.fetch('playout/main/layer/10/mix')) === 0.5, { what: 'the T-bar mix write' });
    await page.eval(`document.querySelector('.sw-tbar sc-fader').dispatchEvent(new CustomEvent('input', { detail: { value: 1 }, bubbles: true, composed: true }))`);
    await until(async () => (await bus.kv.fetch('playout/main/layer/10/mix')) === 1, { what: 'the T-bar at 1' });
    if (commandsReady) {
      await until(async () => (await bus.kv.fetch('playout/main/layer/10/live'))?.producer?.input === 'cam1', { timeout: 5000, what: 'the T-bar take to complete' });
      await until(() => page.eval(`document.querySelector('.sw-srcs .sw-src[data-source="input:cam1"]').classList.contains('on-air')`), { what: 'the T-bar program tally' });
      await until(async () => (await bus.kv.fetch('playout/main/layer/10/live'))?.next?.input === 'cam2', { what: 'swap to put the old program on preview' });
      await until(() => page.eval(`document.querySelector('.sw-srcs .sw-src[data-source="input:cam2"]').classList.contains('is-next')`), { what: 'the preview tally' });

      // CUT takes the preview immediately, with the same swap rule.
      await wait(300);
      await page.eval(`document.querySelector('.sw-cut').click()`);
      await until(async () => (await bus.kv.fetch('playout/main/layer/10/live'))?.producer?.input === 'cam2', { timeout: 5000, what: 'CUT to take the preview' });
      await until(() => page.eval(`document.querySelector('.sw-srcs .sw-src[data-source="input:cam2"]').classList.contains('on-air')`), { what: 'the CUT tally' });
      // The CUT still swaps: the picture it replaced is the new preview (the program click's own cut transition
      // must not travel with that picture and turn the next CUT into a consume).
      await until(async () => (await bus.kv.fetch('playout/main/layer/10/live'))?.next?.input === 'cam1', { what: 'the CUT stages the replaced picture' });
      await until(() => page.eval(`document.querySelector('.sw-srcs .sw-src[data-source="input:cam1"]').classList.contains('is-next')`), { what: 'the preview tally after CUT' });

      // The same input in program and preview keeps both tallies.
      await page.eval(`document.querySelector('.sw-srcs .sw-src[data-source="input:cam2"]').click()`);
      await until(async () => {
        const v = await bus.kv.fetch('playout/main/layer/10/next');
        return v?.type === 'input' && v.input === 'cam2';
      }, { what: 'the same-input preview write' });
      await until(() => page.eval(`document.querySelector('.sw-srcs .sw-src[data-source="input:cam2"]').classList.contains('on-air') && document.querySelector('.sw-srcs .sw-src[data-source="input:cam2"]').classList.contains('is-next')`), { what: 'both tallies for the same input' });
    }

    // Key and black layers toggle `on`; black creates its color producer.
    await page.eval(`document.querySelector('.sw-keys [data-key-layer="20"]').shadowRoot.querySelector('button').click()`);
    await until(async () => (await bus.kv.fetch('playout/main/layer/20/on')) === false, { what: 'the key toggle' });
    await until(() => page.eval(`!document.querySelector('.sw-keys [data-key-layer="20"]').checked`), { what: 'the key toggle to show off' });
    await page.eval(`document.querySelector('.sw-keys [data-key-black]').shadowRoot.querySelector('button').click()`);
    await until(async () => {
      const p = await bus.kv.fetch('playout/main/layer/1000/producer');
      return p?.type === 'color' && p.color === '#000000' && (await bus.kv.fetch('playout/main/layer/1000/on')) === true;
    }, { what: 'the black layer write' });

    // Number keys 1–9 load preview with the panel-local command.
    await page.eval(`document.querySelector('.sw-srcs .sw-src[data-source="input:cam1"]').focus()`);
    await page.key('Digit2');
    await until(async () => {
      const v = await bus.kv.fetch('playout/main/layer/10/next');
      return v?.type === 'input' && v.input === 'cam2';
    }, { what: 'the number-key preview' });
    await page.shot('03-switcher');

    if (commandsReady) {
      // The row's play/stop actions run the same layer commands with their explicit layer.
      await wait(300); // the KV `next` write before the take
      await page.eval(`document.querySelector('.pl-row[data-layer="10"] [data-layer-action="play"]').click()`);
      await until(async () => (await bus.kv.fetch('playout/main/layer/10/live'))?.producer?.input === 'cam2', { timeout: 5000, what: 'the row play action' });
      await page.eval(`document.querySelector('.pl-row[data-layer="10"] [data-layer-action="stop"]').click()`);
      await until(async () => (await bus.kv.fetch('playout/main/layer/10/live'))?.producer === null, { timeout: 5000, what: 'the row stop action' });

      // Clear is destructive: one click only asks, a second one removes the layer.
      await page.confirm(`document.querySelector('.pl-row[data-layer="20"] [data-layer-action="clear"]')`);
      await until(async () => (await bus.kv.fetch('playout/main/layer/20/producer')) === undefined, { timeout: 5000, what: 'the confirmed clear' });
    }

    assert.deepEqual(page.errors(), [], `console errors: ${JSON.stringify(page.errors())}`);
  },
);

test(
  'playout channels: add one, edit its record in the Inspector, remove it with a second click',
  { timeout: 120_000, skip: !CHROME ? 'no Chromium-based browser found (set CHROME_BIN)' : undefined },
  async (t) => {
    const tree = {
      type: 'split',
      id: 's1',
      direction: 'horizontal',
      ratio: 0.6,
      a: { type: 'pane', id: 'p1', tabs: [{ id: 't1', panel: 'playout/channels' }], activePanel: 't1' },
      b: { type: 'pane', id: 'p2', tabs: [{ id: 't2', panel: 'shell/inspector' }], activePanel: 't2' },
    };
    const { bus, page } = await startStation(t, {
      prefix: 'studio-playout-channels-',
      layout: 'playout-channels',
      seed: {
        'config/ext/playout': { enabled: true },
        'layout/playout-channels': { id: 'playout-channels', name: 'Playout channels', order: 0, tree },
        'channel/playout/main': channel,
      },
    });

    // The seeded channel is the one row, with its format.
    await until(() => page.eval(`document.querySelectorAll('.ch-tbl .sc-tbl-body [data-col="name"]').length === 1`), { timeout: 20_000, what: 'the seeded channel row' });
    assert.equal(await page.eval(`document.querySelector('.ch-tbl .sc-tbl-body [data-col="name"]').textContent`), 'Program');
    assert.equal(await page.eval(`document.querySelector('.ch-tbl .sc-tbl-body [data-col="width"]').textContent`), '1920');
    assert.equal(await page.eval(`document.querySelector('.ch-tbl .sc-tbl-body [data-col="height"]').textContent`), '1080');
    assert.equal(await page.eval(`document.querySelector('.ch-tbl .sc-tbl-body [data-col="frameRate"]').textContent`), '50');
    assert.equal(await page.eval(`document.querySelector('.ch-tbl .sc-tbl-body [data-col="sampleRate"]').textContent`), '48000');
    assert.equal(await page.eval(`document.querySelector('.ch-tbl .sc-tbl-body [data-col="audioChannels"]').textContent`), '2');

    await page.shot('channels');

    // Add one at the first preset: a full schema-valid record, named from the catalog.
    await page.eval(`[...document.querySelectorAll('.pane-toolbar .tb-btn')].find((b) => b.title === 'Add channel').click()`);
    await until(() => page.eval(`[...document.querySelectorAll('.picker:not(.ac) .picker-item')].some((e) => e.textContent.trim() === '1920 × 1080')`), { what: 'the add-channel menu' });
    await page.eval(`[...document.querySelectorAll('.picker:not(.ac) .picker-item')].find((e) => e.textContent.trim() === '1920 × 1080').click()`);
    const key = await until(async () => (await bus.kv.keys('channel/playout/**')).find((k) => k !== 'channel/playout/main'), { timeout: 10_000, what: 'the new channel record' });
    const record = await bus.kv.fetch(key);
    assert.equal(record.name, 'Channel 1');
    assert.equal(record.order, 1);
    assert.equal(record.width, 1920);
    assert.equal(record.height, 1080);
    assert.equal(record.frameRate, 60);
    assert.equal(record.sampleRate, 48000);
    assert.equal(record.audioChannels, 2);
    assert.equal(record.background, '#000000');
    assert.equal(record.tally, false);

    // The new channel is selected for the Inspector, whose form edits the whole record.
    await until(() => page.eval(`document.querySelectorAll('.ch-tbl .sc-tbl-body [data-col="name"]').length === 2`), { what: 'two channel rows' });
    await until(() => page.eval(`document.querySelector('.ch-tbl .sc-tbl-row.sel [data-col="name"]')?.textContent === 'Channel 1'`), { what: 'the selected channel row' });
    await until(() => page.eval(`!!document.querySelector('[data-inspector-record="${key}"] input[id$="-name"]')`), { timeout: 10_000, what: 'the channel form in the Inspector' });
    await page.eval(`(() => { const i = document.querySelector('[data-inspector-record="${key}"] input[id$="-name"]'); i.value = 'Stage'; i.dispatchEvent(new Event('input', { bubbles: true })); })()`);
    await until(async () => (await bus.kv.fetch(key))?.name === 'Stage', { timeout: 5000, what: 'the channel name write' });
    await until(() => page.eval(`[...document.querySelectorAll('.ch-tbl .sc-tbl-body [data-col="name"]')].some((e) => e.textContent === 'Stage')`), { what: 'the renamed row' });

    // Its master and what stops its outputs, but no stinger: it has none.
    const live = `document.querySelector('[data-inspector-live="${key}"]')`;
    assert.deepEqual(await page.eval(`[...${live}.querySelectorAll('[data-command], [data-live], .sc-field-label')].filter((e) => e.checkVisibility()).map((e) => e.dataset.command ?? e.dataset.live ?? e.textContent)`), ['playout.stopOutputs', 'masterMute', 'Master volume']);
    await page.shot('channel-inspector');
    await page.eval(`${live}.querySelector('[data-live="masterMute"] .sc-btn').click()`);
    await until(async () => (await bus.kv.fetch(`playout/${key.split('/').at(-1)}/masterMute`)) === true, { timeout: 5000, what: 'the master mute write' });

    // Removal takes a second click, like an input or a layer.
    await page.confirm(`[...document.querySelectorAll('.ch-tbl .sc-tbl-row')].find((r) => r.querySelector('[data-col="name"]')?.textContent === 'Stage').querySelector('.sc-row-actions button')`);
    await until(async () => (await bus.kv.fetch(key)) === undefined, { timeout: 5000, what: 'the confirmed channel remove' });
    await until(() => page.eval(`document.querySelectorAll('.ch-tbl .sc-tbl-body [data-col="name"]').length === 1`), { what: 'the remaining channel row' });
    assert.equal(await page.eval(`document.querySelector('.ch-tbl .sc-tbl-body [data-col="name"]').textContent`), 'Program');

    assert.deepEqual(page.errors(), [], `console errors: ${JSON.stringify(page.errors())}`);
  },
);

test(
  'playout channels survive a refresh: the selected channel and the records are still there',
  { timeout: 120_000, skip: !CHROME ? 'no Chromium-based browser found (set CHROME_BIN)' : undefined },
  async (t) => {
    const tree = {
      type: 'split',
      id: 's1',
      direction: 'horizontal',
      ratio: 0.55,
      a: { type: 'pane', id: 'p1', tabs: [{ id: 't1', panel: 'playout/layers' }], activePanel: 't1' },
      b: { type: 'pane', id: 'p2', tabs: [{ id: 't2', panel: 'playout/channels' }], activePanel: 't2' },
    };
    const { hub, bus, page } = await startStation(t, {
      prefix: 'studio-playout-refresh-',
      layout: 'playout-refresh',
      seed: {
        'config/ext/playout': { enabled: true },
        'layout/playout-refresh': { id: 'playout-refresh', name: 'Playout refresh', order: 0, tree },
        'channel/playout/main': channel,
        'channel/playout/side': { ...channel, name: 'Side', order: 1, tally: false },
      },
    });

    // Both channels are in the Layers picker and the Channels table.
    await until(() => page.eval(`(() => {
      const s = [...document.querySelectorAll('.pane-toolbar select')].find((el) => [...el.options].some((o) => o.textContent === 'Side'));
      return !!s && [...s.options].some((o) => o.textContent === 'Program');
    })()`), { timeout: 20_000, what: 'the Layers channel picker' });
    await until(() => page.eval(`[...document.querySelectorAll('.ch-tbl .sc-tbl-body [data-col="name"]')].some((e) => e.textContent === 'Side')`), { timeout: 20_000, what: 'the Side channel row' });

    // Select Side and refresh at once: the panel state is flushed on pagehide, not only after the debounce.
    await page.eval(`(() => {
      const s = [...document.querySelectorAll('.pane-toolbar select')].find((el) => [...el.options].some((o) => o.textContent === 'Side'));
      s.value = 'side';
      s.dispatchEvent(new Event('change', { bubbles: true }));
    })()`);
    await page.navigate(`http://127.0.0.1:${hub.port}/playout-refresh`);
    await until(() => page.eval(`document.readyState === 'complete'`), { what: 'the refreshed page load' });
    await until(() => page.eval(`[...document.querySelectorAll('.ch-tbl .sc-tbl-body [data-col="name"]')].some((e) => e.textContent === 'Side')`), { timeout: 20_000, what: 'the Side channel row after refresh' });
    await until(() => page.eval(`(() => {
      const s = [...document.querySelectorAll('.pane-toolbar select')].find((el) => [...el.options].some((o) => o.textContent === 'Side'));
      return s?.value === 'side';
    })()`), { timeout: 20_000, what: 'Side still selected after refresh' });
    const saved = await until(async () => {
      const rec = await bus.kv.fetch('layout/playout-refresh');
      return rec?.tree?.a?.tabs?.[0]?.state?.channel === 'side' && rec;
    }, { timeout: 10_000, what: 'the layout tab state with channel side' });
    assert.equal(saved.tree.a.tabs[0].state.channel, 'side');
    assert.ok(await bus.kv.fetch('channel/playout/side'), 'the Side channel record survives');
    assert.deepEqual(page.errors(), [], `console errors: ${JSON.stringify(page.errors())}`);
  },
);

// A panel behind another one is given nothing until it is seen. It once took that for "no such mix", saved none for every station, and
// came up on whichever was read first.
test(
  'playout panels behind another one keep the mix they were saved with',
  { timeout: 60_000, skip: !CHROME ? 'no Chromium-based browser found (set CHROME_BIN)' : undefined },
  async (t) => {
    const behind = ['layers', 'switcher', 'outputs', 'audio'];
    const tabs = [{ id: 'front', panel: 'playout/inputs' }, ...behind.map((id) => ({ id, panel: `playout/${id}`, state: { channel: 'side' } }))];
    const { bus, page } = await startStation(t, {
      prefix: 'studio-playout-behind-',
      layout: 'behind',
      seed: {
        'config/ext/playout': { enabled: true },
        'layout/behind': { id: 'behind', name: 'Behind', order: 0, tree: { type: 'pane', id: 'p1', tabs, activePanel: 'front' } },
        'channel/playout/main': channel,
        'channel/playout/side': { ...channel, name: 'Side', order: 1, tally: false },
      },
    });
    const saved = async () => (await bus.kv.fetch('layout/behind')).tree.tabs.slice(1).map((tab) => tab.state.channel);
    await until(() => page.eval(`document.querySelectorAll('.panel-host').length === 5 && !!document.querySelector('.tab-cycle')`), { timeout: 20_000, what: 'the panels' });
    await wait(1500); // longer than a panel's state takes to be saved
    assert.deepEqual(await saved(), behind.map(() => 'side'));
    for (const [i, id] of behind.entries()) {
      await page.eval(`document.querySelector('.tab-cycle').click()`);
      await until(() => page.eval(`document.querySelectorAll('.picker-item').length === 5`), { what: 'the list of panels' });
      await page.eval(`document.querySelectorAll('.picker-item')[${i + 1}].click()`);
      const shown = await until(() => page.eval(`document.querySelector('.tab-cycle').textContent === '${i + 2}/5' && [...document.querySelectorAll('.pane-header select')].find((s) => [...s.options].some((o) => o.textContent === 'Side'))?.value`), { what: `the mix of ${id}` });
      assert.equal(shown, 'side', id);
    }
    await wait(1500);
    assert.deepEqual(await saved(), behind.map(() => 'side'));
    assert.deepEqual(page.errors(), [], `console errors: ${JSON.stringify(page.errors())}`);
  },
);
