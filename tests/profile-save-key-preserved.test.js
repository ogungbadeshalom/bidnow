'use strict';

/**
 * Issue #57: saving the profile without retyping the LLM API key must not
 * wipe the stored key, and PROFILE_SAVE must not return the plaintext key.
 *
 * The renderer redacts PROFILE_GET, so savedLlm.apiKey is always '' — when
 * the user leaves the key field empty the renderer sends llm.apiKey: '',
 * and ProfileStore.save() shallow-spreads that empty key over the stored
 * one. Main must preserve the stored key when the incoming llm.apiKey is
 * empty/missing (merge happens in the IPC handler; profile-store.js is a
 * protected area). The save response must be redacted like PROFILE_GET.
 */

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { IPC } = require('../src/shared/ipc');

// --- mock electron before main/index.js is ever required (same pattern as apply-run-crash.test.js) ---
const Module = require('node:module');
const origResolve = Module._resolveFilename;
Module._resolveFilename = function (req, ...rest) {
  if (req === 'electron') return require.resolve('./helpers/electron-mock.js');
  return origResolve.call(this, req, ...rest);
};
Module._cache[require.resolve('./helpers/electron-mock.js')] = {
  exports: { __mockMarker: true },
  loaded: true,
};

// Intercept testLlmConnection before main/index.js destructures it, so the
// LLM_TEST handler can be observed without any real network call.
const llmModule = require('../src/main/llm');
const realTestLlmConnection = llmModule.testLlmConnection;
let capturedLlmSettings = null;
llmModule.testLlmConnection = (settings) => {
  capturedLlmSettings = settings;
  return realTestLlmConnection(settings, async () => ({
    ok: true,
    json: async () => ({ choices: [{ message: { content: 'ok' } }] }),
  }));
};

function loadMainWithStubs() {
  const handlers = new Map();
  let whenReadyCb = null;
  const electron = {
    app: { whenReady: () => ({ then: (cb) => { whenReadyCb = cb; } }), getPath: () => os.tmpdir(), quit: () => {}, on: () => {} },
    BrowserWindow: class { constructor() {} loadFile() {} getAllWindows() { return []; } },
    ipcMain: { handle: (channel, fn) => handlers.set(channel, fn) },
    dialog: { showOpenDialog: async () => ({ canceled: true, filePaths: [] }) },
  };
  const electronPath = require.resolve('./helpers/electron-mock.js');
  const mainPath = require.resolve('../src/main/index.js');
  const savedMain = require.cache[mainPath];
  const savedElectron = require.cache[electronPath];
  delete require.cache[mainPath];
  require.cache[electronPath] = { id: 'electron', filename: electronPath, loaded: true, exports: electron };
  const main = require(mainPath);
  if (savedMain) require.cache[mainPath] = savedMain;
  if (savedElectron) require.cache[electronPath] = savedElectron;

  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'bidnow-save-key-'));
  process.env.BIDNOW_DATA_DIR = dir;
  whenReadyCb();
  return { handlers, dir };
}

test('saving without retyping the key preserves the stored llm.apiKey', () => {
  const { handlers, dir } = loadMainWithStubs();
  // first save WITH a key (user set it up once)
  handlers.get(IPC.PROFILE_SAVE)(null, {
    fullName: 'Ada', customAnswers: {},
    llm: { baseUrl: 'https://api.deepseek.com', apiKey: 'sk-secret-123', model: 'deepseek-v4-flash' },
  });

  // second save mirroring the renderer payload after PROFILE_GET redaction:
  // savedLlm.apiKey was '' so the renderer sends apiKey: ''
  handlers.get(IPC.PROFILE_SAVE)(null, {
    fullName: 'Ada Lovelace', customAnswers: {},
    llm: { baseUrl: 'https://api.deepseek.com', apiKey: '', model: 'deepseek-v4-flash' },
  });

  const onDisk = JSON.parse(fs.readFileSync(path.join(dir, 'profile.json'), 'utf8'));
  assert.equal(onDisk.llm.apiKey, 'sk-secret-123', 'a save without a retyped key must not wipe the stored key');
  assert.equal(onDisk.fullName, 'Ada Lovelace', 'other fields still update');
});

test('saving with llm present but no apiKey field preserves the stored key', () => {
  const { handlers, dir } = loadMainWithStubs();
  handlers.get(IPC.PROFILE_SAVE)(null, { customAnswers: {}, llm: { baseUrl: 'https://x', apiKey: 'sk-live-key', model: 'm' } });

  handlers.get(IPC.PROFILE_SAVE)(null, { customAnswers: {}, llm: { baseUrl: 'https://y', model: 'm2' } });

  const onDisk = JSON.parse(fs.readFileSync(path.join(dir, 'profile.json'), 'utf8'));
  assert.equal(onDisk.llm.apiKey, 'sk-live-key');
  assert.equal(onDisk.llm.baseUrl, 'https://y');
});

test('saving a NEW key still overwrites the stored key', () => {
  const { handlers, dir } = loadMainWithStubs();
  handlers.get(IPC.PROFILE_SAVE)(null, { customAnswers: {}, llm: { apiKey: 'sk-old', baseUrl: 'https://x', model: 'm' } });

  handlers.get(IPC.PROFILE_SAVE)(null, { customAnswers: {}, llm: { apiKey: 'sk-new', baseUrl: 'https://x', model: 'm' } });

  const onDisk = JSON.parse(fs.readFileSync(path.join(dir, 'profile.json'), 'utf8'));
  assert.equal(onDisk.llm.apiKey, 'sk-new', 'explicitly typed key must win');
});

