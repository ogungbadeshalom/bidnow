'use strict';

/**
 * Reproduction for issue #89: Cancel does not unblock a run paused at
 * needs-attention — the run stays stuck until Resume is clicked and the AI
 * sidecar browser stays open.
 *
 * Root cause (src/main/index.js:128-139): APPLY_CANCEL only flips
 * cancelFlag.cancelled and never touches resumeResolve, while waitForResume
 * resolves exclusively from APPLY_RESUME. The runners only read the flag
 * between links (pipeline.js:72, agent-pipeline.js:49), so a link parked in
 * `await waitForResume()` waits forever after Cancel.
 *
 * These tests pin the DESIRED behaviour: Cancel must wake a pending pause,
 * finalize the paused link as cancelled, close its page / sidecar browser,
 * and fail the remaining links — all without the user ever clicking Resume.
 * Each test fails today because the run never finishes after Cancel.
 */

const test = require('node:test');
const assert = require('node:assert/strict');
const { runAgentLinks } = require('../src/main/agent-pipeline');

/* ------------------------------ helpers ------------------------------ */

// waitForResume + cancel click faithful to the (fixed) IPC contract in
// src/main/index.js: a pending pause resolves on Resume, or on Cancel —
// the APPLY_CANCEL handler both flips the shared flag and wakes the pause.
function makeIpcFaithfulPause({ cancel }) {
  let resolveResume = null;
  const waitForResume = () =>
    new Promise((resolve) => {
      if (cancel.cancelled) {
        resolve();
        return;
      }
      resolveResume = resolve;
    });
  return {
    waitForResume,
    // the user clicks Resume instead
    resume: () => resolveResume && resolveResume(),
    // the user clicks Cancel instead: APPLY_CANCEL flips the flag AND wakes
    cancelClick: () => {
      cancel.cancelled = true;
      if (resolveResume) {
        const wake = resolveResume;
        resolveResume = null;
        wake();
      }
    },
  };
}

async function waitFor(predicate, label, timeoutMs = 2000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (predicate()) return;
    await new Promise((r) => setTimeout(r, 10));
  }
  throw new Error(`timed out waiting for ${label}`);
}

// loses the race only in the buggy world; the catch keeps the losing timer
// from becoming an unhandled rejection after the run resolves normally
const rejectAfter = (ms, message) => {
  const p = new Promise((_, reject) => setTimeout(() => reject(new Error(message)), ms));
  p.catch(() => {});
  return p;
};

function lastUpdatePerUrl(updates) {
  const last = new Map();
  for (const u of updates) last.set(u.url, u);
  return [...last.values()];
}

/* ----------------------- agent mode (module level) ----------------------- */

test('issue #89 — agent mode: Cancel during the paused link wakes the run, closes the sidecar browser, fails the rest', { timeout: 10000 }, async () => {
  const updates = [];
  const events = [];
  const cancel = { cancelled: false };
  const { waitForResume, cancelClick } = makeIpcFaithfulPause({ cancel });
  const runImpl = async (req) => ({
    ok: true,
    filled: [{ label: 'Name', value: 'Test User' }],
    notes: '',
    // the real bridge keeps the browser open; done() closes it
    done: async () => events.push(`done:${req.url}`),
  });

  const runPromise = runAgentLinks(['https://a.com/1', 'https://a.com/2'], (u) => updates.push(u), {
    profile: {},
    sidecar: { runImpl },
    waitForResume,
    cancel,
  });

  await waitFor(() => updates.some((u) => u.status === 'needs-attention'), 'needs-attention pause');

  // user clicks Cancel instead of Resume — Resume is never clicked
  cancelClick();

  await Promise.race([
    runPromise,
    rejectAfter(3000, 'run stayed stuck after Cancel — the needs-attention pause was never woken (issue #89)'),
  ]);

  assert.deepEqual(events, ['done:https://a.com/1'], 'cancel must close the paused link\u2019s sidecar browser (done)');
  const final = lastUpdatePerUrl(updates);
  assert.deepEqual(final.map((u) => u.status), ['failed', 'failed']);
  assert.match(final[0].reason, /cancelled/i);
  assert.match(final[1].reason, /cancelled/i);
});

test('issue #89 — agent mode: Cancel during a ran-but-failed pause also wakes the run', { timeout: 10000 }, async () => {
  const updates = [];
  const cancel = { cancelled: false };
  const { waitForResume, cancelClick } = makeIpcFaithfulPause({ cancel });
  // sidecar ran (browser was open) but could not finish -> needs-attention pause
  const runImpl = async () => ({ ok: false, ran: true, error: 'agent run failed: browser closed mid-run' });

  const runPromise = runAgentLinks(['https://a.com/1', 'https://a.com/2'], (u) => updates.push(u), {
    profile: {},
    sidecar: { runImpl },
    waitForResume,
    cancel,
  });

  await waitFor(() => updates.some((u) => u.status === 'needs-attention'), 'needs-attention pause');

  cancelClick();

  await Promise.race([
    runPromise,
    rejectAfter(3000, 'run stayed stuck after Cancel — the needs-attention pause was never woken (issue #89)'),
  ]);

  const final = lastUpdatePerUrl(updates);
  assert.deepEqual(final.map((u) => u.status), ['failed', 'failed']);
  assert.match(final[0].reason, /cancelled/i);
  assert.match(final[1].reason, /cancelled/i);
});

