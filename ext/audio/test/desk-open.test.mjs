/** A strip opened at any moment while its desk connects is read: the desk store by itself, over a desk of one channel. */
import assert from 'node:assert/strict';
import test from 'node:test';
import { until } from '../../../test/helpers/browser-harness.mjs';
import { createDesk } from '../desk.js';

const TOKEN = 'audio/foh/@open/ch/1/panel';

/** A store and what it wrote. `at(step, view)` runs at each step of connecting; `view(true)` opens the strip. */
function setUp(t, at) {
  const values = new Map();
  const watchers = [];
  const bus = {
    serve: () => () => {},
    publish() {},
    alive(pattern, fn) {
      if (pattern.includes('/@open/')) watchers.push(fn);
      return () => {};
    },
  };
  const params = {
    get: (key) => values.get(key),
    set: async (key, value) => void values.set(key, value),
    delete: async (key) => void values.delete(key),
    entries: (prefix) => [...values].filter(([key]) => key.startsWith(prefix)),
    heard() {},
    start: async () => {},
  };
  const view = (alive) => watchers.forEach((fn) => fn(TOKEN, alive));
  let details = 0;
  const driver = {
    type: 'fake',
    async connect({ onReport, onClose }) {
      await at('connect', view);
      return {
        desk: { type: 'fake', strips: { ch: { count: 1, has: ['fader'], detail: true } } },
        identity: { name: 'FOH', model: 'fake', firmware: '', serial: '' },
        locked: false,
        sync: async () => {
          await at('sync', view);
          onReport('ch/1/fader', -5);
        },
        read: async (param) => onReport(param, param.endsWith('fader') ? -5 : true),
        define: async () => null,
        detail: async () => (details++, new Map([['ch/1/fader', { type: 'number' }], ['ch/1/gate/on', { type: 'boolean' }]])),
        scenes: async () => (await at('scenes', view), { show: '', index: null, list: [] }),
        close: onClose,
      };
    },
  };
  const desk = createDesk('foh', { bus, kv: {}, params, log() {}, warn() {} });
  t.after(() => desk.stop());
  return { values, view, connect: () => desk.use({ name: 'FOH', type: 'fake', address: 'here' }, driver, {}), details: () => details };
}

for (const step of ['connect', 'sync', 'scenes', 'online'])
  test(`a strip opened at "${step}" has its parameters and their definitions, read once`, async (t) => {
    const { values, view, connect, details } = setUp(t, (now, open) => now === step && open(true));
    await connect();
    await until(() => values.get('audio/foh/status')?.state === 'online', { timeout: 3000, what: 'the desk' });
    if (step === 'online') view(true);
    await until(() => values.get('audio/foh/def/ch/1'), { timeout: 3000, what: 'the definitions' });
    assert.deepEqual(Object.keys(values.get('audio/foh/def/ch/1')), ['fader', 'gate/on']);
    assert.equal(values.get('audio/foh/ch/1/gate/on'), true);
    assert.equal(details(), 1);
  });
