import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import test from 'node:test';
import vm from 'node:vm';

const source = await readFile(new URL('../src/public/feedback-sdk.js', import.meta.url), 'utf8');
function events() {
  const listeners = new Map();
  return {
    addEventListener(type, handler) {
      if (!listeners.has(type)) listeners.set(type, new Set());
      listeners.get(type).add(handler);
    },
    removeEventListener(type, handler) { listeners.get(type)?.delete(handler); },
    async dispatch(type, event = {}) {
      event.type = type;
      for (const handler of listeners.get(type) || []) await handler(event);
    },
    count(type) { return listeners.get(type)?.size || 0; },
  };
}
function element(tagName = 'BUTTON', attributes = {}) {
  const classes = new Set();
  return {
    ...events(), tagName, children: [], parentElement: null, isConnected: true,
    style: {}, value: '', textContent: '', innerHTML: '',
    classList: {
      add: (name) => classes.add(name), remove: (name) => classes.delete(name),
      contains: (name) => classes.has(name),
      toggle(name, enabled) { if (enabled) classes.add(name); else classes.delete(name); },
      [Symbol.iterator]: () => classes.values(),
    },
    getAttribute: (name) => attributes[name] ?? null,
    hasAttribute: (name) => Object.hasOwn(attributes, name),
    setAttribute: (name, value) => { attributes[name] = value; },
    getBoundingClientRect: () => ({ x: 0, y: 0, left: 0, top: 0, width: 100, height: 30 }),
    closest: () => null, focus() { this.focused = true; },
    reset() {}, remove() {},
  };
}
async function harness() {
  let nodes, host, shadow;
  const target = element('BUTTON', { 'data-feedback-id': 'keyboard.host.action' });
  const document = {
    ...events(), title: 'Synthetic keyboard host', documentElement: { dataset: {} },
    body: { append() {} }, activeElement: target,
    querySelector: () => target, getElementById: () => null,
    createElement() {
      host = element('DIV');
      nodes = new Map();
      shadow = { ...events(), innerHTML: '', querySelector(selector) {
        if (!nodes.has(selector)) nodes.set(selector, element());
        return nodes.get(selector);
      } };
      host.attachShadow = () => shadow;
      return host;
    },
  };
  const window = events();
  const stored = new Map();
  const context = vm.createContext({
    document, window, Node: { ELEMENT_NODE: 1 },
    location: { origin: 'http://host.test', href: 'http://host.test/' },
    navigator: { userAgent: 'synthetic', language: 'en-US' },
    innerWidth: 1280, innerHeight: 800, devicePixelRatio: 1,
    sessionStorage: { getItem: (key) => stored.get(key) ?? null, setItem: (key, value) => stored.set(key, value), removeItem: (key) => stored.delete(key) },
    fetch: async () => ({ ok: true, status: 200, json: async () => ({ project: { id: 'project_test', name: 'Test' }, session: { token: 'synthetic' } }) }),
  });
  vm.runInContext(source.replace('export function installFeedbackLayer', 'function installFeedbackLayer'), context);
  const instance = await window.FeedbackLayer.install({ projectId: 'project_test' });
  return { document, window, target, host, shadow, nodes, instance };
}
function key(keyName, extra = {}) {
  return {
    key: keyName, code: { f: 'KeyF', Enter: 'Enter', Escape: 'Escape', ' ': 'Space' }[keyName] || keyName,
    prevented: 0, stopped: 0, immediate: 0,
    preventDefault() { this.prevented++; this.defaultPrevented = true; },
    stopPropagation() { this.stopped++; },
    stopImmediatePropagation() { this.immediate++; },
    ...extra,
  };
}

for (const type of ['keydown', 'keypress', 'keyup']) {
  test(`shadow ${type} stops bubbling without cancelling native editing`, async () => {
    const h = await harness();
    const event = key('f', { target: h.host });
    await h.document.dispatch(type, event);
    await h.shadow.dispatch(type, event);
    assert.equal(event.prevented, 0);
    assert.equal(event.stopped, 1);
    h.instance.destroy();
  });
}

