import assert from 'node:assert/strict';
import test from 'node:test';
import { createCommands } from '../sdk/node/commands.js';
import * as browser from '../public/commands.js';

/** The window listeners of the command keys: they are installed once per page. */
const listeners = new Map();
function install() {
  const { window } = globalThis;
  globalThis.window = { addEventListener: (type, fn) => listeners.set(type, fn) };
  browser.install();
  globalThis.window = window;
}

/** A bus that records the endpoints commands serve, so a test can invoke one with an argument. */
function fakeBus() {
  const endpoints = new Map();
  return {
    endpoints,
    serve(key, fn) {
      const off = () => endpoints.delete(key);
      off.ready = Promise.resolve();
      endpoints.set(key, fn);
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
  assert.equal(await bus.endpoints.get('demo/@command/plain')(null), null);
  assert.equal(await bus.endpoints.get('demo/@command/counted')(null), 42);
  assert.equal(await bus.endpoints.get('demo/@command/checked')(3), null);
  await assert.rejects(bus.endpoints.get('demo/@command/checked')('x'), (err) => err.code === 'invalid');
});

test('commands: a $ref inside the input is checked too, as one at its top', async () => {
  const bus = fakeBus();
  const ran = [];
  const way = { type: ['object', 'null'], required: ['style'], properties: { style: { enum: ['cut', 'fade'] }, duration: { type: 'integer', minimum: 0 } } };
  const commands = createCommands({ id: 'demo' }, bus, {
    $defs: { way, ways: { type: 'array', items: { $ref: '#/$defs/way' } }, arg: { type: 'object', properties: { way: { $ref: '#/$defs/way' } } } },
    commands: {
      nested: { input: { type: 'object', properties: { way: { $ref: '#/$defs/way' }, ways: { $ref: '#/$defs/ways' } } } },
      top: { input: { $ref: '#/$defs/arg' } },
      own: { input: { type: 'object', properties: { way: { $ref: '#/$defs/way' } }, $defs: { way: { type: 'integer' } } } },
    },
  });
  await commands.registerAll({ nested: (arg) => ran.push(arg), top: (arg) => ran.push(arg), own: (arg) => ran.push(arg) });
  const run = (id, arg) => bus.endpoints.get(`demo/@command/${id}`)(arg);
  const invalid = (err) => err.code === 'invalid';

  await assert.rejects(run('nested', { way: { style: 'nope' } }), invalid);
  await assert.rejects(run('nested', { way: { style: 'fade', duration: -5 } }), invalid);
  await assert.rejects(run('nested', { ways: [{ style: 'cut' }, { style: 'nope' }] }), invalid, 'a $ref behind a $ref');
  await assert.rejects(run('top', { way: { style: 'fade', duration: 'long' } }), invalid);
  await assert.rejects(run('own', { way: { style: 'cut' } }), invalid, 'the $defs of the input itself win');
  assert.deepEqual(ran, []);

  const good = [{ way: { style: 'fade', duration: 5 }, ways: [{ style: 'cut' }] }, { way: null }, { way: 3 }];
  await run('nested', good[0]);
  await run('top', good[1]);
  await run('own', good[2]);
  assert.deepEqual(ran, good);
});

test('commands: a scheduled command runs at its startAt on the shared clock; a bad or far one is refused at once', async () => {
  const bus = fakeBus();
  bus.now = () => 1_000_000 + performance.now(); // the hub clock, not this machine's: only bus.now() counts
  const ran = [];
  const commands = createCommands({ id: 'demo' }, bus, { commands: { go: {}, checked: { input: { type: 'integer' } } } });
  await commands.registerAll({ go: () => ran.push(bus.now()), checked: () => ran.push('checked') });
  const go = bus.endpoints.get('demo/@command/go');

  const at = bus.now() + 150;
  await go(null, 'demo/@command/go', { parameters: `startAt=${at}` });
  assert.ok(ran[0] >= at - 2, `ran ${at - ran[0]} ms early`);
  assert.ok(ran[0] < at + 100, `ran ${ran[0] - at} ms late`);

  const past = Date.now();
  await go(null, 'demo/@command/go', { parameters: `startAt=${bus.now() - 5000}` });
  assert.ok(Date.now() - past < 50, 'a time already past runs at once');

  const refused = Date.now();
  await assert.rejects(go(null, 'demo/@command/go', { parameters: `startAt=${bus.now() + 120_000}` }), (err) => err.code === 'invalid' && /ahead/.test(err.message));
  await assert.rejects(go(null, 'demo/@command/go', { parameters: 'startAt=soon' }), (err) => err.code === 'invalid');
  await assert.rejects(bus.endpoints.get('demo/@command/checked')('x', 'demo/@command/checked', { parameters: `startAt=${bus.now() + 30_000}` }), (err) => err.code === 'invalid');
  assert.ok(Date.now() - refused < 50, 'refusals come at once');
  assert.equal(ran.length, 2);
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
  const previous = { Element: globalThis.Element, document: globalThis.document };
  globalThis.Element = Element;
  globalThis.document = { activeElement: null };
  const calls = [];
  const releases = [];
  try {
    install();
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

test('commands: a panel-scoped key goes to the panel used last, or to nobody; a held key runs once', () => {
  class Element {
    tagName = 'DIV';
    isConnected = true;
    constructor(extension) {
      this.dataset = { extension };
      this.classList = { contains: (name) => name === 'panel-root', add() {}, remove() {} };
    }
    contains = (node) => node === this;
    closest = (selector) => (selector === '.panel-root' ? this : null);
  }
  const body = { tagName: 'BODY', closest: () => null }; // where the focus is after a click on something that takes none
  const previous = { Element: globalThis.Element, document: globalThis.document };
  globalThis.Element = Element;
  globalThis.document = { activeElement: body };
  const calls = [];
  const press = (key, code, extra = {}) => {
    let taken = false;
    listeners.get('keydown')({ key, code, target: body, preventDefault: () => (taken = true), stopPropagation() {}, ...extra });
    return taken;
  };
  const defs = [
    { id: 'one.blank', extension: 'one', scope: 'panel', keys: ['h'] },
    { id: 'two.blank', extension: 'two', scope: 'global', keys: ['h'] },
    { id: 'one.clear', extension: 'one', scope: 'panel', keys: ['escape'] },
    { id: 'one.back', extension: 'one', scope: 'panel', keys: ['arrowleft', 'ctrl+arrowleft'] },
    { id: 'two.right', extension: 'two', scope: 'global', keys: ['arrowright'] },
  ];
  const releases = defs.map((def) => (browser.define(def), browser.handle(def.id, () => calls.push(def.id), { extension: def.extension })));
  install();
  const runs = (fn) => (calls.splice(0), fn(), calls.splice(0));
  try {
    browser.markUsed(new Element('one'));
    assert.deepEqual(runs(() => press('h', 'KeyH')), ['one.blank'], 'its own binding before a global one');
    assert.deepEqual(runs(() => press('Escape', 'Escape')), ['one.clear']);
    browser.markUsed(new Element('three'));
    assert.deepEqual(runs(() => press('h', 'KeyH')), ['two.blank'], 'another panel is in use: only the global one');
    assert.deepEqual(runs(() => assert.equal(press('Escape', 'Escape'), false)), [], 'nobody’s key, left to the page');
    assert.deepEqual(runs(() => { press('h', 'KeyH'); for (let i = 0; i < 9; i++) assert.equal(press('h', 'KeyH', { repeat: true }), true); }), ['two.blank'], 'held');

    // A panel that uses the arrows itself (`data-arrows`): they are not its extension's shortcuts there, the other keys are.
    const left = (extra) => press('ArrowLeft', 'ArrowLeft', extra);
    const view = new Element('one');
    view.dataset.arrows = '';
    browser.markUsed(new Element('one'));
    assert.deepEqual(runs(() => assert.equal(left(), true)), ['one.back'], 'another panel of the extension');
    for (const focus of [body, view]) {
      globalThis.document.activeElement = focus;
      browser.markUsed(view);
      assert.deepEqual(runs(() => { assert.equal(left({ target: focus }), false); assert.equal(left({ target: focus, repeat: true }), false); }), [], 'left to the panel');
      assert.deepEqual(runs(() => left({ target: focus, ctrlKey: true })), ['one.back'], 'a chord is not an arrow');
      assert.deepEqual(runs(() => press('ArrowRight', 'ArrowRight', { target: focus })), ['two.right'], 'a global key goes everywhere');
      assert.deepEqual(runs(() => press('Escape', 'Escape', { target: focus })), ['one.clear']);
    }
  } finally {
    for (const release of releases) release();
    for (const def of defs) browser.undefine(def.id);
    Object.assign(globalThis, previous);
  }
});

test('commands: a letter is the one printed on the key; without a Latin letter there, and for digits, the place on the keyboard counts', () => {
  const combo = (key, code, mods = {}) => browser.comboFromEvent({ key, code, ...mods });
  assert.equal(combo('z', 'KeyZ', { ctrlKey: true }), 'ctrl+z');
  assert.equal(combo('z', 'KeyY', { ctrlKey: true }), 'ctrl+z', 'QWERTZ');
  assert.equal(combo('Z', 'KeyY', { metaKey: true, shiftKey: true }), 'meta+shift+z');
  assert.equal(combo('я', 'KeyZ', { ctrlKey: true }), 'ctrl+z', 'Cyrillic');
  assert.equal(combo('Ω', 'KeyZ', { altKey: true }), 'alt+z', 'Option on a Mac');
  assert.equal(combo('ľ', 'Digit2'), '2', 'the digit row of a Slovak keyboard');
  assert.equal(combo('Shift', 'ShiftLeft', { shiftKey: true }), null);
});

test('commands: a key that yields is left to a text field that was typed in since it got the focus', () => {
  const field = (more = {}) => ({ tagName: 'INPUT', type: 'text', dataset: {}, closest: () => null, ...more });
  const previous = { Element: globalThis.Element, document: globalThis.document };
  globalThis.Element = class {};
  const calls = [];
  const release = browser.handle('test.yields', () => calls.push('undo'));
  browser.define({ id: 'test.yields', keys: ['ctrl+z'], scope: 'global', yields: true });
  install();
  const press = (target) => {
    let taken = false;
    globalThis.document = { activeElement: target };
    listeners.get('keydown')({ key: 'z', code: 'KeyZ', ctrlKey: true, target, preventDefault: () => (taken = true), stopPropagation() {} });
    return taken;
  };
  const [text, slider] = [field(), field({ type: 'range' })];
  try {
    assert.equal(press(text), true, 'nothing typed yet');
    listeners.get('input')({ isTrusted: false, target: text });
    assert.equal(press(text), true, 'filled in by the page');
    listeners.get('input')({ isTrusted: true, target: text });
    assert.equal(press(text), false);
    assert.equal(press(slider), true, 'another control');
    listeners.get('focusout')({ target: text });
    assert.equal(press(text), true, 'left since');
    listeners.get('input')({ isTrusted: true, target: slider });
    assert.equal(press(slider), true, 'no text in it');
    assert.equal(calls.length, 5);
  } finally {
    release();
    browser.undefine('test.yields');
    Object.assign(globalThis, previous);
  }
});
