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

// Issue #98: the DEFAULT killImpl closed over `child` before it was declared,
// so cancelling without an injected killImpl threw
// "ReferenceError: child is not defined" inside the cancel poll instead of
// killing the sidecar.
test('cancel mid-fill with the default killImpl kills the sidecar (no ReferenceError)', { timeout: 5000 }, async () => {
  const cancel = { cancelled: false };
  const spawnCalls = [];
  const spawnImpl = (cmd, args) => {
    spawnCalls.push({ cmd, args });
    return fakeChild(4321);
  };
  const p = runSidecar(
    { url: 'https://a.com/1', profile: {} },
    { spawnImpl, cancel, pollMs: 20, log: () => {} } // no killImpl — default path
  );
  cancel.cancelled = true;
  const result = await p;
  assert.equal(result.ok, false);
  assert.match(result.error, /cancelled/i);
  assert.equal(result.ran, true);
  // first spawn is the sidecar itself; the kill path is the default killImpl's
  if (process.platform === 'win32') {
    const taskkill = spawnCalls.find((c) => c.cmd === 'taskkill');
    assert.ok(taskkill, 'default killImpl must taskkill the sidecar process tree on win32');
    assert.deepEqual(taskkill.args, ['/pid', '4321', '/T', '/F']);
  }
});
