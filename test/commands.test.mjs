import assert from 'node:assert/strict';
import test from 'node:test';
import { createCommands } from '../sdk/node/commands.js';
import * as browser from '../public/commands.js';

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

test('commands: titleFor appends the effective shortcut to a label', () => {
  const id = 'test.titleFor';
  const keyless = 'test.titleForKeyless';
  try {
    browser.define({ id, title: 'Demo', keys: ['ctrl+j'] });
    assert.equal(browser.titleFor('Demo', id), `Demo (${browser.format('ctrl+j')})`, 'the default key is appended');
    browser.setOverride(id, ['alt+k']);
    assert.equal(browser.titleFor('Demo', id), `Demo (${browser.format('alt+k')})`, 'a keymap override changes the hint');
    browser.setOverride(id, undefined);
    assert.equal(browser.titleFor('Demo', id), `Demo (${browser.format('ctrl+j')})`, 'clearing the override restores the default');
    browser.define({ id: keyless, title: 'Keyless' });
    assert.equal(browser.titleFor('Keyless', keyless), 'Keyless', 'a command without keys keeps the label as it is');
  } finally {
    browser.setOverride(id, undefined);
    browser.undefine(id);
    browser.undefine(keyless);
  }
});

test('commands: pointerdown marks the clicked panel and custom handler elements; typing keeps chords only', () => {
  // A minimal DOM for the window listeners: pointerdown must not scan every command, and a handler scoped
  // to an element that is not a .panel-root (a panel tally) must still win as the last-used one.
  class Element {
    constructor(className = '', parent = null) {
      this.className = className;
      this.parent = parent;
      this.tagName = 'DIV';
      this.isContentEditable = false;
      this.isConnected = true;
      this.dataset = {};
    }
    get classList() {
      return { contains: (name) => this.className.split(' ').includes(name) };
    }
    contains(node) {
      for (let el = node; el; el = el.parent) if (el === this) return true;
      return false;
    }
    closest(selector) {
      if (selector !== '.panel-root') return null;
      for (let el = this; el; el = el.parent) if (el.classList.contains('panel-root')) return el;
      return null;
    }
  }
  const listeners = new Map();
  const previous = { Element: globalThis.Element, document: globalThis.document, window: globalThis.window };
  globalThis.Element = Element;
  globalThis.document = { activeElement: null };
  globalThis.window = { addEventListener: (type, fn) => listeners.set(type, fn) };
  const calls = [];
  const releases = [];
  try {
    browser.install();
    const panelA = new Element('panel-root');
    const panelB = new Element('panel-root');
    const tally = new Element('scr-tally', panelB);
    const hit = new Element('verse', tally);
    releases.push(browser.handle('test.pointer', () => calls.push('panelA'), { element: panelA }));
    releases.push(browser.handle('test.pointer', () => calls.push('tally'), { element: tally }));
    listeners.get('pointerdown')({ target: hit });
    browser.run('test.pointer');
    assert.deepEqual(calls, ['tally'], 'the tally inside the clicked panel is the most recently used handler element');

    browser.define({ id: 'test.typing', keys: ['ctrl+k'] });
    releases.push(browser.handle('test.typing', () => calls.push('typed')));
    const typing = new Element();
    typing.tagName = 'INPUT';
    const keydown = (extra = {}) => ({
      defaultPrevented: false,
      isComposing: false,
      key: 'k',
      code: 'KeyK',
      ctrlKey: false,
      altKey: false,
      metaKey: false,
      shiftKey: false,
      target: typing,
      preventDefault() {},
      stopPropagation() {},
      ...extra,
    });
    listeners.get('keydown')(keydown());
    assert.deepEqual(calls, ['tally'], 'a plain key while typing does not reach the registry');
    listeners.get('keydown')(keydown({ ctrlKey: true }));
    assert.deepEqual(calls, ['tally', 'typed'], 'a chorded shortcut still runs while typing');
  } finally {
    for (const release of releases) release();
    browser.undefine('test.pointer');
    browser.undefine('test.typing');
    Object.assign(globalThis, previous);
  }
});
