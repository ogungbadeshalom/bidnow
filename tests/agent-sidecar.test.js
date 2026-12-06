'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { runSidecar, SIDECAR_PATH } = require('../src/main/agent-sidecar');

/** Fake spawn returning a scripted child. */
function fakeSpawn(script) {
  const calls = [];
  const spawnImpl = (_cmd, args, _opts) => {
    calls.push({ cmd: _cmd, args });
    const listeners = {};
    const child = {
      stdout: { on: (ev, fn) => { listeners[`out:${ev}`] = fn; } },
      stderr: { on: (ev, fn) => { listeners[`err:${ev}`] = fn; } },
      stdin: {
        write: (d) => { calls.stdin = d; },
        end: (d) => { if (d) calls.stdin = d; calls.stdinEnded = true; },
        on: (ev, fn) => { listeners[`in:${ev}`] = fn; },
      },
      on: (ev, fn) => { listeners[ev] = fn; },
      kill: () => {},
      // replay the script asynchronously
      _run() {
        setTimeout(() => script({
          out: (d) => listeners['out:data'] && listeners['out:data'](Buffer.from(d)),
          err: (d) => listeners['err:data'] && listeners['err:data'](Buffer.from(d)),
          close: (code) => listeners.close && listeners.close(code),
          error: (e) => listeners.error && listeners.error(e),
          calls,
        }), 0);
      },
    };
    // run the script once stdin is ended (the bridge writes then ends)
    child.stdin.end = ((orig) => (d) => { if (d) calls.stdin = d; orig(); calls.stdinEnded = true; child._run(); })(child.stdin.end);
    return child;
  }
  spawnImpl.calls = calls;
  return spawnImpl;
}

const REQ = {
  url: 'https://boards.greenhouse.io/jobs/1',
  profile: { fullName: 'Test User', email: 't@e.com' },
  resumePath: 'C:/resume.pdf',
  llm: { baseUrl: 'https://freeinference.org/v1', apiKey: 'sk-test', model: 'deepseek-v4-flash' },
};

test('sidecar: happy path parses the JSON result and pipes the request to stdin', async () => {
  const spawnImpl = fakeSpawn(({ out, close }) => {
    out(JSON.stringify({ ok: true, filled: [{ label: 'Name', value: 'Test User' }], notes: 'stopped before submit' }));
    close(0);
  });
  const res = await runSidecar(REQ, { spawnImpl, pythonPath: 'py-test' });
  assert.equal(res.ok, true);
  assert.equal(res.filled[0].label, 'Name');
  const sent = JSON.parse(spawnImpl.calls.stdin);
  assert.equal(sent.url, REQ.url);
  assert.equal(sent.llm.apiKey, 'sk-test');
  assert.equal(spawnImpl.calls[0].args[0], '-I');
  assert.equal(spawnImpl.calls[0].args[1], SIDECAR_PATH);
});

test('sidecar: sidecar reports failure (ok:false) — passed through, not thrown', async () => {
  const spawnImpl = fakeSpawn(({ out, close }) => {
    out(JSON.stringify({ ok: false, error: 'LLM unreachable' }));
    close(0);
  });
  const res = await runSidecar(REQ, { spawnImpl });
  assert.equal(res.ok, false);
  assert.equal(res.error, 'LLM unreachable');
});

test('sidecar: crash with no stdout yields an error result (never throws)', async () => {
  const spawnImpl = fakeSpawn(({ close }) => { close(1); });
  const res = await runSidecar(REQ, { spawnImpl });
  assert.equal(res.ok, false);
  assert.match(res.error, /no output/);
});

test('sidecar: noise before the final JSON object is tolerated', async () => {
  const spawnImpl = fakeSpawn(({ out, close }) => {
    out('some log noise {"partial": true}\n{"ok": true, "filled": [], "notes": "done"}');
    close(0);
  });
  const res = await runSidecar(REQ, { spawnImpl });
  assert.equal(res.ok, true);
  assert.equal(res.notes, 'done');
});

test('sidecar: non-JSON output is an error result', async () => {
  const spawnImpl = fakeSpawn(({ out, close }) => {
    out('Traceback (most recent call last): ...');
    close(2);
  });
  const res = await runSidecar(REQ, { spawnImpl });
  assert.equal(res.ok, false);
  assert.match(res.error, /non-JSON/);
});

test('sidecar: spawn error (python missing) yields an error result', async () => {
  const spawnImpl = () => { throw new Error('ENOENT'); };
  const res = await runSidecar(REQ, { spawnImpl });
  assert.equal(res.ok, false);
  assert.match(res.error, /spawn failed/);
});

test('sidecar: child "error" event (python missing at OS level) yields an error result', async () => {
  const spawnImpl = fakeSpawn(({ error }) => { error(new Error('python not found')); });
  const res = await runSidecar(REQ, { spawnImpl });
  assert.equal(res.ok, false);
  assert.match(res.error, /Python installed/);
});

test('sidecar: timeout kills the child and resolves with an error', async () => {
  const spawnImpl = fakeSpawn(() => { /* never closes */ });
  const res = await runSidecar(REQ, { spawnImpl, timeoutMs: 30 });
  assert.equal(res.ok, false);
  assert.match(res.error, /timed out/);
});

test('sidecar: stderr lines are forwarded to the log callback', async () => {
  let logged = '';
  const spawnImpl = fakeSpawn(({ err, close }) => {
    err('clicked field "Name"');
    close(0);
  });
  await runSidecar(REQ, { spawnImpl, log: (m) => { logged += m; } });
  assert.match(logged, /clicked field "Name"/);
});