test('PROFILE_SAVE response does not contain the plaintext apiKey', () => {
  const { handlers } = loadMainWithStubs();
  const response = handlers.get(IPC.PROFILE_SAVE)(null, {
    customAnswers: {}, llm: { baseUrl: 'https://x', apiKey: 'sk-secret-123', model: 'm' },
  });

  assert.equal(response.llm.apiKey, undefined, 'save response must be redacted like PROFILE_GET');
  assert.equal(response.llm.baseUrl, 'https://x');
});

test('LLM_TEST uses the saved key when the renderer sends an empty one', async () => {
  const { handlers } = loadMainWithStubs();
  handlers.get(IPC.PROFILE_SAVE)(null, {
    customAnswers: {}, llm: { baseUrl: 'https://x', apiKey: 'sk-saved-key', model: 'm' },
  });

  capturedLlmSettings = null;
  // renderer sends apiKey: '' because PROFILE_GET is redacted
  const result = await handlers.get(IPC.LLM_TEST)(null, { baseUrl: 'https://typed.example', apiKey: '', model: 'typed-model' });
  assert.equal(result.ok, true);
  assert.equal(capturedLlmSettings.apiKey, 'sk-saved-key', 'saved key must back the test when nothing was typed');
  assert.equal(capturedLlmSettings.baseUrl, 'https://typed.example', 'typed values still win over saved');
  assert.equal(capturedLlmSettings.model, 'typed-model');
});

// --- issue #66: explicit key removal + saved indicator ---

test('PROFILE_GET reports apiKeySaved boolean and never the key itself (issue #66)', () => {
  const { handlers } = loadMainWithStubs();
  handlers.get(IPC.PROFILE_SAVE)(null, { customAnswers: {}, llm: { apiKey: 'sk-secret-123', baseUrl: 'https://x', model: 'm' } });

  const got = handlers.get(IPC.PROFILE_GET)();
  assert.equal(got.llm.apiKeySaved, true);
  assert.equal(got.llm.apiKey, undefined, 'key itself must never reach the renderer');

  // no key stored -> false
  handlers.get(IPC.PROFILE_SAVE)(null, { customAnswers: {}, llm: { removeApiKey: true, baseUrl: 'https://x', model: 'm' } });
  const got2 = handlers.get(IPC.PROFILE_GET)();
  assert.equal(got2.llm.apiKeySaved, false);
});

test('removeApiKey sentinel erases the stored key (issue #66)', () => {
  const { handlers, dir } = loadMainWithStubs();
  handlers.get(IPC.PROFILE_SAVE)(null, { customAnswers: {}, llm: { apiKey: 'sk-gone', baseUrl: 'https://x', model: 'm' } });

  const response = handlers.get(IPC.PROFILE_SAVE)(null, {
    customAnswers: {}, llm: { baseUrl: 'https://x', apiKey: '', model: 'm', removeApiKey: true },
  });

  const onDisk = JSON.parse(fs.readFileSync(path.join(dir, 'profile.json'), 'utf8'));
  assert.equal(onDisk.llm.apiKey, '', 'removeApiKey must erase the stored key');
  assert.equal(response.llm.apiKeySaved, false, 'response reflects the erasure');
});

test('removeApiKey with no stored key is a no-op (no crash)', () => {
  const { handlers, dir } = loadMainWithStubs();
  handlers.get(IPC.PROFILE_SAVE)(null, { customAnswers: {}, llm: { removeApiKey: true, baseUrl: 'https://x', model: 'm' } });

  const onDisk = JSON.parse(fs.readFileSync(path.join(dir, 'profile.json'), 'utf8'));
  assert.equal(onDisk.llm.apiKey, '');
});

test('a newly typed key wins over removeApiKey (replace, not erase)', () => {
  const { handlers, dir } = loadMainWithStubs();
  handlers.get(IPC.PROFILE_SAVE)(null, { customAnswers: {}, llm: { apiKey: 'sk-old', baseUrl: 'https://x', model: 'm' } });

  handlers.get(IPC.PROFILE_SAVE)(null, {
    customAnswers: {}, llm: { apiKey: 'sk-new', baseUrl: 'https://x', model: 'm', removeApiKey: true },
  });

  const onDisk = JSON.parse(fs.readFileSync(path.join(dir, 'profile.json'), 'utf8'));
  assert.equal(onDisk.llm.apiKey, 'sk-new', 'typed key must win over the remove sentinel');
});

test('removeApiKey:false keeps issue #57 behavior (preserve stored key)', () => {
  const { handlers, dir } = loadMainWithStubs();
  handlers.get(IPC.PROFILE_SAVE)(null, { customAnswers: {}, llm: { apiKey: 'sk-keep', baseUrl: 'https://x', model: 'm' } });

  handlers.get(IPC.PROFILE_SAVE)(null, {
    customAnswers: {}, llm: { apiKey: '', baseUrl: 'https://y', model: 'm', removeApiKey: false },
  });

  const onDisk = JSON.parse(fs.readFileSync(path.join(dir, 'profile.json'), 'utf8'));
  assert.equal(onDisk.llm.apiKey, 'sk-keep');
});