test('activation consumes down, repeats, press and release without toggling twice', async () => {
  const h = await harness();
  for (const type of ['keydown', 'keydown', 'keypress', 'keyup']) {
    const event = key('f', { altKey: true, shiftKey: true, repeat: type === 'keydown' && h.nodes.get('.select').textContent === 'Selecting…' });
    await h.document.dispatch(type, event);
    assert.equal(event.prevented, 1);
    assert.equal(event.immediate, 1);
    assert.equal(h.nodes.get('.select').textContent, 'Selecting…');
  }
  h.instance.destroy();
});

test('Escape cancellation preserves the draft and consumes host propagation', async () => {
  const h = await harness(); h.instance.select();
  h.shadow.querySelector('.observation').value = 'Keep this draft';
  for (const type of ['keydown', 'keyup']) {
    const event = key('Escape', { target: h.target });
    await h.document.dispatch(type, event);
    assert.equal(event.prevented, 1); assert.equal(event.immediate, 1);
  }
  assert.equal(h.nodes.get('.observation').value, 'Keep this draft');
  assert.match(h.nodes.get('.status').textContent, /cancelled/);
  h.instance.destroy();
});

for (const name of ['Enter', ' ']) {
  test(`${JSON.stringify(name)} selects an already-focused host control without activation`, async () => {
    const h = await harness(); h.instance.select();
    const event = key(name, { target: h.target });
    await h.document.dispatch('keydown', event);
    assert.equal(event.prevented, 1); assert.equal(event.immediate, 1);
    assert.match(h.nodes.get('.status').textContent, /Element anchor captured/);
    assert.equal(h.nodes.get('.observation').focused, true);
    const release = key(name, { target: h.host });
    await h.document.dispatch('keyup', release);
    assert.equal(release.immediate, 1);
    h.instance.destroy();
  });
}

test('IME and already-handled keystrokes do not activate capture', async () => {
  const h = await harness();
  for (const extra of [{ isComposing: true }, { keyCode: 229 }, { defaultPrevented: true }]) {
    const event = key('f', { altKey: true, shiftKey: true, ...extra });
    await h.document.dispatch('keydown', event);
    assert.equal(event.prevented, 0); assert.equal(event.immediate, 0);
    assert.notEqual(h.nodes.get('.select').textContent, 'Selecting…');
  }
  h.instance.destroy();
});

test('composed feedback events never become host-selection commands', async () => {
  const h = await harness(); h.instance.select();
  const event = key('Enter', { target: {}, composedPath: () => [h.nodes.get('.observation'), h.shadow, h.host, h.document] });
  await h.document.dispatch('keydown', event);
  assert.equal(event.prevented, 0);
  assert.equal(h.nodes.get('.select').textContent, 'Selecting…');
  h.instance.destroy();
});

test('focus leaving a disabled feedback control cannot leak its key release', async () => {
  const h = await harness();
  await h.shadow.dispatch('keydown', key('Enter', { target: h.host }));
  const press = key('Enter', { target: h.host });
  await h.document.dispatch('keypress', press);
  assert.equal(press.prevented, 0, 'feedback target still needs its native default');
  const release = key('Enter', { target: h.target });
  await h.document.dispatch('keyup', release);
  assert.equal(release.immediate, 1);
  const laterRelease = key('Enter', { target: h.target });
  await h.document.dispatch('keyup', laterRelease);
  assert.equal(laterRelease.immediate, 0);
  h.instance.destroy();
});

test('window blur clears pending keys rather than retaining stale ownership', async () => {
  const h = await harness();
  await h.document.dispatch('keydown', key('f', { altKey: true, shiftKey: true }));
  await h.shadow.dispatch('keydown', key('Enter'));
  await h.window.dispatch('blur');
  for (const name of ['f', 'Enter']) {
    const event = key(name, { target: h.target });
    await h.document.dispatch('keyup', event);
    assert.equal(event.immediate, 0);
  }
  h.instance.destroy();
});

test('destroy removes every keyboard/blur listener and reinstall remains single', async () => {
  const h = await harness();
  h.instance.destroy();
  for (const type of ['keydown', 'keypress', 'keyup']) {
    assert.equal(h.document.count(type), 0); assert.equal(h.shadow.count(type), 0);
  }
  assert.equal(h.window.count('blur'), 0);
  const next = await h.window.FeedbackLayer.install({ projectId: 'project_test' });
  for (const type of ['keydown', 'keypress', 'keyup']) assert.equal(h.document.count(type), 1);
  assert.equal(h.window.count('blur'), 1);
  next.destroy();
});
