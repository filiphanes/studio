import assert from 'node:assert/strict';
import test from 'node:test';
import { createCommands } from '../sdk/node/commands.js';

/** A bus that records the endpoints commands serve, so a test can invoke one with an argument. */
function fakeBus() {
  const endpoints = new Map();
  return {
    endpoints,
    serve(subject, fn) {
      const off = () => endpoints.delete(subject);
      off.ready = Promise.resolve();
      endpoints.set(subject, fn);
      return off;
    },
  };
}

test('commands: a reply is null unless the manifest declares output', async () => {
  const bus = fakeBus();
  const commands = createCommands({ id: 'demo' }, bus, {
    $defs: { arg: { type: 'integer' } },
    commands: {
      plain: {},
      counted: { output: { type: 'integer' } },
      checked: { input: { $ref: '#/$defs/arg' } },
    },
  });
  await commands.registerAll({ plain: () => 42, counted: () => 42, checked: (n) => n + 1 });
  assert.equal(await bus.endpoints.get('command.demo.plain')(null), null);
  assert.equal(await bus.endpoints.get('command.demo.counted')(null), 42);
  assert.equal(await bus.endpoints.get('command.demo.checked')(3), null);
  await assert.rejects(bus.endpoints.get('command.demo.checked')('x'), (err) => err.code === 400);
});
