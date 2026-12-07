'use strict';

/**
 * Regression test for issue #67: the RESUME_PARSE IPC handler must enforce
 * the same extension allowlist as the RESUME_PICK file dialog (pdf/docx/doc)
 * and reject directories — any other path must return the empty parse result
 * without reading the file, instead of parsing whatever absolute path the
 * renderer sends.
 */

const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const os = require('node:os');
const fs = require('node:fs');

// --- mock electron before main/index.js is ever required ---
const ipcMain = {
  _handlers: new Map(),
  handle(channel, fn) {
    this._handlers.set(channel, fn);
  },
  invoke(channel, ...args) {
    const fn = this._handlers.get(channel);
    if (!fn) throw new Error(`no handler for ${channel}`);
    return fn({ sender: { isDestroyed: () => false, send: () => {} } }, ...args);
  },
};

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
Module._cache[require.resolve('./helpers/electron-mock.js')] = { exports: electron, loaded: true };

// --- load the app (registers IPC handlers via whenReady) ---
require('../src/main/index.js');

const { IPC } = require('../src/shared/ipc');

const empty = { fullName: '', email: '', phone: '', location: '', experienceSummary: '', skills: [] };

test.after(() => {
  Module._resolveFilename = origResolve;
});

test('RESUME_PARSE rejects a non-resume file extension (.txt)', async () => {
  readyResolve();
  await new Promise((r) => setImmediate(r));

  const txtPath = path.join(__dirname, 'fixtures', 'sample-resume.txt');
  assert.ok(fs.existsSync(txtPath));

  const result = await ipcMain.invoke(IPC.RESUME_PARSE, txtPath);
  assert.deepEqual(
    result,
    empty,
    'a .txt file must not be parsed — only pdf/docx/doc are allowed'
  );
});

test('RESUME_PARSE rejects a directory path', async () => {
  const result = await ipcMain.invoke(IPC.RESUME_PARSE, __dirname);
  assert.deepEqual(result, empty);
});

test('RESUME_PARSE still accepts the allowlisted resume types', async () => {
  const pdfPath = path.join(__dirname, 'fixtures', 'sample-resume.pdf');
  const result = await ipcMain.invoke(IPC.RESUME_PARSE, pdfPath);
  // real parse: should produce non-empty fields, not the empty result
  assert.ok(result.fullName || result.email, 'pdf resumes should still parse');
});
