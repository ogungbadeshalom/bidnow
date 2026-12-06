'use strict';

/**
 * PROFILE_GET must not return the saved LLM API key to the renderer.
 * The key belongs to the main process only (llm.js contract); the renderer
 * treats an empty key field as "keep saved key", so stripping it is safe.
 * baseUrl/model must still come through so the form renders.
 */

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { IPC } = require('../src/shared/ipc');

function loadMainWithStubs() {
  const handlers = new Map();
  let whenReadyCb = null;
  const electron = {
    app: { whenReady: () => ({ then: (cb) => { whenReadyCb = cb; } }), getPath: () => os.tmpdir(), quit: () => {}, on: () => {} },
    BrowserWindow: class { constructor() {} loadFile() {} getAllWindows() { return []; } },
    ipcMain: { handle: (channel, fn) => handlers.set(channel, fn) },
    dialog: { showOpenDialog: async () => ({ canceled: true, filePaths: [] }) },
  };
  const electronPath = require.resolve('electron');
  const mainPath = require.resolve('../src/main/index.js');
  const savedMain = require.cache[mainPath];
  const savedElectron = require.cache[electronPath];
  delete require.cache[mainPath];
  require.cache[electronPath] = { id: 'electron', filename: electronPath, loaded: true, exports: electron };
  const main = require(mainPath);
  if (savedMain) require.cache[mainPath] = savedMain;
  if (savedElectron) require.cache[electronPath] = savedElectron;

  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'bidnow-profile-get-'));
  process.env.BIDNOW_DATA_DIR = dir;
  whenReadyCb();
  return { handlers, dir };
}

test('PROFILE_GET strips llm.apiKey from the response', () => {
  const { handlers, dir } = loadMainWithStubs();
  handlers.get(IPC.PROFILE_SAVE)(null, { fullName: 'Ada', customAnswers: {}, llm: { baseUrl: 'https://api.deepseek.com', apiKey: 'sk-secret-123', model: 'deepseek-v4-flash' } });

  const profile = handlers.get(IPC.PROFILE_GET)();

  assert.equal(profile.llm.apiKey, undefined, 'saved API key must never reach the renderer');
  assert.equal(profile.llm.baseUrl, 'https://api.deepseek.com', 'baseUrl must survive so the form renders');
  assert.equal(profile.llm.model, 'deepseek-v4-flash');
});

test('stored key is intact on disk and in main after PROFILE_GET redaction', () => {
  const { handlers, dir } = loadMainWithStubs();
  handlers.get(IPC.PROFILE_SAVE)(null, { customAnswers: {}, llm: { baseUrl: 'https://x', apiKey: 'sk-secret-123', model: 'm' } });

  handlers.get(IPC.PROFILE_GET)();

  const onDisk = JSON.parse(fs.readFileSync(path.join(dir, 'profile.json'), 'utf8'));
  assert.equal(onDisk.llm.apiKey, 'sk-secret-123', 'redaction must not touch the on-disk profile');
});
