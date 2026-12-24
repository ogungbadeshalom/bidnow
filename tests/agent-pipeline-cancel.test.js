'use strict';

// Issue #86: runAgentLinks must forward the shared cancel flag into runSidecar
// so cancelling mid-fill kills the in-flight sidecar instead of timing out.

const test = require('node:test');
const assert = require('node:assert/strict');
const { runAgentLinks } = require('../src/main/agent-pipeline');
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

test('agent mode: shared cancel flag reaches runSidecar and cancels mid-fill', { timeout: 5000 }, async () => {
  const updates = [];
  const cancel = { cancelled: false };
  let kills = 0;

  const spawnImpl = () => {
    // user clicks Cancel while the real sidecar bridge is waiting mid-fill
    cancel.cancelled = true;
    // no pid: the timeout fallback must never try to kill a real OS process
    return fakeChild(undefined);
  };

  const runRealSidecar = (req, opts) =>
    runSidecar(req, {
      ...opts,
      spawnImpl,
      pollMs: 10,
      timeoutMs: 150,
      killImpl: () => { kills++; },
    });

  await runAgentLinks(['https://a.com/1'], (u) => updates.push(u), {
    profile: {},
    cancel,
    sidecar: { runImpl: runRealSidecar },
  });

  assert.equal(kills, 1, 'cancel must kill the in-flight sidecar');
  assert.deepEqual(
    updates.filter((u) => u.status !== 'filling'),
    [{ url: 'https://a.com/1', status: 'failed', reason: 'cancelled — apply run cancelled by user' }]
  );
});
