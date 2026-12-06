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
      pid: 4242,
      stdout: { on: (ev, fn) => { listeners[`out:${ev}`] = fn; } },
      stderr: { on: (ev, fn) => { listeners[`err:${ev}`] = fn; } },
      stdin: {
        write: (d) => { calls.stdin = d; },
        end: (d) => { if (d) calls.stdin = d; calls.stdinEnded = true; },
        on: (ev, fn) => { listeners[`in:${ev}`] = fn; },
        once: (ev, fn) => { listeners[`inOnce:${ev}`] = fn; },
      },
      on: (ev, fn) => { listeners[ev] = fn; },
      once: (ev, fn) => { listeners[`once:${ev}`] = fn; },
      kill: () => { calls.killCalls = calls.killCalls || []; calls.killCalls.push('kill'); },
      _killCalls: () => calls.killCalls || [],
      // replay the script asynchronously
      _run() {
        setTimeout(() => script({
          out: (d) => listeners['out:data'] && listeners['out:data'](Buffer.from(d)),
          err: (d) => listeners['err:data'] && listeners['err:data'](Buffer.from(d)),
          close: (code) => {
            if (listeners.close) listeners.close(code);
            if (listeners['once:close']) listeners['once:close'](code);
          },
          error: (e) => listeners.error && listeners.error(e),
          calls,
        }), 0);
      },
    };
    // run the script once the request is written (the bridge keeps stdin open
    // after the write — the sidecar blocks on a later readline until Resume)
    child.stdin.write = ((orig) => (d) => { calls.stdin = d; orig(d); child._run(); })(child.stdin.write);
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

test('sidecar: success resolves on the result line with a done(), before child exit (issue #35)', async () => {
  const spawnImpl = fakeSpawn(({ out, close }) => {
    out(JSON.stringify({ ok: true, filled: [], notes: 'review before submitting' }));
    // child stays alive holding the browser open — never closes here
  });
  const res = await runSidecar(REQ, { spawnImpl, timeoutMs: 500 });
  assert.equal(res.ok, true);
  assert.equal(typeof res.done, 'function');
});

test('sidecar: done() closes stdin and waits for child exit (issue #35)', async () => {
  let closed = false;
  const spawnImpl = fakeSpawn(({ out, close }) => {
    out(JSON.stringify({ ok: true, filled: [], notes: '' }));
    // exit only once stdin is closed by done()
    setTimeout(() => { if (closed) close(0); }, 20);
  });
  const res = await runSidecar(REQ, { spawnImpl });
  assert.equal(res.ok, true);
  // intercept: done() must call stdin.end()
  closed = true;
  await res.done();
  assert.equal(spawnImpl.calls.stdinEnded, true);
});

test('sidecar: failure result has no done() (browser already closed, nothing to review)', async () => {
  const spawnImpl = fakeSpawn(({ out, close }) => {
    out(JSON.stringify({ ok: false, error: 'agent run failed (status error)' }));
    close(1);
  });
  const res = await runSidecar(REQ, { spawnImpl });
  assert.equal(res.ok, false);
  assert.equal(res.done, undefined);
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

test('sidecar: timeout invokes the kill on the child (kill must not be a no-op)', async () => {
  const spawnImpl = fakeSpawn(() => { /* never closes */ });
  await runSidecar(REQ, { spawnImpl, timeoutMs: 30 });
  const viaChild = spawnImpl.calls.killCalls && spawnImpl.calls.killCalls.length > 0;
  const viaTaskkill = spawnImpl.calls.slice(1).some((c) => c.cmd === 'taskkill');
  assert.ok(viaChild || viaTaskkill, 'no kill attempt (child.kill or taskkill) was made on timeout');
});

test('sidecar: tree kill spawns a process that targets the child pid', async () => {
  const spawnCalls = [];
  const makeChild = (pid) => ({
    pid,
    stdout: { on: () => {} },
    stderr: { on: () => {} },
    stdin: { write: () => {}, end: () => {}, on: () => {} },
    on: (ev, fn) => { if (ev === 'close') setTimeout(() => fn(0), 0); },
    kill: () => {},
  });
  const spawnImpl = (cmd, args, opts) => {
    spawnCalls.push({ cmd, args, opts });
    const child = makeChild(spawnCalls.length === 1 ? 1234 : 9999);
    if (spawnCalls.length === 1) child.on = () => {}; // sidecar never closes — force the timeout
    return child;
  };
  await runSidecar(REQ, { spawnImpl, timeoutMs: 30 });
  // first spawn is the sidecar; on timeout a second spawn must be the tree kill
  const treeKill = spawnCalls.slice(1).find((c) => c.cmd === 'taskkill');
  assert.ok(treeKill, 'no taskkill process-tree kill was spawned on timeout');
  assert.ok(treeKill.args.includes('/T'), 'taskkill must kill the whole tree (/T)');
  assert.ok(treeKill.args.includes('/F'), 'taskkill must force kill (/F)');
  assert.ok(treeKill.args.includes('1234'), `taskkill must target the sidecar pid 1234, got: ${treeKill.args.join(' ')}`);
});

test('sidecar: late close event after timeout does not overwrite the timed-out result', async () => {
  let scriptArgs = null;
  const spawnImpl = (cmd, args, opts) => fakeSpawn((a) => { scriptArgs = a; })(cmd, args, opts);
  const promise = runSidecar(REQ, { spawnImpl, timeoutMs: 30 });
  // wait past the timeout, then emit a late close with a successful result
  await new Promise((r) => setTimeout(r, 60));
  assert.ok(scriptArgs, 'child script hooks not captured');
  scriptArgs.out('{"ok": true, "filled": [{"label": "X", "value": "Y"}], "notes": "late result"}');
  scriptArgs.close(0);
  const res = await promise;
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
