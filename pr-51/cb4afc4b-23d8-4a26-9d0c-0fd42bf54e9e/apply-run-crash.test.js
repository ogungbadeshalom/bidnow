'use strict';

/**
 * Regression test for issue #24: a Playwright browser-launch failure inside
 * runLinks must NOT escape the APPLY_RUN handler as an unhandled rejection.
 * The handler must catch it, log it to run.log, emit a failed status for every
 * still-queued url, and resolve normally to the renderer.
 */

const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const os = require('node:os');
const fs = require('node:fs');

// --- mock electron before main/index.js is ever required ---
const statuses = [];
const ipcMain = {
  _handlers: new Map(),
  handle(channel, fn) {
    this._handlers.set(channel, fn);
  },
  invoke(channel, ...args) {
    const fn = this._handlers.get(channel);
    if (!fn) throw new Error(`no handler for ${channel}`);
    return fn({ sender: mockSender }, ...args);
  },
};
const mockSender = { isDestroyed: () => false, send: (_ch, update) => statuses.push(update) };

const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'bidnow-test-'));

let readyResolve;
const electron = {
  app: {
    whenReady: () => new Promise((resolve) => (readyResolve = resolve)),
    getPath: () => tmpDir,
    on: () => {},
  },
  BrowserWindow: class {
    loadFile() {}
  },
  ipcMain,
  dialog: { showOpenDialog: async () => ({ canceled: true, filePaths: [] }) },
};
const Module = require('node:module');
const origResolve = Module._resolveFilename;
Module._resolveFilename = function (req, ...rest) {
  if (req === 'electron') return require.resolve('./helpers/electron-mock.js');
  return origResolve.call(this, req, ...rest);
};
// put the mock at that resolved path
fs.mkdirSync(path.join(__dirname, 'helpers'), { recursive: true });
fs.writeFileSync(path.join(__dirname, 'helpers', 'electron-mock.js'), `module.exports = ${JSON.stringify({})};`);
Module._cache[require.resolve('./helpers/electron-mock.js')] = { exports: electron, loaded: true };

// --- make the browser launch fail, the way a missing binary would ---
const { chromium } = require('playwright');
const origLaunch = chromium.launch;
chromium.launch = async () => {
  throw new Error("Executable doesn't exist: browser launch failed");
};

// --- load the app (registers IPC handlers via whenReady) ---
require('../src/main/index.js');

const { IPC } = require('../src/shared/ipc');

test.after(() => {
  chromium.launch = origLaunch;
  Module._resolveFilename = origResolve;
});

async function startApp() {
  readyResolve();
  await new Promise((r) => setImmediate(r));
}

test('APPLY_RUN catches browser-launch failure: resolves, emits failed for every queued url, logs it', async () => {
  await startApp();
  statuses.length = 0;
  const urls = ['https://a.example', 'https://b.example'];

  const result = await ipcMain.invoke(IPC.APPLY_RUN, { text: urls.join('\n') });

  // the handler resolves (renderer's await never rejects) and reports the failure
  assert.equal(result.ok, false);
  assert.equal(result.count, 2);
  assert.match(result.error, /browser launch failed/);

  // every link gets a failed status with a reason
  const failed = statuses.filter((s) => s.status === 'failed');
  assert.deepEqual(
    failed.map((s) => s.url).sort(),
    urls.slice().sort()
  );
  assert.ok(failed.every((s) => s.reason && s.reason.includes('browser launch failed')));

  // the failure is visible in run.log
  const log = fs.readFileSync(path.join(tmpDir, 'run.log'), 'utf8');
  assert.match(log, /browser launch failed/);
});

test('a later run after the launch failure works normally (handler stays usable)', async () => {
  statuses.length = 0;
  // restore a working launch: pipeline is driven with opts.browser in tests,
  // but here we just check the handler doesn't poison state — it fails again
  // cleanly with the same semantics.
  const result = await ipcMain.invoke(IPC.APPLY_RUN, { text: 'https://c.example' });
  assert.equal(result.ok, false);
  assert.equal(result.count, 1);
  assert.equal(statuses.filter((s) => s.status === 'failed').length, 1);
});
