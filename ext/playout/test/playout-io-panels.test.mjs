/**
 * Browser-level test of the playout Inputs and Outputs panels, driven over CDP with headless Chromium.
 * A scratch hub serves a layout with both panels; a real bus client asserts that adding an SRT input writes a
 * valid `playout/input/<i>` record, editing it writes the field, and the output toggle writes the `on` key (on by a
 * press, off by a press-and-hold). Zero console errors is part of the acceptance.
 *
 *   HUB_BIN=dist/studio-agent CHROME_BIN="/Applications/Brave Browser.app/Contents/MacOS/Brave Browser" \
 *     node --test ext/playout/test/playout-io-panels.test.mjs
 */
import assert from 'node:assert/strict';
import test from 'node:test';
import { CHROME, until, wait } from '../../../test/helpers/browser-harness.mjs';
import { startStation } from './helpers/browser-harness.mjs';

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

test(
  'playout inputs/outputs: add SRT and text inputs, edit them, add an output and switch it on and off',
  { timeout: 120_000, skip: !CHROME ? 'no Chromium-based browser found (set CHROME_BIN)' : undefined },
  async (t) => {
    const tree = {
      type: 'split',
      id: 's1',
      direction: 'horizontal',
      ratio: 0.68,
      a: {
        type: 'split',
        id: 's2',
        direction: 'vertical',
        ratio: 0.5,
        a: { type: 'pane', id: 'p1', tabs: [{ id: 't1', panel: 'playout/inputs' }], activePanel: 't1' },
        b: { type: 'pane', id: 'p2', tabs: [{ id: 't2', panel: 'playout/outputs' }], activePanel: 't2' },
      },
      b: { type: 'pane', id: 'p3', tabs: [{ id: 't3', panel: 'shell/inspector' }], activePanel: 't3' },
    };
    const { bus, page } = await startStation(t, {
      prefix: 'studio-playout-io-',
      layout: 'playout-io',
      seed: {
        'config/ext/playout': { enabled: true },
        'config/ext/ograf': { enabled: true },
        'layout/playout-io': { id: 'playout-io', name: 'Playout I/O', order: 0, tree },
        'channel/playout/main': channel,
        'channel/media/main': { name: 'Playback', order: 0 },
        'channel/ograf/main': { name: 'Program', width: 1920, height: 1080, frameRate: 50, order: 0 },
      },
    });

    await until(() => page.eval(`!!document.querySelector('.pi') && !!document.querySelector('.po')`), { timeout: 20_000, what: 'both panels' });

    // ── inputs: the add menu writes a schema-valid SRT record ──
    await page.eval(`[...document.querySelectorAll('.pane-toolbar .tb-btn')].find((b) => b.title === 'Add input').click()`);
    await until(() => page.eval(`[...document.querySelectorAll('.picker:not(.ac) .picker-item')].some((e) => e.textContent.trim() === 'SRT')`), { what: 'the input add menu' });
    await page.eval(`[...document.querySelectorAll('.picker:not(.ac) .picker-item')].find((e) => e.textContent.trim() === 'SRT').click()`);
    const inputKey = await until(async () => {
      const keys = await bus.kv.keys('playout/input/**');
      return keys.find((k) => /^playout\/input\/[^\/]+$/.test(k));
    }, { timeout: 10_000, what: 'the SRT input record' });
    const input = await bus.kv.fetch(inputKey);
    assert.equal(input.kind, 'srt');
    assert.equal(input.name, 'SRT 1');
    assert.equal(input.mode, 'listener');
    assert.match(input.uri, /^srt:\/\/0\.0\.0\.0:\d+$/);
    assert.deepEqual(input.audio, { gain: 0, delay: 0 });
    assert.equal(input.always, undefined, 'a listener is always on in the backend; no always key is written');
    assert.equal(Number.isInteger(input.order), true);

    // Clicking the row selects the input; the Inspector edits its record form.
    await until(() => page.eval(`[...document.querySelectorAll('.pi-tbl .pi-name')].some((e) => e.textContent === 'SRT 1')`), { timeout: 10_000, what: 'the input row' });
    assert.equal(await page.eval(`[...document.querySelectorAll('.pi-tbl .sc-tbl-th')].some((e) => e.textContent.includes('Tally'))`), false, 'the tally column is hidden until the operator shows it');
    assert.equal(await page.eval(`[...document.querySelectorAll('.pi-tbl .sc-tbl-th')].some((e) => e.textContent.includes('Kind'))`), true);
    assert.equal(await page.eval(`document.querySelectorAll('.pi-thumb, [data-input-thumb]').length`), 0, 'the Inputs table has no thumbnail column');
    await page.eval(`(() => {
      const row = [...document.querySelectorAll('.pi-tbl .sc-tbl-row')].find((r) => r.querySelector('.pi-name')?.textContent === 'SRT 1');
      row.querySelector('.pi-name').click();
    })()`);
    await until(() => page.eval(`document.querySelector('.pi-tbl .sc-tbl-row.sel .pi-name')?.textContent === 'SRT 1'`), { what: 'the selected input row' });
    await until(() => page.eval(`!!document.querySelector('.px [data-inspector-record^="playout/input/"] input[id$="-name"]')`), { what: 'the input form in the Inspector' });
    await page.eval(`(() => { const i = document.querySelector('.px [data-inspector-record^="playout/input/"] input[id$="-name"]'); i.value = 'Camera 1'; i.dispatchEvent(new Event('input', { bubbles: true })); })()`);
    await until(async () => (await bus.kv.fetch(inputKey))?.name === 'Camera 1', { timeout: 5000, what: 'the input name write' });

    // ── a text input: the kind defaults and the textarea in the Inspector ──
    await wait(500); // the Add menu's trigger ignores a click right after its own menu was dismissed
    await page.eval(`[...document.querySelectorAll('.pane-toolbar .tb-btn')].find((b) => b.title === 'Add input').click()`);
    await until(() => page.eval(`[...document.querySelectorAll('.picker:not(.ac) .picker-item')].some((e) => e.textContent.trim() === 'Text')`), { timeout: 10_000, what: 'the Text input item' });
    await page.eval(`[...document.querySelectorAll('.picker:not(.ac) .picker-item')].find((e) => e.textContent.trim() === 'Text').click()`);
    const textInput = await until(async () => {
      for (const key of await bus.kv.keys('playout/input/**')) {
        const rec = await bus.kv.fetch(key);
        if (rec?.kind === 'text') return { key, rec };
      }
      return null;
    }, { timeout: 10_000, what: 'the text input record' });
    assert.equal(textInput.rec.name, 'Text 1');
    assert.equal(textInput.rec.text, 'Text 1');
    assert.equal(textInput.rec.font, 'Sans Bold 72');
    assert.equal(textInput.rec.align, 'center');
    assert.equal(textInput.rec.color, '#ffffff');
    await until(() => page.eval(`[...document.querySelectorAll('.pi-tbl .pi-name')].some((e) => e.textContent === 'Text 1')`), { timeout: 10_000, what: 'the text input row' });
    await page.eval(`(() => {
      const row = [...document.querySelectorAll('.pi-tbl .sc-tbl-row')].find((r) => r.querySelector('.pi-name')?.textContent === 'Text 1');
      row.querySelector('.pi-name').click();
    })()`);
    await until(() => page.eval(`!!document.querySelector('.px [data-inspector-record^="playout/input/"] textarea[id$="-text"]')`), { what: 'the text field in the Inspector' });
    await page.eval(`(() => { const t = document.querySelector('.px [data-inspector-record^="playout/input/"] textarea[id$="-text"]'); t.value = 'Hello & <world>\\nsecond line'; t.dispatchEvent(new Event('input', { bubbles: true })); })()`);
    await until(async () => (await bus.kv.fetch(textInput.key))?.text === 'Hello & <world>\nsecond line', { timeout: 5000, what: 'the text write' });

    // ── an extension output page as an input: the OGraf renderer through the Add menu ──
    await wait(500); // the Add menu's trigger ignores a click right after its own menu was dismissed
    await page.eval(`[...document.querySelectorAll('.pane-toolbar .tb-btn')].find((b) => b.title === 'Add input').click()`);
    await until(() => page.eval(`[...document.querySelectorAll('.picker:not(.ac) .picker-item')].some((e) => e.textContent.trim() === 'Program · Renderer')`), { timeout: 15_000, what: 'the OGraf renderer output item' });
    await page.eval(`[...document.querySelectorAll('.picker:not(.ac) .picker-item')].find((e) => e.textContent.trim() === 'Program · Renderer').click()`);
    const pageInput = await until(async () => {
      for (const key of await bus.kv.keys('playout/input/**')) {
        const rec = await bus.kv.fetch(key);
        if (rec?.kind === 'page') return { key, rec };
      }
      return null;
    }, { timeout: 10_000, what: 'the page input record' });
    assert.equal(pageInput.rec.kind, 'page');
    assert.match(pageInput.rec.pageUrl, /\/n\/ograf\/renderer\.html\?renderer=main$/);
    assert.equal(pageInput.rec.width, 1920, 'the renderer channel size becomes the browser viewport');
    assert.equal(pageInput.rec.height, 1080);
    assert.equal(pageInput.rec.frameRate, 50);
    assert.deepEqual(pageInput.rec.audio, { gain: 0, delay: 0 });
    await until(() => page.eval(`[...document.querySelectorAll('.pi-tbl .pi-name')].some((e) => e.textContent === 'Program · Renderer')`), { what: 'the page input row' });
    await wait(400); // the closed input menu leaves the DOM after its 200 ms transition

    // ── a media input: the Add menu lists the media channels; the record follows the chosen one ──
    await page.eval(`[...document.querySelectorAll('.pane-toolbar .tb-btn')].find((b) => b.title === 'Add input').click()`);
    await until(() => page.eval(`[...document.querySelectorAll('.picker:not(.ac) .picker-item')].some((e) => e.textContent.trim() === 'Playback')`), { timeout: 10_000, what: 'the media channel item' });
    await page.eval(`[...document.querySelectorAll('.picker:not(.ac) .picker-item')].find((e) => e.textContent.trim() === 'Playback').click()`);
    const mediaInput = await until(async () => {
      for (const key of await bus.kv.keys('playout/input/**')) {
        const rec = await bus.kv.fetch(key);
        if (rec?.kind === 'media') return { key, rec };
      }
      return null;
    }, { timeout: 10_000, what: 'the media input record' });
    assert.equal(mediaInput.rec.channel, 'main');
    assert.equal(mediaInput.rec.name, 'Playback');
    assert.deepEqual(mediaInput.rec.audio, { gain: 0, delay: 0 });
    // The Inspector's channel picker offers the media channels.
    await until(() => page.eval(`[...document.querySelectorAll('.pi-tbl .pi-name')].some((e) => e.textContent === 'Playback')`), { timeout: 10_000, what: 'the media input row' });
    await page.eval(`(() => {
      const row = [...document.querySelectorAll('.pi-tbl .sc-tbl-row')].find((r) => r.querySelector('.pi-name')?.textContent === 'Playback');
      row.querySelector('.pi-name').click();
    })()`);
    await until(() => page.eval(`(() => {
      const s = document.querySelector('.px [data-inspector-record^="playout/input/"] select[id$="-channel"]');
      return !!s && [...s.options].some((o) => o.textContent === 'Playback');
    })()`), { timeout: 10_000, what: 'the media channel picker' });
    await wait(400); // the closed input menu leaves the DOM after its 200 ms transition

    // ── outputs: add an SRT output, turn it on with a press and off with a hold ──
    await page.eval(`[...document.querySelectorAll('.pane-toolbar .tb-btn')].find((b) => b.title === 'Add output').click()`);
    await until(() => page.eval(`[...document.querySelectorAll('.picker:not(.ac) .picker-item')].some((e) => e.textContent.trim() === 'SRT')`), { what: 'the output add menu' });
    await page.eval(`[...document.querySelectorAll('.picker:not(.ac) .picker-item')].find((e) => e.textContent.trim() === 'SRT').click()`);
    const outputKey = await until(async () => {
      const keys = await bus.kv.keys('playout/main/output/**');
      return keys.find((k) => /^playout\/main\/output\/[^\/]+$/.test(k));
    }, { timeout: 10_000, what: 'the SRT output record' });
    const output = await bus.kv.fetch(outputKey);
    assert.equal(output.kind, 'srt');
    assert.equal(output.name, 'SRT 1');
    assert.equal(output.mode, 'listener');
    assert.match(output.url, /^srt:\/\/0\.0\.0\.0:\d+$/);
    assert.equal(output.video.bitrate, 6000);
    assert.equal(output.video.keyint, 50);
    assert.equal(output.audio.bitrate, 128);

    // Adding an output selects it; the Inspector edits the record, the row's toggle operates it.
    await until(() => page.eval(`!!document.querySelector('.px [data-inspector-record^="playout/main/output/"] input[id$="-name"]')`), { timeout: 10_000, what: 'the output form in the Inspector' });
    await page.eval(`(() => { const i = document.querySelector('.px [data-inspector-record^="playout/main/output/"] input[id$="-name"]'); i.value = 'Program SRT'; i.dispatchEvent(new Event('input', { bubbles: true })); })()`);
    await until(async () => (await bus.kv.fetch(outputKey))?.name === 'Program SRT', { timeout: 5000, what: 'the output name write' });
    await until(() => page.eval(`!!document.querySelector('.po-tbl [data-output-on]')`), { what: 'the output toggle' });
    await page.eval(`document.querySelector('.po-tbl [data-output-on]').shadowRoot.querySelector('button').click()`);
    await until(async () => (await bus.kv.fetch(`${outputKey}/on`)) === true, { what: 'the output on write' });
    await until(() => page.eval(`document.querySelector('.po-tbl [data-output-on]')?.dataset.outputState === 'on'`), { what: 'the on toggle' });

    // A plain press on an output that is on does nothing: only the hold stops it.
    await page.eval(`document.querySelector('.po-tbl [data-output-on]').shadowRoot.querySelector('button').click()`);
    await wait(300);
    assert.equal(await bus.kv.fetch(`${outputKey}/on`), true, 'a press leaves a live output on');

    // Turning off is destructive: the hold writes false.
    await page.eval(`document.querySelector('.po-tbl [data-output-on]').dispatchEvent(new PointerEvent('pointerdown', { button: 0, bubbles: true }))`);
    await wait(900);
    await page.eval(`document.querySelector('.po-tbl [data-output-on]').dispatchEvent(new PointerEvent('pointerup', { button: 0, bubbles: true }))`);
    await until(async () => (await bus.kv.fetch(`${outputKey}/on`)) === false, { what: 'the held output stop' });
    // The click generated by releasing the hold must not flip the new row's toggle back on.
    await page.eval(`document.querySelector('.po-tbl [data-output-on]').shadowRoot.querySelector('button').click()`);
    await wait(300);
    assert.equal(await bus.kv.fetch(`${outputKey}/on`), false, 'the release click after a hold is swallowed');

    // The engine is disabled in the scratch hub, so both panels notice that it is not running.
    await until(() => page.eval(`!document.querySelector('.pi-banner').hidden && !document.querySelector('.po-banner').hidden`), { what: 'the engine notice' });

    // Removing an input and an output is destructive: press-and-hold on the row's trash.
    await page.eval(`(() => { const row = [...document.querySelectorAll('.pi-tbl .sc-tbl-row')].find((r) => r.textContent.includes('Camera 1')); row.querySelector('.sc-row-actions button').dispatchEvent(new PointerEvent('pointerdown', { button: 0, bubbles: true })); })()`);
    await wait(900);
    await page.eval(`(() => { const row = [...document.querySelectorAll('.pi-tbl .sc-tbl-row')].find((r) => r.textContent.includes('Camera 1')); row?.querySelector('.sc-row-actions button')?.dispatchEvent(new PointerEvent('pointerup', { button: 0, bubbles: true })); })()`);
    await until(async () => (await bus.kv.fetch(inputKey)) === undefined, { timeout: 5000, what: 'the held input remove' });

    await page.eval(`document.querySelector('.po-tbl .sc-row-actions button').dispatchEvent(new PointerEvent('pointerdown', { button: 0, bubbles: true }))`);
    await wait(900);
    await page.eval(`document.querySelector('.po-tbl .sc-row-actions button')?.dispatchEvent(new PointerEvent('pointerup', { button: 0, bubbles: true }))`);
    await until(async () => (await bus.kv.fetch(outputKey)) === undefined, { timeout: 5000, what: 'the held output remove' });

    assert.deepEqual(page.errors(), [], `console errors: ${JSON.stringify(page.errors())}`);
  },
);
