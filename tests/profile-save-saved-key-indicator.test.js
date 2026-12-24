'use strict';

/**
 * Issue #88: after saving the Profile form, the renderer forgot that a key is
 * stored (hiding "Key saved on this device" and the Remove-key row) because it
 * replaced savedLlm with data.llm (no apiKeySaved) and discarded the redacted
 * PROFILE_SAVE response from main. It also kept a newly typed plaintext key in
 * savedLlm.apiKey even though main redacts responses.
 */

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const rendererSrc = fs.readFileSync(
  path.join(__dirname, '..', 'src', 'renderer', 'renderer.js'),
  'utf8'
);

function makeEl(id) {
  return {
    id,
    listeners: {},
    hidden: false,
    textContent: '',
    value: '',
    innerHTML: '',
    className: '',
    disabled: false,
    checked: false,
    dataset: {},
    classList: { add() {}, remove() {} },
    addEventListener(type, fn) {
      this.listeners[type] = fn;
    },
    querySelector(sel) {
      return makeEl(`${id}>${sel}`);
    },
    appendChild() {},
  };
}

function makeBidnow(overrides = {}) {
  return {
    getProfile: () => Promise.resolve({}),
    saveProfile: () => Promise.resolve({}),
    parseResume: () => Promise.resolve({}),
    testLlm: () => Promise.resolve({ ok: true }),
    pickResume: () => Promise.resolve(null),
    applyNow: () => Promise.resolve(),
    resumeApply: () => Promise.resolve(),
    onApplyStatus: () => {},
    ...overrides,
  };
}

function loadRenderer({ bidnow }) {
  const elementsCache = new Map();
  const document = {
    getElementById(id) {
      if (!elementsCache.has(id)) elementsCache.set(id, makeEl(id));
      return elementsCache.get(id);
    },
    querySelectorAll() {
      return [];
    },
    createElement(tag) {
      return makeEl(tag);
    },
  };
  const form = document.getElementById('profile-form');
  form.elements = new Proxy(
    {},
    {
      get(target, key) {
        if (typeof key !== 'string') return undefined;
        if (!target[key]) target[key] = makeEl(key);
        return target[key];
      },
    }
  );
  const context = vm.createContext({
    document,
    bidnow,
    buildParseStatusMessage: () => '',
    setTimeout() {},
  });
  vm.runInContext(rendererSrc, context, { filename: 'renderer.js' });
  return { document, context };
}

async function flush() {
  await new Promise((resolve) => setImmediate(resolve));
}

test('saving profile with a stored key keeps indicator and remove control visible (issue #88)', async () => {
  const stored = {
    fullName: 'Ada',
    llm: { baseUrl: 'https://api.deepseek.com', model: 'deepseek-v4-flash', apiKeySaved: true },
  };
  const bidnow = makeBidnow({
    getProfile: () => Promise.resolve(stored),
    // Mirrors main's redacted PROFILE_SAVE response: no apiKey, boolean flag.
    saveProfile: (profile) =>
      Promise.resolve({
        ...profile,
        llm: { ...profile.llm, apiKey: undefined, apiKeySaved: true },
      }),
  });
  const { document } = loadRenderer({ bidnow });
  await flush();

  const indicator = document.getElementById('llm-key-saved');
  const removeRow = document.getElementById('llm-remove-key-row');
  assert.equal(indicator.hidden, false, 'indicator should show before save');
  assert.equal(removeRow.hidden, false, 'remove row should show before save');

  await document.getElementById('profile-form').listeners.submit({ preventDefault() {} });

  assert.equal(indicator.hidden, false, 'saved-key indicator must stay visible after save');
  assert.equal(removeRow.hidden, false, 'Remove saved key control must stay visible after save');
});

test('saving a newly typed key does not retain the plaintext key in renderer memory (issue #88)', async () => {
  const bidnow = makeBidnow({
    getProfile: () => Promise.resolve({ llm: { baseUrl: '', model: '', apiKeySaved: false } }),
    saveProfile: (profile) =>
      Promise.resolve({
        ...profile,
        llm: { ...profile.llm, apiKey: undefined, apiKeySaved: true },
      }),
  });
  const { document, context } = loadRenderer({ bidnow });
  await flush();

  document.getElementById('profile-form').elements.llmApiKey.value = 'sk-new-secret';
  await document.getElementById('profile-form').listeners.submit({ preventDefault() {} });

  const inMemoryKey = vm.runInContext('savedLlm.apiKey', context);
  assert.ok(!inMemoryKey, `renderer must not keep the typed key (got ${JSON.stringify(inMemoryKey)})`);
  assert.equal(document.getElementById('llm-key-saved').hidden, false, 'saved indicator shows after saving a new key');
});

test('saving with Remove saved key checked hides indicator and remove row (issue #88)', async () => {
  const stored = {
    llm: { baseUrl: 'https://api.deepseek.com', model: 'deepseek-v4-flash', apiKeySaved: true },
  };
  const bidnow = makeBidnow({
    getProfile: () => Promise.resolve(stored),
    saveProfile: (profile) =>
      Promise.resolve({
        ...profile,
        llm: { ...profile.llm, apiKey: undefined, apiKeySaved: false },
      }),
  });
  const { document } = loadRenderer({ bidnow });
  await flush();

  const form = document.getElementById('profile-form');
  form.elements.llmModel.value = 'deepseek-v4-flash';
  document.getElementById('llm-remove-key').checked = true;
  await form.listeners.submit({ preventDefault() {} });

  assert.equal(document.getElementById('llm-key-saved').hidden, true, 'indicator hides after removing the key');
  assert.equal(document.getElementById('llm-remove-key-row').hidden, true, 'remove row hides after removing the key');
});
