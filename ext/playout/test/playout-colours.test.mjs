/**
 * Colour inputs browser test: a colour source is an ordinary `playout/input/<i>` record (`kind: "color"`), so the
 * Inputs panel adds it, the Inspector recolours it and the Switcher lists it as a source with a swatch and takes it
 * as the normal input producer. Removing the record removes the source.
 *
 *   HUB_BIN=dist/studio-agent CHROME_BIN="/Applications/Brave Browser.app/Contents/MacOS/Brave Browser" \
 *     node --test ext/playout/test/playout-colours.test.mjs
 */
import assert from 'node:assert/strict';
import test from 'node:test';
import { CHROME, until, wait } from '../../../test/helpers/browser-harness.mjs';
import { startStation } from './helpers/browser-harness.mjs';

test(
  'playout colour inputs: the Inputs panel adds one, the Inspector recolours it and the Switcher takes it',
  { timeout: 120_000, skip: !CHROME ? 'no Chromium-based browser found (set CHROME_BIN)' : undefined },
  async (t) => {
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
    const tree = {
      type: 'split',
      id: 's1',
      direction: 'horizontal',
      ratio: 0.3,
      a: { type: 'pane', id: 'p1', tabs: [{ id: 't1', panel: 'playout/inputs' }], activePanel: 't1' },
      b: {
        type: 'split',
        id: 's2',
        direction: 'horizontal',
        ratio: 0.55,
        a: {
          type: 'pane',
          id: 'p2',
          tabs: [{ id: 't2', panel: 'playout/switcher', state: { channel: 'main', bus: 10, keys: [20], black: 1000, showPreview: false } }],
          activePanel: 't2',
        },
        b: { type: 'pane', id: 'p3', tabs: [{ id: 't3', panel: 'shell/inspector' }], activePanel: 't3' },
      },
    };
    const { bus, page } = await startStation(t, {
      prefix: 'studio-playout-colours-',
      layout: 'playout-colours',
      width: 1400,
      height: 900,
      seed: {
        'config/ext/playout': { enabled: true },
        'layout/playout-colours': { id: 'playout-colours', name: 'Playout colours', order: 0, tree },
        'channel/playout/main': channel,
        'playout/main/layer/10/label': 'Bus',
        'playout/main/layer/10/producer': { type: 'color', color: '#000000' },
        'playout/main/layer/10/on': true,
        'playout/main/layer/10/live': { producer: { type: 'color', color: '#000000' }, next: null, visible: true, inputs: [], transition: null, fade: null, tweens: {} },
        'playout/input/red': { name: 'Red', order: 0, kind: 'color', color: '#ff0000', audio: { gain: 0, delay: 0 } },
        'playout/input/blue': { name: 'Blue', order: 1, kind: 'color', color: '#0000ff', audio: { gain: 0, delay: 0 } },
      },
    });

    await until(() => page.eval(`!!document.querySelector('.sw') && !!document.querySelector('.pi') && !!document.querySelector('.sc-empty')`), { timeout: 20_000, what: 'the three panels' }); // the Inspector is empty until something is selected

    // The seeded colour inputs are Switcher sources with their swatches.
    await until(() => page.eval(`!!document.querySelector('.sw-srcs .sw-src[data-source="input:red"]')`), { timeout: 20_000, what: 'the red source' });
    const label = (id) => page.eval(`document.querySelector('.sw-srcs .sw-src[data-source="input:${id}"] .sw-src-t')?.textContent ?? null`);
    const swatch = (id) => page.eval(`(() => { const s = document.querySelector('.sw-srcs .sw-src[data-source="input:${id}"] .sw-swatch'); return s ? getComputedStyle(s).backgroundColor : null; })()`);
    assert.equal(await label('red'), 'Red');
    assert.equal(await swatch('red'), 'rgb(255, 0, 0)');
    assert.equal(await label('blue'), 'Blue');

    // A program take writes the ordinary input producer.
    await page.eval(`document.querySelector('.sw-srcs .sw-src[data-source="input:red"]').dispatchEvent(new MouseEvent('click', { bubbles: true, shiftKey: true }))`);
    await until(async () => {
      const v = await bus.kv.fetch('playout/main/layer/10/producer');
      return v?.type === 'input' && v.input === 'red';
    }, { what: 'the red take' });

    // The Inputs panel's Add menu adds a colour source.
    await page.eval(`[...document.querySelectorAll('.pane-toolbar .tb-btn')].find((b) => b.title === 'Add input').click()`);
    await until(() => page.eval(`[...document.querySelectorAll('.picker:not(.ac) .picker-item')].some((e) => e.textContent.trim() === 'Colour')`), { what: 'the colour add item' });
    await page.eval(`[...document.querySelectorAll('.picker:not(.ac) .picker-item')].find((e) => e.textContent.trim() === 'Colour').click()`);
    const added = await until(async () => {
      for (const key of await bus.kv.keys('playout/input/**')) {
        const rec = await bus.kv.fetch(key);
        if (rec?.kind === 'color' && !['red', 'blue'].includes(key.slice('playout/input/'.length))) return { key, rec };
      }
      return null;
    }, { timeout: 10_000, what: 'the added colour input' });
    const addedId = added.key.slice('playout/input/'.length);
    assert.equal(added.rec.color, '#ff0000');
    assert.equal(added.rec.name, 'Colour 1');
    assert.deepEqual(added.rec.audio, { gain: 0, delay: 0 });
    assert.equal(Number.isInteger(added.rec.order), true);

    // The new row is selected; the Inspector recolours it.
    await until(() => page.eval(`!!document.querySelector('.px [data-inspector-record="playout/input/${addedId}"] input[id$="-color"]')`), { timeout: 10_000, what: 'the colour field' });
    await page.eval(`(() => { const i = document.querySelector('.px [data-inspector-record="playout/input/${addedId}"] input[id$="-color"]'); i.value = '#ffaa00'; i.dispatchEvent(new Event('input', { bubbles: true })); })()`);
    await until(async () => (await bus.kv.fetch(added.key))?.color === '#ffaa00', { timeout: 5000, what: 'the colour write' });

    // The Switcher's source follows the record: a new button, the new label and swatch.
    await until(() => page.eval(`!!document.querySelector('.sw-srcs .sw-src[data-source="input:${addedId}"]')`), { timeout: 10_000, what: 'the added source button' });
    assert.equal(await label(addedId), 'Colour 1');
    assert.equal(await swatch(addedId), 'rgb(255, 170, 0)');
    await page.eval(`document.querySelector('.sw-srcs .sw-src[data-source="input:${addedId}"]').dispatchEvent(new MouseEvent('click', { bubbles: true, shiftKey: true }))`);
    await until(async () => {
      const v = await bus.kv.fetch('playout/main/layer/10/producer');
      return v?.type === 'input' && v.input === addedId;
    }, { what: 'the added colour take' });

    // Removing the record removes the source (the row action is a hold).
    await until(() => page.eval(`[...document.querySelectorAll('.pi-tbl .sc-tbl-row')].some((r) => r.querySelector('.pi-name')?.textContent === 'Colour 1')`), { what: 'the added row' });
    await page.eval(`(() => {
      const row = [...document.querySelectorAll('.pi-tbl .sc-tbl-row')].find((r) => r.querySelector('.pi-name')?.textContent === 'Colour 1');
      row.querySelector('.sc-act').dispatchEvent(new PointerEvent('pointerdown', { button: 0, bubbles: true }));
    })()`);
    await wait(700);
    await page.eval(`(() => {
      const row = [...document.querySelectorAll('.pi-tbl .sc-tbl-row')].find((r) => r.querySelector('.pi-name')?.textContent === 'Colour 1');
      row?.querySelector('.sc-act')?.dispatchEvent(new PointerEvent('pointerup', { button: 0, bubbles: true }));
    })()`);
    await until(async () => (await bus.kv.fetch(added.key).catch(() => null)) == null, { what: 'the removed colour record' });
    await until(() => page.eval(`!document.querySelector('.sw-srcs .sw-src[data-source="input:${addedId}"]')`), { what: 'the removed source button' });

    assert.deepEqual(page.errors(), [], `console errors: ${JSON.stringify(page.errors())}`);
  },
);
