/**
 * The switches of the Extensions panel change their own field of a document that also holds what others wrote there: whether
 * an extension is on (config/ext/<id>), and whether this machine runs its backend (config/agent/<name>).
 *
 *   node test/run.mjs ext/shell/test/extensions-panel.test.mjs
 */
import fsp from 'node:fs/promises';
import path from 'node:path';
import test from 'node:test';
import { CHROME, until } from '../../../test/helpers/browser-harness.mjs';
import { startStation } from '../../../test/helpers/station.mjs';

const skip = !CHROME && 'no Chromium-based browser found (set CHROME_BIN)';

test('extensions: a switch changes its own field and keeps the rest of the record', { timeout: 60_000, skip }, async (t) => {
  const config = { probe: { colour: 'red' } };
  let machine;
  const { page, bus } = await startStation(t, {
    prefix: 'studio-extensions-',
    layout: 'panel.html?panel=shell/extensions',
    setup: async (home) => {
      const dir = path.join(home, 'ext', 'probe');
      await fsp.mkdir(dir, { recursive: true });
      await fsp.writeFile(path.join(dir, 'manifest.json'), JSON.stringify({ id: 'probe', name: 'Probe', version: '1.0.0', backend: 'backend.js' }));
      await fsp.writeFile(path.join(dir, 'backend.js'), 'export async function activate() {}\n');
    },
    seed: { ...Object.fromEntries(['media', 'ograf', 'lyrics', 'rundown', 'recorder', 'chat', 'logic'].map((id) => [`config/ext/${id}`, { enabled: false }])), 'config/ext/probe': { enabled: true, note: 'kept' } },
    ready: async (b) => {
      machine = `config/agent/${b.server.name}`;
      await b.kv.put(machine, { config });
      await until(async () => (await b.kv.fetch(`ext/probe/${b.server.name}`))?.status === 'running', { timeout: 20_000, what: 'the backend' });
    },
  });
  const status = async () => (await bus.kv.fetch(`ext/probe/${bus.server.name}`))?.status;
  /** Turns the switch with this title in Probe's row, once it shows `from`. */
  const turn = (title, from) =>
    until(
      () => page.eval(`(() => {
        const box = [...document.querySelectorAll('.switch')].find((el) => el.title.startsWith(${JSON.stringify(title)}) && /Probe/.test(el.closest('[role=row]').textContent))?.querySelector('input');
        if (box?.checked !== ${from}) return false;
        box.click();
        return true;
      })()`),
      { timeout: 8000, interval: 30, what: `the switch "${title}"` },
    );
  const becomes = (key, want) => until(async () => JSON.stringify(await bus.kv.fetch(key)) === JSON.stringify(want), { timeout: 5000, what: `${key} as ${JSON.stringify(want)}` });

  await turn('Run', true);
  await becomes(machine, { config, skip: ['probe'] });
  await until(async () => (await status()) === 'elsewhere', { timeout: 10_000, what: 'the backend stopped here' });
  await turn('Run', false);
  await becomes(machine, { config });

  await turn('Disable', true);
  await becomes('config/ext/probe', { enabled: false, note: 'kept' });
  await turn('Enable', false);
  await becomes('config/ext/probe', { enabled: true, note: 'kept' });
});
