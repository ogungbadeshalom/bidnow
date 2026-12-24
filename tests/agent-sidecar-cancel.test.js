'use strict';

// Issue #76: clicking Cancel during an AI-mode fill must kill the in-flight
// sidecar process tree, not just prevent queued links from running.

const test = require('node:test');
const assert = require('node:assert/strict');
const { runSidecar } = require('../src/main/agent-sidecar');

function fakeChild(pid) {
  return {
    pid,
    stdin: { write() {}, on() {}, end() {} },
    stdout: { on() {} },
    stderr: { on() {} },
    once() {},
    on() {},
    kill() {},
  };
}

test('cancel mid-fill kills the sidecar process tree and resolves with a cancelled result', { timeout: 5000 }, async () => {
  const cancel = { cancelled: false };
  const kills = [];
  const spawnImpl = () => fakeChild(4321);
  // spy on taskkill via the win32 branch: real code path calls taskkill
  const p = runSidecar(
    { url: 'https://a.com/1', profile: {} },
    {
      spawnImpl,
      cancel,
      pollMs: 20,
      log: () => {},
      killImpl: () => { kills.push(1); },
    }
  );
  // user clicks Cancel while the sidecar is mid-fill
  cancel.cancelled = true;
  const result = await p;
  assert.equal(result.ok, false);
  assert.match(result.error, /cancelled/i);
  assert.equal(result.ran, true, 'browser was open — a ran-but-cancelled result must land in needs-attention, not plain failed');
  assert.deepEqual(kills, [1]);
});

// Issue #98: production never injects killImpl (agent-pipeline forwards only a
// cancel flag), so the DEFAULT killImpl is what runs on real Cancels. Its
// closure referenced `child` before it was in scope, throwing
// `ReferenceError: child is not defined` inside the poll interval — an
// uncaught exception that crashes the Electron main process while the sidecar
// keeps running. This test exercises the default path, no killImpl injected.
test('cancel with the default killImpl kills the spawned child instead of crashing', { timeout: 5000 }, async () => {
  const cancel = { cancelled: false };
  const spawns = [];
  const fake = fakeChild(4321);
  const spawnImpl = (...args) => { spawns.push(args); return fake; };
  const p = runSidecar(
    { url: 'https://a.com/1', profile: {} },
    { spawnImpl, cancel, pollMs: 20, timeoutMs: 1500, log: () => {} }
  );

  // A throw inside the interval callback surfaces as an uncaught exception —
  // in Electron that is the main-process crash from the issue. Capture it so
  // the test fails with the real error instead of dying.
  const uncaught = [];
  const onUncaught = (err) => { uncaught.push(err); };
  process.on('uncaughtException', onUncaught);
  try {
    cancel.cancelled = true;
    // fixed code resolves via the cancel path well within 1000ms; if the
    // default killImpl throws, the promise never resolves on that path
    const result = await Promise.race([
      p,
      new Promise((resolve) => setTimeout(() => resolve(null), 1000)),
    ]);
    if (uncaught.length) {
      assert.fail(`cancel threw an uncaught exception: ${uncaught[0] && uncaught[0].stack}`);
    }
    assert.ok(result, 'cancel must resolve the runSidecar promise');
    assert.equal(result.ok, false);
    assert.match(result.error, /cancelled/i);
    assert.equal(result.ran, true);
    if (process.platform === 'win32') {
      assert.equal(spawns.length, 2, 'default killImpl must run the process-tree kill against the real child');
      assert.equal(spawns[1][0], 'taskkill');
      assert.deepEqual(spawns[1][1], ['/pid', '4321', '/T', '/F']);
    } else {
      assert.equal(spawns.length, 1); // POSIX kills via signals, no extra spawn
    }
  } finally {
    process.removeListener('uncaughtException', onUncaught);
  }
});
