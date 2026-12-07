'use strict';

/**
 * Renderer wiring for issue #59:
 * - ux-2: a Cancel button shown while a run is active, calling cancelApply()
 * - ux-3: a visible "run paused" hint while any link is needs-attention
 */

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const read = (...segments) => fs.readFileSync(path.join(__dirname, '..', ...segments), 'utf8');

test('renderer html has a cancel button and a needs-attention hint', () => {
  const html = read('src', 'renderer', 'index.html');
  assert.match(html, /<button id="cancel-run" hidden>/);
  assert.match(html, /<p id="needs-attention-hint" class="hint" hidden>/);
  assert.match(html, /Run paused — handle the flagged link in the browser window, then click Resume\./);
});

test('cancel button calls bidnow.cancelApply() and self-disables while clicked', () => {
  const src = read('src', 'renderer', 'renderer.js');
  assert.match(src, /cancelBtn\.addEventListener\('click'[\s\S]*?bidnow\.cancelApply\(\)/);
  assert.match(src, /cancelBtn\.disabled = true/);
});

test('cancel button is visible only while a run is active', () => {
  const src = read('src', 'renderer', 'renderer.js');
  // shown when Apply starts
  assert.match(src, /applyBtn\.textContent = 'Applying…';[\s\S]*?cancelBtn\.hidden = false/);
  // hidden again when the run resolves (finally)
  const applyHandler = src.slice(src.indexOf("applyBtn.addEventListener('click'"));
  assert.match(applyHandler, /finally\s*\{[\s\S]*?cancelBtn\.hidden = true/);
});

test('needs-attention hint visibility follows the latest status update', () => {
  const src = read('src', 'renderer', 'renderer.js');
  assert.match(src, /needsAttentionHint\.hidden = status !== 'needs-attention'/);
});

test('main exposes APPLY_CANCEL handler that flips a shared cancel flag', () => {
  const src = read('src', 'main', 'index.js');
  assert.match(src, /ipcMain\.handle\(IPC\.APPLY_CANCEL[\s\S]*?cancelled = true[\s\S]*?return \{ ok: true \}/);
  // APPLY_RUN passes the flag into the runner opts alongside waitForResume
  const handler = src.slice(src.indexOf('APPLY_RUN'), src.indexOf('function createWindow'));
  assert.match(handler, /cancel: cancelFlag/);
  assert.match(handler, /cancelFlag = \{ cancelled: false \}/);
});
