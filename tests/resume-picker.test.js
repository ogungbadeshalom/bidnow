'use strict';

/**
 * Resume file picker wiring: the RESUME_PICK channel must be handled in main
 * with a native dialog filtered to resume file types, and the preload bridge
 * must expose it. The renderer must only touch resumePath via the bridge.
 */

const test = require('node:test');
const assert = require('node:assert/strict');
const { IPC } = require('../src/shared/ipc');
const fs = require('node:fs');
const path = require('node:path');

const read = (...segments) =>
  fs.readFileSync(path.join(__dirname, '..', ...segments), 'utf8');

test('RESUME_PICK channel is namespaced and included in the contract', () => {
  assert.equal(IPC.RESUME_PICK, 'resume:pick');
});

test('main handles RESUME_PICK with a filtered native file dialog', () => {
  const src = read('src', 'main', 'index.js');
  assert.ok(src.includes('dialog.showOpenDialog'), 'main should open a native dialog');
  // resume file types are filtered in the dialog itself, from the shared
  // RESUME_EXTENSIONS constant (same list the RESUME_PARSE handler enforces).
  // Legacy .doc is excluded (issue #100): binary OLE files parse as mojibake.
  assert.match(src, /const RESUME_EXTENSIONS = \['pdf', 'docx'\];/);
  assert.match(src, /extensions:\s*RESUME_EXTENSIONS/);
  // cancelled dialog must not return a path
  assert.match(src, /canceled|filePaths/);
});

test('preload exposes pickResume via the shared contract only', () => {
  const src = read('src', 'preload', 'index.js');
  assert.match(src, /pickResume\s*:\s*\(\)\s*=>\s*ipcRenderer\.invoke\(IPC\.RESUME_PICK\)/);
});

test('renderer fills resumePath from pickResume and shows only the file name', () => {
  const src = read('src', 'renderer', 'renderer.js');
  assert.match(src, /bidnow\.pickResume\(\)/);
  // display name strips directories (both / and \) — full path never shown
  assert.match(src, /\.split\(\/\[\\\\\/\]\/\)\.pop\(\)/);
  // Clear empties the field
  assert.match(src, /resumeInput\.value = ''/);
});
