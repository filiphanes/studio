/**
 * Browser-level test of the playout Inputs and Outputs panels, driven over CDP with headless Chromium.
 * A scratch hub serves a layout with both panels; a real bus client asserts that adding an SRT input writes a
 * valid `playout/input/<i>` record, editing it writes the field, and the output toggle writes the `on` key (on by a
 * press, off by a second click). Zero console errors is part of the acceptance.
 *
 *   HUB_BIN=dist/studio-agent CHROME_BIN="/Applications/Brave Browser.app/Contents/MacOS/Brave Browser" \
 *     node test/run.mjs ext/playout/test/playout-io-panels.test.mjs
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

    // ── inputs: the add menu writes a schema-valid stream that waits for an SRT sender ──
    await page.eval(`[...document.querySelectorAll('.pane-toolbar .tb-btn')].find((b) => b.title === 'Add input').click()`);
    await until(() => page.eval(`[...document.querySelectorAll('.picker:not(.ac) .picker-item')].some((e) => e.textContent.trim() === 'Stream')`), { what: 'the input add menu' });
    await page.eval(`[...document.querySelectorAll('.picker:not(.ac) .picker-item')].find((e) => e.textContent.trim() === 'Stream').click()`);
    const inputKey = await until(async () => {
      const keys = await bus.kv.keys('playout/input/**');
      return keys.find((k) => /^playout\/input\/[^\/]+$/.test(k));
    }, { timeout: 10_000, what: 'the stream input record' });
    const input = await bus.kv.fetch(inputKey);
    assert.equal(input.kind, 'stream');
    assert.equal(input.name, 'Stream 1');
    assert.equal(input.mode, 'auto', 'the address says that it listens');
    assert.match(input.uri, /^srt:\/\/0\.0\.0\.0:\d+$/);
    assert.deepEqual(input.audio, { gain: 0, delay: 0 });
    assert.equal(input.always, undefined, 'a listener is always on in the backend; no always key is written');
    assert.equal(Number.isInteger(input.order), true);

    // Clicking the row selects the input; the Inspector edits its record form.
    await until(() => page.eval(`[...document.querySelectorAll('.pi-tbl .pi-name')].some((e) => e.textContent === 'Stream 1')`), { timeout: 10_000, what: 'the input row' });
    assert.equal(await page.eval(`[...document.querySelectorAll('.pi-tbl .sc-tbl-th')].some((e) => e.textContent.includes('Tally'))`), false, 'the tally column is hidden until the operator shows it');
    assert.equal(await page.eval(`[...document.querySelectorAll('.pi-tbl .sc-tbl-th')].some((e) => e.textContent.includes('Kind'))`), true);
    assert.equal(await page.eval(`document.querySelectorAll('.pi-thumb, [data-input-thumb]').length`), 0, 'the Inputs table has no thumbnail column');
    await page.eval(`(() => {
      const row = [...document.querySelectorAll('.pi-tbl .sc-tbl-row')].find((r) => r.querySelector('.pi-name')?.textContent === 'Stream 1');
      row.querySelector('.pi-name').click();
    })()`);
    await until(() => page.eval(`document.querySelector('.pi-tbl .sc-tbl-row.sel .pi-name')?.textContent === 'Stream 1'`), { what: 'the selected input row' });
    await until(() => page.eval(`!!document.querySelector('.px [data-inspector-record^="playout/input/"] input[id$="-name"]')`), { what: 'the input form in the Inspector' });
    await page.eval(`(() => { const i = document.querySelector('.px [data-inspector-record^="playout/input/"] input[id$="-name"]'); i.value = 'Camera 1'; i.dispatchEvent(new Event('input', { bubbles: true })); })()`);
    await until(async () => (await bus.kv.fetch(inputKey))?.name === 'Camera 1', { timeout: 5000, what: 'the input name write' });

    // One kind and one address field, whose protocol chooses which settings show.
    const shown = () => page.eval(`[...document.querySelectorAll('.px [data-inspector-record^="playout/input/"] .sc-field-label[for]')].filter((e) => e.checkVisibility()).map((e) => e.htmlFor.split('-').at(-1))`);
    const kindCell = () => page.eval(`document.querySelector('.pi-tbl .sc-tbl-row.sel .sc-cell:nth-child(2)')?.textContent.trim()`);
    const address = (uri) => page.eval(`(() => { const i = document.querySelector('.px [data-inspector-record^="playout/input/"] input[id$="-uri"]'); i.focus(); i.value = ${JSON.stringify(uri)}; i.dispatchEvent(new Event('input', { bubbles: true })); i.dispatchEvent(new Event('change', { bubbles: true })); })()`);
    assert.equal(await kindCell(), 'Stream');
    const srtFields = await shown();
    for (const id of ['uri', 'mode', 'latency', 'passphrase', 'streamid', 'stream']) assert.ok(srtFields.includes(id), `an SRT stream shows ${id}: ${srtFields}`);
    for (const id of ['device', 'pageUrl', 'pipeline', 'transport', 'bandwidth', 'decklinkMode', 'color', 'text']) assert.ok(!srtFields.includes(id), `an SRT stream hides ${id}: ${srtFields}`);
    await page.shot('stream-srt');
    // Times are in seconds; the sound's own (its delay) are in ms, as on a desk.
    await bus.kv.put(inputKey, { ...(await bus.kv.fetch(inputKey)), latency: 0.2, audio: { gain: 0, delay: 20 } });
    const bar = (id) => page.eval(`document.querySelector('.px [data-inspector-record^="playout/input/"] .sf-slider:has(input[id$="-${id}"]) .sf-slider-val')?.textContent`);
    await until(async () => (await bar('latency')) === '0.2', { what: 'the latency in seconds' });
    assert.equal(await bar('delay'), '20 ms');
    await address('ndi://HOST (Camera)');
    await until(async () => (await bus.kv.fetch(inputKey))?.uri === 'ndi://HOST (Camera)', { timeout: 5000, what: 'the address write' });
    await until(async () => (await shown()).includes('bandwidth'), { what: 'the fields follow the address' });
    assert.equal(await kindCell(), 'Stream');
    const ndiFields = await shown();
    assert.ok(ndiFields.includes('bandwidth') && !ndiFields.includes('passphrase') && !ndiFields.includes('latency'), `an NDI stream shows its own fields: ${ndiFields}`);
    assert.match(await page.eval('document.activeElement.id'), /-uri$/, 'the field keeps the focus');
    await page.shot('stream-ndi');

    // Another kind is refused while the field it needs is empty; filling that field in saves both.
    await page.eval(`(() => { const s = document.querySelector('.px [data-inspector-record^="playout/input/"] select[id$="-kind"]'); s.value = 'color'; s.dispatchEvent(new Event('change', { bubbles: true })); })()`);
    await until(async () => (await shown()).includes('color'), { what: 'the color field' });
    assert.ok(!(await shown()).some((id) => ['uri', 'stream', 'bandwidth'].includes(id)), 'a color shows no stream fields');
    await wait(600); // the refused write
    assert.equal((await bus.kv.fetch(inputKey)).kind, 'stream');
    await page.eval(`(() => { const i = document.querySelector('.px [data-inspector-record^="playout/input/"] input[id$="-color"]'); i.value = '#00ff00'; i.dispatchEvent(new Event('input', { bubbles: true })); i.dispatchEvent(new Event('change', { bubbles: true })); })()`);
    await until(async () => { const r = await bus.kv.fetch(inputKey); return r?.kind === 'color' && r.color === '#00ff00'; }, { timeout: 5000, what: 'the kind and the color together' });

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

    // ── an AES67 input: the kind's schema defaults, and its fields show only on it ──
    await wait(500); // the Add menu's trigger ignores a click right after its own menu was dismissed
    await page.eval(`[...document.querySelectorAll('.pane-toolbar .tb-btn')].find((b) => b.title === 'Add input').click()`);
    await until(() => page.eval(`[...document.querySelectorAll('.picker:not(.ac) .picker-item')].some((e) => e.textContent.trim() === 'AES67')`), { timeout: 10_000, what: 'the AES67 input item' });
    await page.eval(`[...document.querySelectorAll('.picker:not(.ac) .picker-item')].find((e) => e.textContent.trim() === 'AES67').click()`);
    const aesInput = await until(async () => {
      for (const key of await bus.kv.keys('playout/input/**')) {
        const rec = await bus.kv.fetch(key);
        if (rec?.kind === 'aes67') return { key, rec };
      }
      return null;
    }, { timeout: 10_000, what: 'the aes67 input record' });
    assert.equal(aesInput.rec.name, 'AES67 1');
    assert.equal(aesInput.rec.address, '239.69.1.1');
    assert.equal(aesInput.rec.port, 5004);
    assert.equal(aesInput.rec.encoding, 'L24');
    assert.equal(aesInput.rec.channels, 2);
    assert.equal(aesInput.rec.sampleRate, 48000);
    assert.equal(aesInput.rec.payload, 96);
    assert.equal(aesInput.rec.latency, 0.01);
    const aesFields = await shown();
    for (const id of ['address', 'port', 'encoding', 'channels', 'sampleRate', 'payload', 'latency']) assert.ok(aesFields.includes(id), `an AES67 input shows ${id}: ${aesFields}`);
    for (const id of ['uri', 'pipeline', 'device', 'color', 'text', 'passphrase']) assert.ok(!aesFields.includes(id), `an AES67 input hides ${id}: ${aesFields}`);

    // ── a screen input: the capture defaults, its fields and the engine's monitor picker ──
    await wait(500); // the Add menu's trigger ignores a click right after its own menu was dismissed
    await page.eval(`[...document.querySelectorAll('.pane-toolbar .tb-btn')].find((b) => b.title === 'Add input').click()`);
    await until(() => page.eval(`[...document.querySelectorAll('.picker:not(.ac) .picker-item')].some((e) => e.textContent.trim() === 'Screen')`), { timeout: 10_000, what: 'the Screen input item' });
    await page.eval(`[...document.querySelectorAll('.picker:not(.ac) .picker-item')].find((e) => e.textContent.trim() === 'Screen').click()`);
    const screenInput = await until(async () => {
      for (const key of await bus.kv.keys('playout/input/**')) {
        const rec = await bus.kv.fetch(key);
        if (rec?.kind === 'screen') return { key, rec };
      }
      return null;
    }, { timeout: 10_000, what: 'the screen input record' });
    assert.equal(screenInput.rec.name, 'Screen 1');
    assert.equal(screenInput.rec.display, 0);
    assert.equal(screenInput.rec.cursor, true);
    assert.equal(screenInput.rec.regionWidth, 0);
    assert.equal(screenInput.rec.frameRate, 60);
    await until(() => page.eval(`[...document.querySelectorAll('.pi-tbl .pi-name')].some((e) => e.textContent === 'Screen 1')`), { timeout: 10_000, what: 'the screen input row' });
    await page.eval(`(() => {
      const row = [...document.querySelectorAll('.pi-tbl .sc-tbl-row')].find((r) => r.querySelector('.pi-name')?.textContent === 'Screen 1');
      row.querySelector('.pi-name').click();
    })()`);
    await until(() => page.eval(`!!document.querySelector('.px [data-inspector-record^="playout/input/"] input[id$="-display"]')`), { what: 'the screen input form' });
    const screenFields = await shown();
    for (const id of ['display', 'window', 'cursor', 'frameRate', 'regionX', 'regionY', 'regionWidth', 'regionHeight']) assert.ok(screenFields.includes(id), `a screen input shows ${id}: ${screenFields}`);
    for (const id of ['uri', 'pipeline', 'device', 'color', 'text', 'pageUrl']) assert.ok(!screenFields.includes(id), `a screen input hides ${id}: ${screenFields}`);
    await wait(400); // the closed input menu leaves the DOM after its 200 ms transition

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

    // ── outputs: add an SRT output, turn it on with a press and off with a second click ──
    await page.eval(`[...document.querySelectorAll('.pane-toolbar .tb-btn')].find((b) => b.title === 'Add output').click()`);
    await until(() => page.eval(`[...document.querySelectorAll('.picker:not(.ac) .picker-item')].some((e) => e.textContent.trim() === 'Stream')`), { what: 'the output add menu' });
    await page.eval(`[...document.querySelectorAll('.picker:not(.ac) .picker-item')].find((e) => e.textContent.trim() === 'Stream').click()`);
    const outputKey = await until(async () => {
      const keys = await bus.kv.keys('playout/main/output/**');
      return keys.find((k) => /^playout\/main\/output\/[^\/]+$/.test(k));
    }, { timeout: 10_000, what: 'the stream output record' });
    const output = await bus.kv.fetch(outputKey);
    assert.equal(output.kind, 'stream');
    assert.equal(output.name, 'Stream 1');
    assert.equal(output.mode, 'auto', 'the address says that it listens');
    assert.match(output.uri, /^srt:\/\/0\.0\.0\.0:\d+$/);
    assert.equal(output.video.bitrate, 6000);
    assert.equal(output.video.keyint, 60);
    assert.equal(output.audio.bitrate, 128);

    // Adding an output selects it; the Inspector edits the record, the row's toggle operates it.
    await until(() => page.eval(`!!document.querySelector('.px [data-inspector-record^="playout/main/output/"] input[id$="-name"]')`), { timeout: 10_000, what: 'the output form in the Inspector' });
    await page.eval(`(() => { const i = document.querySelector('.px [data-inspector-record^="playout/main/output/"] input[id$="-name"]'); i.value = 'Program SRT'; i.dispatchEvent(new Event('input', { bubbles: true })); })()`);
    await until(async () => (await bus.kv.fetch(outputKey))?.name === 'Program SRT', { timeout: 5000, what: 'the output name write' });

    // One kind and one address field, as for inputs.
    const outShown = () => page.eval(`[...document.querySelectorAll('.px [data-inspector-record^="playout/main/output/"] .sc-field-label[for]')].filter((e) => e.checkVisibility()).map((e) => e.htmlFor.split('-').at(-1))`);
    const outKind = () => page.eval(`document.querySelector('.po-tbl .sc-tbl-row.sel .sc-cell:nth-child(2)')?.textContent.trim()`);
    const outSet = (field, value) => page.eval(`(() => { const i = document.querySelector('.px [data-inspector-record^="playout/main/output/"] [id$="-${field}"]'); i.value = ${JSON.stringify(value)}; i.dispatchEvent(new Event('input', { bubbles: true })); i.dispatchEvent(new Event('change', { bubbles: true })); })()`);
    const shows = async (yes, no, what) => {
      const fields = await outShown();
      for (const id of yes) assert.ok(fields.includes(id), `${what} shows ${id}: ${fields}`);
      for (const id of no) assert.ok(!fields.includes(id), `${what} hides ${id}: ${fields}`);
    };
    assert.equal(await outKind(), 'Stream');
    await shows(['uri', 'mode', 'passphrase', 'autoReconnect', 'stream', 'bitrate'], ['key', 'file', 'pipeline', 'deviceNumber', 'display', 'sound'], 'an SRT stream');
    await page.shot('output-srt');
    await outSet('uri', 'ndi://Program');
    await until(async () => !(await outShown()).includes('mode'), { what: 'the NDI fields' });
    assert.equal(await outKind(), 'Stream');
    await shows(['uri', 'stream'], ['mode', 'passphrase', 'latency', 'bitrate', 'key'], 'an NDI stream');
    await outSet('uri', 'rtmp://host/app');
    await until(async () => (await outShown()).includes('key'), { what: 'the RTMP fields' });
    await shows(['key', 'bitrate'], ['mode', 'passphrase', 'latency'], 'an RTMP stream');
    await outSet('kind', 'screen');
    await until(async () => (await outShown()).includes('screenMode') || (await outShown()).includes('sound'), { what: 'the screen fields' });
    await shows(['display', 'sound'], ['uri', 'key', 'bitrate', 'stream', 'width'], 'a full-screen output');
    await outSet('kind', 'stream');
    await outSet('uri', output.uri);
    await until(async () => { const r = await bus.kv.fetch(outputKey); return r?.kind === 'stream' && r.uri === output.uri; }, { timeout: 5000, what: 'the SRT stream again' });
    await until(() => page.eval(`!!document.querySelector('.po-tbl [data-output-on]')`), { what: 'the output toggle' });
    await page.eval(`document.querySelector('.po-tbl [data-output-on]').shadowRoot.querySelector('button').click()`);
    await until(async () => (await bus.kv.fetch(`${outputKey}/on`)) === true, { what: 'the output on write' });
    await until(() => page.eval(`document.querySelector('.po-tbl [data-output-on]')?.dataset.outputState === 'on'`), { what: 'the on toggle' });

    // One click on an output that is on only asks: the second one stops it.
    await page.eval(`document.querySelector('.po-tbl [data-output-on]').shadowRoot.querySelector('button').click()`);
    await wait(300);
    assert.equal(await bus.kv.fetch(`${outputKey}/on`), true, 'one click leaves a live output on');
    await page.key('Escape');
    assert.equal(await page.eval(`!!document.querySelector('.confirming')`), false, 'Escape takes the question back');
    await page.confirm(`document.querySelector('.po-tbl [data-output-on]')`);
    await until(async () => (await bus.kv.fetch(`${outputKey}/on`)) === false, { what: 'the confirmed output stop' });

    // The engine is disabled in the scratch hub, so both panels notice that it is not running.
    await until(() => page.eval(`!document.querySelector('.pi-banner').hidden && !document.querySelector('.po-banner').hidden`), { what: 'the engine notice' });

    // Removing an input and an output takes a second click on the row's trash.
    await page.confirm(`[...document.querySelectorAll('.pi-tbl .sc-tbl-row')].find((r) => r.textContent.includes('Camera 1')).querySelector('.sc-row-actions button')`);
    await until(async () => (await bus.kv.fetch(inputKey)) === undefined, { timeout: 5000, what: 'the confirmed input remove' });

    await page.confirm(`document.querySelector('.po-tbl .sc-row-actions button')`);
    await until(async () => (await bus.kv.fetch(outputKey)) === undefined, { timeout: 5000, what: 'the confirmed output remove' });

    assert.deepEqual(page.errors(), [], `console errors: ${JSON.stringify(page.errors())}`);
  },
);

test(
  'the Inspector opens on a screen output while the monitors are already known',
  { timeout: 90_000, skip: !CHROME ? 'no Chromium-based browser found (set CHROME_BIN)' : undefined },
  async (t) => {
    const pane = (id, panel) => ({ type: 'pane', id, tabs: [{ id: `${id}-t`, panel }], activePanel: `${id}-t` });
    const { bus, page } = await startStation(t, {
      prefix: 'studio-playout-screen-',
      layout: 'screens',
      seed: {
        'config/ext/playout': { enabled: true },
        'layout/screens': { id: 'screens', name: 'Screens', order: 0, tree: { type: 'split', id: 's1', direction: 'horizontal', ratio: 0.5, a: pane('p1', 'playout/outputs'), b: pane('p2', 'shell/inspector') } },
        'channel/playout/main': channel,
        'playout/main/output/screen-1': { name: 'Screen 1', kind: 'screen', screenMode: 'fullscreen' },
      },
    });
    const screens = (...names) => names.map((name, i) => ({ index: i, name, x: i * 1920, y: 0, width: 1920, height: 1080, scale: 1, primary: i === 0 }));
    const engine = (list) => bus.kv.store('gst/main/status', { elements: {}, display: { available: true, placement: 'native', screens: list } });
    const row = `[...document.querySelectorAll('.po-tbl .sc-tbl-row')].find((r) => r.textContent.includes('Screen 1'))`;
    const form = `document.querySelector('.px [data-inspector-record="playout/main/output/screen-1"]')`;
    // The Outputs panel follows the engine's status, so the editor finds it in the cache as it mounts.
    await engine(screens('Built-in'));
    await until(() => page.eval(`!!${row}`), { timeout: 20_000, what: 'the screen output row' });
    await wait(500);
    await page.eval(`${row}.querySelector('[role="cell"], .sc-tbl-cell, span').click()`);
    await until(() => page.eval(`!!${form}`), { timeout: 10_000, what: 'the screen output form' });
    assert.equal(await page.eval(`/could not load/.test(document.body.textContent)`), false);
    assert.equal(await page.eval(`document.querySelectorAll('.px [data-inspector-record]').length`), 1, 'one form');
    await until(() => page.eval(`${form}.textContent.includes('Built-in')`), { what: 'the monitor by name' });
    // A monitor plugged in later reaches the open form.
    await engine(screens('Built-in', 'Projector'));
    await until(() => page.eval(`${form}.textContent.includes('Projector')`), { what: 'the new monitor' });

    // The switch that opens the window is made from the declared `on`: on at once, off by a second click.
    const on = `document.querySelector('.px [data-inspector-live="playout/main/output/screen-1"] [data-live="on"] .sc-btn')`;
    const written = (value) => until(async () => (await bus.kv.fetch('playout/main/output/screen-1/on')) === value, { what: `the output ${value ? 'on' : 'off'}` });
    const lit = (value) => until(() => page.eval(`${on}.getAttribute('aria-pressed') === '${value}'`), { what: `the switch ${value ? 'lit' : 'dark'}` });
    assert.equal(await page.eval(`${on}.textContent`), 'On');
    await lit(false);
    await page.shot('screen-output-off');
    await page.eval(`${on}.click()`);
    await written(true);
    await lit(true);
    await page.shot('screen-output-on');
    await page.eval(`${on}.click()`);
    await wait(300);
    assert.equal(await bus.kv.fetch('playout/main/output/screen-1/on'), true, 'one click leaves the window open');
    await page.key('Escape');
    await page.confirm(on);
    await written(false);
    await lit(false);
    await bus.kv.put('playout/main/output/screen-1/on', true); // from another station
    await lit(true);
    assert.deepEqual(page.errors(), [], `console errors: ${JSON.stringify(page.errors())}`);
  },
);

test(
  'playout inputs: a new one goes again by an undo, unless a cue names it by now',
  { timeout: 60_000, skip: !CHROME ? 'no Chromium-based browser found (set CHROME_BIN)' : undefined },
  async (t) => {
    const { bus, page } = await startStation(t, {
      prefix: 'studio-playout-undo-',
      layout: 'inputs',
      seed: {
        'config/ext/playout': { enabled: true },
        'layout/inputs': { id: 'inputs', name: 'Inputs', order: 0, tree: { type: 'pane', id: 'p1', tabs: [{ id: 't1', panel: 'playout/inputs' }], activePanel: 't1' } },
        'channel/playout/main': channel,
        'rundown/list/show': { name: 'Show' },
        'rundown/list/show/cues/one': { title: 'One', actions: [], order: 1 },
      },
    });
    await page.send('Emulation.setFocusEmulationEnabled', { enabled: true });
    const inputs = async () => (await bus.kv.keys('playout/input/*')).filter((k) => k.split('/').length === 3);
    const centre = (js) => page.eval(`(() => { const r = ${js}.getBoundingClientRect(); return [r.x + r.width / 2, r.y + r.height / 2]; })()`);
    const add = async () => {
      const item = `[...document.querySelectorAll('.picker:not(.ac) .picker-item')].find((e) => e.textContent.trim() === 'Stream')`;
      await until(() => page.eval(`!!document.querySelector('.pane-toolbar .tb-btn[title="Add input"]')`), { timeout: 20_000, what: 'the panel' });
      await page.click(...(await centre(`document.querySelector('.pane-toolbar .tb-btn[title="Add input"]')`)));
      await until(() => page.eval(`!!${item}`), { what: 'the add menu' });
      await page.click(...(await centre(item)));
      const [key] = await until(async () => ((await inputs()).length ? inputs() : null), { what: 'the new input' });
      await until(() => page.eval(`document.querySelectorAll('.pi-tbl .pi-name').length === 1`), { what: 'its row' });
      await wait(200); // the reply is in the undo history
      return key;
    };
    const undo = async () => {
      for (const type of ['rawKeyDown', 'keyUp']) await page.send('Input.dispatchKeyEvent', { type, key: 'z', code: 'KeyZ', modifiers: 2, windowsVirtualKeyCode: 90 });
    };
    const toast = () => page.eval(`[...document.querySelectorAll('.toast:not(.out) .toast-msg')].at(-1)?.textContent ?? ''`);

    await add();
    await undo();
    await until(async () => (await inputs()).length === 0, { what: 'the input gone' });

    await wait(450); // a click right after its menu closed does not open it again (ui-kit pickerDismissed)
    const key = await add();
    await bus.kv.put('rundown/list/show/cues/one', { actions: [{ op: 'set', key: 'playout/main/layer/1/producer', value: { type: 'input', input: key.split('/').pop() } }] }, { merge: true });
    await undo();
    await until(async () => /changed or used since/.test(await toast()), { what: 'the message' }).catch(async (err) => assert.fail(`${err.message}: ${await toast()}`));
    assert.deepEqual(await inputs(), [key]);
    assert.deepEqual(page.errors(), []);
  },
);
