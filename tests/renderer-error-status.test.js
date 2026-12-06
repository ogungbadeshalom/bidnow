'use strict';

/**
 * Tests for issue #26: renderer async handlers must show an error in the
 * status span (and clear "Parsing…"/"Testing…") when the IPC call rejects,
 * instead of hanging on the in-progress text and throwing unhandled
 * promise rejections.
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
  // form.elements is a lazily-populated map of named inputs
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
  vm.runInNewContext(rendererSrc, {
    document,
    bidnow,
    buildParseStatusMessage: (result, filled) =>
      `Parsed ${result ? countFields(result) : filled} fields from resume`,
    setTimeout() {},
  });
  return document;
}

function countFields(result) {
  return ['fullName', 'email', 'phone', 'location'].filter((f) => result[f]).length;
}

test('parse-resume: IPC rejection shows an error instead of hanging on "Parsing…"', async () => {
  const bidnow = makeBidnow({
    parseResume: () => Promise.reject(new Error('EACCES: permission denied')),
  });
  const document = loadRenderer({ bidnow });
  const form = document.getElementById('profile-form');
  form.elements.resumePath.value = 'C:\\resume.pdf';

  const handler = document.getElementById('parse-resume').listeners.click;
  const status = document.getElementById('parse-status');
  status.textContent = 'Parsing…';

  const outcome = await handler().then(
    () => 'resolved',
    (err) => `rejected: ${err.message}`
  );

  assert.equal(
    outcome,
    'resolved',
    'handler should swallow the IPC rejection (no unhandled rejection)'
  );
  assert.match(status.textContent, /permission denied/i);
  assert.notEqual(status.textContent, 'Parsing…', 'must not hang on "Parsing…"');
});

test('test-llm: IPC rejection shows an error instead of hanging on "Testing…"', async () => {
  const bidnow = makeBidnow({
    testLlm: () => Promise.reject(new Error('socket hang up')),
  });
  const document = loadRenderer({ bidnow });
  const status = document.getElementById('llm-status');
  status.textContent = 'Testing…';

  const outcome = await document.getElementById('test-llm').listeners.click().then(
    () => 'resolved',
    (err) => `rejected: ${err.message}`
  );

  assert.equal(outcome, 'resolved');
  assert.match(status.textContent, /socket hang up/i);
  assert.notEqual(status.textContent, 'Testing…', 'must not hang on "Testing…"');
});

test('save profile: IPC rejection shows an error in profile-status', async () => {
  const bidnow = makeBidnow({
    saveProfile: () => Promise.reject(new Error('ENOSPC: no space left on device')),
  });
  const document = loadRenderer({ bidnow });
  const profileStatus = document.getElementById('profile-status');

  const outcome = await document.getElementById('profile-form').listeners.submit({
    preventDefault() {},
  }).then(
    () => 'resolved',
    (err) => `rejected: ${err.message}`
  );

  assert.equal(outcome, 'resolved');
  assert.match(profileStatus.textContent, /no space left on device/i);
  assert.notEqual(profileStatus.textContent, 'Saved');
});