/* -------------- deterministic mode through the real IPC handlers -------------- */

// --- mock electron before main/index.js is ever required (same pattern as
// apply-run-crash.test.js) ---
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

const path = require('node:path');
const os = require('node:os');
const fs = require('node:fs');
const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'bidnow-issue89-'));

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
Module._cache[require.resolve('./helpers/electron-mock.js')] = { exports: electron, loaded: true };

// --- fake headed browser: every page hits a CAPTCHA wall -> needs-attention ---
function makeFakeBrowser({ gotoDelayMs = 0 } = {}) {
  const events = [];
  const context = {
    async newPage() {
      let pageUrl = '';
      const page = {
        url: () => pageUrl,
        async title() {
          return 'Just a moment...';
        },
        setDefaultTimeout() {},
        async goto(u) {
          pageUrl = u;
          events.push(`goto:${u}`);
          if (gotoDelayMs) await new Promise((r) => setTimeout(r, gotoDelayMs));
        },
        waitForLoadState() {},
        frames() {
          return [];
        },
        mainFrame() {
          return page;
        },
        async evaluate() {
          return [];
        },
        locator(sel) {
          const found = {
            async innerText() {
              return sel === 'body' ? 'captcha — verify you are human' : '';
            },
            async isVisible() {
              return false;
            },
            async count() {
              return 0;
            },
            async click() {},
            async fill() {},
            async selectOption() {},
            async allTextContents() {
              return [];
            },
            async setInputFiles() {},
            locator() {
              return found;
            },
            first() {
              return found;
            },
          };
          return found;
        },
        async close() {
          events.push(`close:${pageUrl || 'unknown'}`);
        },
      };
      return page;
    },
  };
  const browser = {
    newContext: async () => context,
    close: async () => events.push('browser:closed'),
  };
  return { browser, events };
}

const { chromium } = require('playwright');
const origLaunch = chromium.launch;
let fake = null; // { browser, events }
chromium.launch = async () => fake.browser;

// --- load the app (registers IPC handlers via whenReady) ---
require('../src/main/index.js');
const { IPC } = require('../src/shared/ipc');

async function startApp() {
  readyResolve();
  await new Promise((r) => setImmediate(r));
}

test.after(() => {
  chromium.launch = origLaunch;
  Module._resolveFilename = origResolve;
});

test('issue #89 — deterministic: Cancel during a needs-attention pause finishes the run without Resume', { timeout: 15000 }, async () => {
  await startApp();
  statuses.length = 0;
  fake = makeFakeBrowser();
  const urls = ['https://a.com/1', 'https://a.com/2'];

  const runPromise = ipcMain.invoke(IPC.APPLY_RUN, { text: urls.join('\n') });

  await waitFor(() => statuses.some((s) => s.status === 'needs-attention'), 'needs-attention status');

  // user clicks Cancel instead of Resume — APPLY_RESUME is never invoked
  await ipcMain.invoke(IPC.APPLY_CANCEL);

  const result = await Promise.race([
    runPromise,
    rejectAfter(3000, 'run stayed stuck after Cancel — the needs-attention pause was never woken (issue #89)'),
  ]);

  assert.equal(result.ok, true);
  const final = lastUpdatePerUrl(statuses);
  assert.deepEqual(final.map((u) => u.status), ['failed', 'failed']);
  assert.match(final[0].reason, /cancelled/i);
  assert.match(final[1].reason, /cancelled/i);
  assert.ok(fake.events.includes('browser:closed'), 'browser must be closed when the run ends');
});

test('issue #89 — deterministic: Cancel mid-fill still unblocks the needs-attention pause reached later', { timeout: 15000 }, async () => {
  statuses.length = 0;
  // goto takes 400ms so Cancel lands while the link is still filling; the
  // link then reaches its needs-attention pause with the flag already set
  fake = makeFakeBrowser({ gotoDelayMs: 400 });

  const runPromise = ipcMain.invoke(IPC.APPLY_RUN, { text: 'https://b.com/1' });

  await waitFor(() => statuses.some((s) => s.status === 'filling'), 'filling status');
  await ipcMain.invoke(IPC.APPLY_CANCEL); // lands during the 400ms goto

  const result = await Promise.race([
    runPromise,
    rejectAfter(3000, 'run stayed stuck after Cancel — the later needs-attention pause was never woken (issue #89)'),
  ]);

  assert.equal(result.ok, true);
  const final = lastUpdatePerUrl(statuses);
  assert.equal(final.length, 1);
  assert.equal(final[0].status, 'failed');
  assert.match(final[0].reason, /cancelled/i);
  assert.ok(fake.events.includes('browser:closed'), 'browser must be closed when the run ends');
});
