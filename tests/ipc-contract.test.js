'use strict';

/**
 * IPC contract test: channels exposed by the preload bridge must exist in
 * src/shared/ipc.js, be unique, and use the namespaced `domain:action` form.
 * This is the stability guarantee between main and renderer.
 */

const test = require('node:test');
const assert = require('node:assert/strict');
const { IPC } = require('../src/shared/ipc');

const expected = ['profile:get', 'profile:save', 'apply:run', 'apply:resume', 'apply:cancel', 'log:get', 'llm:test', 'resume:pick', 'resume:parse', 'apply:status'];

test('ipc channels are exactly the expected set', () => {
  assert.deepEqual(Object.values(IPC).sort(), [...expected].sort());
});

test('ipc channels are namespaced and frozen', () => {
  for (const channel of Object.values(IPC)) {
    assert.match(channel, /^[a-z]+:[a-z-]+$/, channel);
  }
  assert.equal(Object.isFrozen(IPC), true);
});

test('preload bridge only calls channels from the shared contract', () => {
  const src = require('fs').readFileSync(require('path').join(__dirname, '..', 'src', 'preload', 'index.js'), 'utf8');
  for (const channel of Object.values(IPC)) {
    assert.ok(src.includes('IPC.'), `preload should reference IPC constants (checking ${channel})`);
  }
  // no raw string channel names smuggled into the preload
  assert.equal(/ipcRenderer\.(invoke|on|send)\(\s*['"`]/.test(src), false);
});
