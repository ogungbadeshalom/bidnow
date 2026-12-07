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
