'use strict';

/**
 * Regression tests for issue #100: resume parsing silently produces wrong
 * profile data for real-world resumes.
 *
 *   Defect 1 — legacy .doc files pass the RESUME_EXTENSIONS allowlist but
 *   extractText reads them as raw utf8 bytes, so binary OLE content becomes
 *   mojibake that still yields plausible-looking fields (e.g. an embedded
 *   ASCII email). Expected: a .doc path returns the empty parse result
 *   without reading the file.
 *
 *   Defect 2 — isNameLike only accepts ASCII letters, so accented names
 *   (José García, Müller, …) are rejected and fullName silently stays ''.
 */

const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const os = require('node:os');
const fs = require('node:fs');

const { parseResume } = require('../src/main/resume-parser');

const fixture = (name) => path.join(__dirname, 'fixtures', name);

// --- Defect 2: accented names must populate fullName ---

test('parses a resume whose name contains accented characters', async () => {
  const r = await parseResume(fixture('sample-resume-accented.txt'));
  assert.equal(r.fullName, 'José García', `fullName: ${JSON.stringify(r.fullName)}`);
  assert.equal(r.email, 'jose.garcia@example.com');
  assert.equal(r.error, undefined);
});

test('common accented name shapes are all recognized as names', async () => {
  const names = ['Müller Stephan', 'André Dubois', 'Zoë Smith', 'André L. Dubois'];
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'bidnow-names-'));
  try {
    for (const [i, name] of names.entries()) {
      const p = path.join(dir, `resume-${i}.txt`);
      fs.writeFileSync(p, `${name}\ncontact@example.com\n`, 'utf8');
      const r = await parseResume(p);
      assert.equal(r.fullName, name, `fullName for "${name}": ${JSON.stringify(r.fullName)}`);
    }
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('non-name lines with accents stay rejected after the fix', async () => {
  // "Müller & Partner GmbH" is a company line, not a person: the '&' word
  // must keep the whole line rejected even once accented letters pass.
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'bidnow-names-'));
  const p = path.join(dir, 'company.txt');
  fs.writeFileSync(p, 'Müller & Partner GmbH\nhr@example.com\n', 'utf8');
  try {
    const r = await parseResume(p);
    assert.equal(r.fullName, '', `fullName: ${JSON.stringify(r.fullName)}`);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

// --- Defect 1: legacy .doc must not be read as text ---

// --- mock electron before main/index.js is ever required (same harness as
// resume-parse-allowlist.test.js) ---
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

require('../src/main/index.js');

const { IPC } = require('../src/shared/ipc');

const empty = { fullName: '', email: '', phone: '', location: '', experienceSummary: '', skills: [] };

test.after(() => {
  Module._resolveFilename = origResolve;
});

test('RESUME_PARSE returns the empty result for a legacy .doc without parsing its bytes', async () => {
  readyResolve();
  await new Promise((r) => setImmediate(r));

  const docPath = fixture('legacy-resume.doc');
  assert.ok(fs.existsSync(docPath));

  const result = await ipcMain.invoke(IPC.RESUME_PARSE, docPath);
  // The .doc binary contains an ASCII email; if the file is read as text the
  // parser silently returns that as real data. It must be rejected instead.
  assert.deepEqual(
    result,
    empty,
    'a legacy .doc must return the empty parse result, not mojibake-derived fields'
  );
});
